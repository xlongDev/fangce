import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ArrowLeft, BookOpen, CaretLeft, CaretRight, LinkSimple, X } from "@phosphor-icons/react";

import { cn } from "@/lib/cn";
import { GlassIconButton } from "@/components/glass/button";
import { usePairView } from "@/stores/pairView";
import { showToast } from "@/stores/toasts";
import { ReaderHost } from "./ReaderHost";
import { CHROME_BTN } from "./ReaderChrome";
import { seekTargetFor } from "./pairSync";
import {
  PairSlotsProvider,
  type PairIdentity,
  type PairLink,
  type PairPosition,
  type PairPositionKind,
  type PairSeekTarget,
} from "./pairLayout";

/** Shortest gap between two 联动 seeks, so a scroll coalesces into a handful
 *  of jumps a second instead of one per frame. */
const SYNC_MIN_INTERVAL_MS = 150;

/** How far the divider can be dragged: the narrower book keeps at least 20%. */
const MIN_SPLIT = 20;
const MAX_SPLIT = 80;
const clampSplit = (percent: number) =>
  Math.round(Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, percent)));
/** Width of the invisible drag strip centred on the seam. The seam itself is
 *  zero pixels: the pages meet, and only the hairline, grip and handles float
 *  over the boundary. Wide enough to grab, narrow enough that the pages it
 *  covers on either side are not missed. */
const SEAM_HIT_PX = 12;

export interface SplitReaderProps {
  bookId: string;
  partnerId: string;
  /** The pane the book was opened from keeps the route's own arrival state
   *  (a deep-linked chapter, a search hit); the companion opens at its own
   *  saved position, which is what a reader resuming a translation wants. */
  initialChapter?: number | null;
  initialQuery?: string;
  initialSnippet?: string;
  initialOffset?: number | null;
  initialAnnotation?: string | null;
  /** Opens the companion-book picker (the pair bar's 更换对照书 button). */
  onOpenPair: () => void;
  /** Closes the pair, leaving the opened book reading alone. */
  onExitPair: () => void;
}

/**
 * 对照阅读: two books, one window, one set of bars.
 *
 * The window has a single bar above the books and a single bar below them.
 * The top bar is rendered here, symmetrically: one block per book with its
 * cover, title, chapter readout and its *own* page steppers, so neither book
 * has to be made active to be turned, and both are always named. The bottom
 * bar belongs to whichever book is active — that pane paints its controls
 * into the pair's slot through a portal (`pairLayout`), which moves DOM and
 * not state, so every control stays bound to the reader whose book it drives.
 *
 * Which pane is active follows the reader: clicking either half or either
 * block in the top bar hands it the keyboard, the voice and the bottom bar.
 * The window-level gates themselves stay inside each reader, keyed on
 * `active`, so two mounted readers never both answer one keypress.
 *
 * The split is a local ratio (20–80%) shared by the top bar and the panes;
 * the pages meet at the boundary and the seam controls float over it, so no
 * gutter is reserved between the books. A portrait window stacks them
 * instead. Three-or-more panes would need the panes to grow a list; not yet.
 */
export function SplitReader({
  bookId,
  partnerId,
  initialChapter = null,
  initialQuery = "",
  initialSnippet = "",
  initialOffset = null,
  initialAnnotation = null,
  onOpenPair,
  onExitPair,
}: SplitReaderProps) {
  const [activeId, setActiveId] = useState(bookId);
  const [bottom, setBottom] = useState<HTMLElement | null>(null);
  // What each pane last said about itself — the top bar is built from these.
  const [identities, setIdentities] = useState<Record<string, PairIdentity>>({});
  const slots = useMemo(() => ({ bottom }), [bottom]);

  const linked = usePairView((s) => s.linked);
  const setLinked = usePairView((s) => s.setLinked);
  const linkedRef = useRef(linked);
  useEffect(() => {
    linkedRef.current = linked;
  }, [linked]);

  // ---- 联动翻页 -----------------------------------------------------------
  //
  // Each pane reports a section + fraction position (and its whole-book
  // progress for mixed formats) and registers a seek handler. Same-kind panes
  // sync by section with the gap recorded when 联动 was switched on — readest's
  // model — so front-matter differences do not drag the books out of step.
  // Only a pane the reader has actually touched drives the other, and seeks
  // are throttled (leading + trailing) so a scroll does not fire per frame.
  const positionsRef = useRef<Record<string, PairPosition>>({});
  const [kinds, setKinds] = useState<Record<string, PairPositionKind>>({});
  const anchorsRef = useRef<Record<string, number | null>>({});
  const armedRef = useRef<Record<string, boolean>>({});
  const seekRefs = useRef<Record<string, (target: PairSeekTarget) => void>>({});
  const syncTimerRef = useRef<number | null>(null);
  const pendingSyncRef = useRef<{ from: string; position: PairPosition } | null>(null);
  const lastSyncAtRef = useRef(0);

  const armPrimary = useCallback(() => {
    armedRef.current[bookId] = true;
  }, [bookId]);
  const armCompanion = useCallback(() => {
    armedRef.current[partnerId] = true;
  }, [partnerId]);

  const flushSync = useCallback(() => {
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    const pending = pendingSyncRef.current;
    pendingSyncRef.current = null;
    if (!pending || !linkedRef.current) return;
    const other = pending.from === bookId ? partnerId : bookId;
    const seek = seekRefs.current[other];
    const otherPosition = positionsRef.current[other];
    if (!seek || !otherPosition) return;
    const target = seekTargetFor(pending.position, otherPosition, {
      from: anchorsRef.current[pending.from],
      other: anchorsRef.current[other],
    });
    lastSyncAtRef.current = performance.now();
    seek(target);
  }, [bookId, partnerId]);

  const queueSync = useCallback(
    (from: string, position: PairPosition) => {
      pendingSyncRef.current = { from, position };
      const wait = SYNC_MIN_INTERVAL_MS - (performance.now() - lastSyncAtRef.current);
      if (wait <= 0) {
        flushSync();
        return;
      }
      if (syncTimerRef.current === null) {
        syncTimerRef.current = window.setTimeout(() => {
          syncTimerRef.current = null;
          flushSync();
        }, wait);
      }
    },
    [flushSync],
  );

  useEffect(
    () => () => {
      if (syncTimerRef.current !== null) window.clearTimeout(syncTimerRef.current);
    },
    [],
  );

  const report = useCallback(
    (id: string, position: PairPosition) => {
      positionsRef.current[id] = position;
      setKinds((prev) => (prev[id] === position.kind ? prev : { ...prev, [id]: position.kind }));
      // A pane that had not reported when 联动 was switched on gets its anchor
      // from its first (load) report, so the gap is still measured once.
      if (linkedRef.current && anchorsRef.current[id] === null) {
        anchorsRef.current[id] = position.section;
      }
      if (!position.user) return;
      if (!linkedRef.current || !armedRef.current[id]) return;
      queueSync(id, position);
    },
    [queueSync],
  );

  const linkPrimary = useMemo<PairLink>(
    () => ({
      registerSeek: (seek) => {
        seekRefs.current[bookId] = seek;
        return () => {
          if (seekRefs.current[bookId] === seek) delete seekRefs.current[bookId];
        };
      },
      onPosition: (position) => report(bookId, position),
    }),
    [bookId, report],
  );
  const linkCompanion = useMemo<PairLink>(
    () => ({
      registerSeek: (seek) => {
        seekRefs.current[partnerId] = seek;
        return () => {
          if (seekRefs.current[partnerId] === seek) delete seekRefs.current[partnerId];
        };
      },
      onPosition: (position) => report(partnerId, position),
    }),
    [partnerId, report],
  );

  // Mixed renderers (EPUB beside prose or PDF) have no comparable section
  // indices, so `seekTargetFor` falls back to whole-book progress — true
  // enough to move the other book, but not the same chapter-for-chapter match.
  const mixed =
    kinds[bookId] !== undefined &&
    kinds[partnerId] !== undefined &&
    kinds[bookId] !== kinds[partnerId];

  const toggleLinked = useCallback(() => {
    const next = !linkedRef.current;
    linkedRef.current = next;
    setLinked(next);
    pendingSyncRef.current = null;
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    if (!next) {
      anchorsRef.current = {};
      return;
    }
    // Enter Parallel Sync: remember where each book is right now and keep
    // that section gap. Nothing jumps when the link is switched on — to change
    // the gap the reader switches it off, moves a book, and switches it on.
    anchorsRef.current = {
      [bookId]: positionsRef.current[bookId]?.section ?? null,
      [partnerId]: positionsRef.current[partnerId]?.section ?? null,
    };
    if (mixed) {
      showToast("success", "联动已开启：跨格式按全书进度同步，可能不精确");
    }
  }, [bookId, mixed, partnerId, setLinked]);

  // Keys go to the active pane; any keypress there means the reader is driving
  // it, so its next progress report is allowed to move the other book.
  useEffect(() => {
    const onKey = () => {
      armedRef.current[activeId] = true;
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [activeId]);

  const publish = useCallback((id: string, identity: PairIdentity) => {
    setIdentities((prev) => {
      const was = prev[id];
      if (
        was !== undefined &&
        was.coverUrl === identity.coverUrl &&
        was.title === identity.title &&
        was.index === identity.index &&
        was.total === identity.total &&
        was.isPdf === identity.isPdf &&
        was.chapterLabel === identity.chapterLabel &&
        was.backLabel === identity.backLabel &&
        was.onBack === identity.onBack &&
        was.onStep === identity.onStep
      ) {
        return prev;
      }
      return { ...prev, [id]: identity };
    });
  }, []);

  const publishPrimary = useCallback(
    (identity: PairIdentity) => publish(bookId, identity),
    [publish, bookId],
  );
  const publishCompanion = useCallback(
    (identity: PairIdentity) => publish(partnerId, identity),
    [publish, partnerId],
  );
  const activateCompanion = useCallback(() => {
    armCompanion();
    setActiveId(partnerId);
  }, [armCompanion, partnerId]);
  const activatePrimary = useCallback(() => {
    armPrimary();
    setActiveId(bookId);
  }, [armPrimary, bookId]);

  // ---- 分隔条与方向 --------------------------------------------------------
  //
  // The split is a local percentage (20–80) shared by the top bar and the
  // panes grid; like readest it lasts until the reader leaves. A window that
  // is taller than it is wide stacks the panes instead of squeezing them side
  // by side, and the divider turns vertical with it.
  const [split, setSplit] = useState(50);
  const [stacked, setStacked] = useState(
    () => typeof window !== "undefined" && window.innerHeight > window.innerWidth,
  );
  useEffect(() => {
    const onResize = () => setStacked(window.innerHeight > window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const panesRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number; split: number; usable: number } | null>(null);

  const onDividerPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const root = panesRef.current;
      if (!root) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      const rect = root.getBoundingClientRect();
      dragRef.current = {
        x: event.clientX,
        y: event.clientY,
        split,
        // The pages meet at the boundary, so the whole axis is usable: a
        // pointer moving from the seam to the far edge moves the split by the
        // full 100%.
        usable: Math.max(1, stacked ? rect.height : rect.width),
      };
    },
    [split, stacked],
  );
  const onDividerPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      const moved = stacked ? event.clientY - drag.y : event.clientX - drag.x;
      setSplit(clampSplit(drag.split + (moved / drag.usable) * 100));
    },
    [stacked],
  );
  const onDividerPointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);
  const onDividerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const forward = stacked ? "ArrowDown" : "ArrowRight";
      const back = stacked ? "ArrowUp" : "ArrowLeft";
      if (event.key === forward) {
        event.preventDefault();
        // The reader's paging keys listen on window; adjusting the split must
        // not also turn the page behind the divider.
        event.stopPropagation();
        setSplit((prev) => clampSplit(prev + 5));
      } else if (event.key === back) {
        event.preventDefault();
        event.stopPropagation();
        setSplit((prev) => clampSplit(prev - 5));
      }
    },
    [stacked],
  );
  // No column between the pages: the panes meet at the boundary and every
  // seam control floats over it. Both bars use the same split so the book
  // blocks stay over their panes; stacked, the top bar keeps its halves equal
  // while the panes split along the vertical axis.
  const topTemplate = stacked
    ? "minmax(0, 1fr) minmax(0, 1fr)"
    : `minmax(0, ${split}fr) minmax(0, ${100 - split}fr)`;
  const panesTemplate = stacked
    ? {
        gridTemplateColumns: "minmax(0, 1fr)",
        gridTemplateRows: `minmax(0, ${split}fr) minmax(0, ${100 - split}fr)`,
      }
    : {
        gridTemplateColumns: `minmax(0, ${split}fr) minmax(0, ${100 - split}fr)`,
        gridTemplateRows: "minmax(0, 1fr)",
      };
  // Where the seam sits inside the top bar (its halves are equal when
  // stacked) and inside the panes grid (always at `split`).
  const topSeam = stacked ? 50 : split;

  /** Wheel over the drag strip belongs to the page under it, not the seam. */
  const forwardWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      const root = panesRef.current;
      if (!root) return;
      const rect = root.getBoundingClientRect();
      const first = stacked
        ? event.clientY < rect.top + (rect.height * split) / 100
        : event.clientX < rect.left + (rect.width * split) / 100;
      setActiveId(first ? bookId : partnerId);
      const pane = root.querySelectorAll<HTMLElement>("[data-pair-pane]")[first ? 0 : 1];
      const content = pane?.querySelector<HTMLElement>("[data-reading-content]");
      if (!content) return;
      // Re-dispatch so paged readers flip a page the way they would under the
      // pointer; if nothing claimed the event, scroll the port it belongs to.
      const forwarded = new WheelEvent("wheel", {
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
        clientX: event.clientX,
        clientY: event.clientY,
        ctrlKey: event.ctrlKey,
        bubbles: true,
        cancelable: true,
      });
      content.dispatchEvent(forwarded);
      if (forwarded.defaultPrevented) return;
      // Foliate keeps its scrolled-mode scrollport inside its own shadow root.
      const foliateScroller = content
        .querySelector("foliate-view")
        ?.shadowRoot?.querySelector("foliate-paginator")
        ?.shadowRoot?.querySelector<HTMLElement>("#container");
      const scroller =
        foliateScroller && foliateScroller.scrollHeight > foliateScroller.clientHeight
          ? foliateScroller
          : content.scrollHeight > content.clientHeight || content.scrollWidth > content.clientWidth
            ? content
            : null;
      scroller?.scrollBy({ left: event.deltaX, top: event.deltaY });
    },
    [bookId, partnerId, split, stacked],
  );

  return (
    <PairSlotsProvider value={slots}>
      <div className="flex h-full min-h-0 flex-col">
        {/* One bar, two books. Split down the middle so each block sits over
            the half it names, and the seam runs unbroken from here to the
            bottom of the window. */}
        <div
          data-pair-top
          className="border-hairline relative z-30 grid shrink-0 items-stretch border-b"
          style={{ gridTemplateColumns: topTemplate }}
        >
          <PairBookBlock
            identity={identities[bookId] ?? null}
            active={activeId === bookId}
            onActivate={activatePrimary}
            onInteract={armPrimary}
            withBack
            className="pr-5 pl-3"
          />
          <PairBookBlock
            identity={identities[partnerId] ?? null}
            active={activeId === partnerId}
            onActivate={activateCompanion}
            onInteract={armCompanion}
            className="pr-3 pl-5"
          />
          {/* The seam carries the 联动 toggle: it is a relationship between the
              two books, so it floats on their boundary rather than in either
              one's controls. The hairline runs behind the button unbroken. */}
          <div
            className="pointer-events-none absolute inset-y-0 z-20"
            style={{ left: `${topSeam}%` }}
          >
            <div
              aria-hidden
              className={cn(
                "absolute inset-y-0 left-0 w-px -translate-x-1/2 transition-colors",
                linked ? "bg-accent/50" : "bg-hairline",
              )}
            />
            <GlassIconButton
              label={linked ? "关闭联动翻页" : "联动翻页"}
              title={
                linked
                  ? mixed
                    ? "联动翻页：已开启（跨格式，按全书进度同步，可能不精确）"
                    : "联动翻页：已开启，翻页或滚动会带动另一本书（保持开启时的章节差）"
                  : "联动翻页：让两本书按章节位置一起翻，开启时记住当前章节差"
              }
              size="sm"
              aria-pressed={linked}
              onClick={toggleLinked}
              className="pointer-events-auto absolute top-1/2 left-0 -translate-x-1/2 -translate-y-1/2"
            >
              <span
                className={cn(
                  "inline-flex transition-colors duration-300",
                  linked && "text-accent",
                )}
              >
                <LinkSimple size={15} weight={linked ? "bold" : "regular"} />
              </span>
            </GlassIconButton>
          </div>
        </div>

        <div ref={panesRef} className="relative grid min-h-0 flex-1" style={panesTemplate}>
          <PairPane bookId={bookId} active={activeId === bookId} onActivate={setActiveId}>
            <ReaderHost
              key={bookId}
              bookId={bookId}
              pair={{ active: activeId === bookId, onActivate: activatePrimary }}
              initialChapter={initialChapter}
              initialQuery={initialQuery}
              initialSnippet={initialSnippet}
              initialOffset={initialOffset}
              initialAnnotation={initialAnnotation}
              onOpenPair={onOpenPair}
              onIdentity={publishPrimary}
              link={linkPrimary}
            />
          </PairPane>

          {/* Zero-width seam: the pages meet, and a 12px transparent strip
              floats over the boundary carrying the hairline, the grip, the
              drag surface (which also answers the keyboard) and the exit
              handle that appears when the pointer comes near. The drag surface
              sits behind the handle, so pressing ✕ never starts a drag. */}
          <div
            data-pair-divider
            className="group/seam absolute z-20"
            style={
              stacked
                ? {
                    left: 0,
                    right: 0,
                    top: `${split}%`,
                    height: SEAM_HIT_PX,
                    transform: "translateY(-50%)",
                  }
                : {
                    top: 0,
                    bottom: 0,
                    left: `${split}%`,
                    width: SEAM_HIT_PX,
                    transform: "translateX(-50%)",
                  }
            }
          >
            <div
              aria-hidden
              className={cn(
                "absolute transition-colors",
                linked ? "bg-accent/50" : "bg-hairline",
                stacked
                  ? "inset-x-0 top-1/2 h-px -translate-y-1/2"
                  : "inset-y-0 left-1/2 w-px -translate-x-1/2",
              )}
            />
            <div
              // A focusable splitter: ARIA slider/separator semantics with
              // aria-valuenow; a native range input cannot carry pointer
              // capture on the seam or sit behind the exit handle.
              // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
              role="slider"
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focusable splitter
              tabIndex={0}
              aria-label="调整对照比例"
              aria-orientation={stacked ? "vertical" : "horizontal"}
              aria-valuenow={split}
              aria-valuemin={MIN_SPLIT}
              aria-valuemax={MAX_SPLIT}
              aria-valuetext={`${split}%`}
              onPointerDown={onDividerPointerDown}
              onPointerMove={onDividerPointerMove}
              onPointerUp={onDividerPointerUp}
              onPointerCancel={onDividerPointerUp}
              onKeyDown={onDividerKeyDown}
              onWheel={forwardWheel}
              className={cn(
                "focus-visible:focus-ring absolute inset-0 touch-none",
                stacked ? "cursor-row-resize" : "cursor-col-resize",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors",
                  linked
                    ? "bg-accent/70 group-hover/seam:bg-accent"
                    : "bg-text-3/35 group-hover/seam:bg-text-3/60",
                  stacked ? "h-1 w-8" : "h-8 w-1",
                )}
              />
            </div>
            {/* The exit handle sits at the far end of the seam, not its centre:
                the centre is where the pointer grabs the divider, and a button
                there would swallow the drag. */}
            <div
              className={cn(
                "pointer-events-none absolute",
                stacked ? "top-1/2 right-2 -translate-y-1/2" : "top-2 left-1/2 -translate-x-1/2",
              )}
            >
              <GlassIconButton
                label="退出对照"
                size="sm"
                className="pointer-events-none h-7 w-7 opacity-0 transition-opacity group-hover/seam:pointer-events-auto group-hover/seam:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
                onClick={onExitPair}
              >
                <X size={13} />
              </GlassIconButton>
            </div>
          </div>

          <PairPane bookId={partnerId} active={activeId === partnerId} onActivate={setActiveId}>
            <ReaderHost
              key={partnerId}
              bookId={partnerId}
              pair={{ active: activeId === partnerId, onActivate: activateCompanion }}
              onOpenPair={onOpenPair}
              onIdentity={publishCompanion}
              link={linkCompanion}
            />
          </PairPane>
        </div>

        {/* The pair's one bottom bar: the active book's controls. */}
        <div ref={setBottom} data-pair-bottom className="relative z-30 shrink-0" />
      </div>
    </PairSlotsProvider>
  );
}

/**
 * One book's half of the top bar: cover, title, chapter — and its own
 * steppers, which turn *that* book without making it the active one.
 *
 * The identity area is a button so the whole block is a target for "read this
 * one", while the steppers stay separate buttons beside it: pressing ‹ must
 * not also move the keyboard, or the per-book steppers would be a mode switch
 * in disguise.
 */
function PairBookBlock({
  identity,
  active,
  onActivate,
  onInteract,
  withBack = false,
  className,
}: {
  identity: PairIdentity | null;
  active: boolean;
  onActivate: () => void;
  /** A stepper press is the reader driving this book, even without activating it. */
  onInteract?: () => void;
  /** The back button is window-level and lives in the left block only. */
  withBack?: boolean;
  /** Horizontal padding; the inner edge leaves room for the floating 联动 button. */
  className?: string;
}) {
  if (identity === null) {
    return <div data-pair-block className={cn("min-w-0 py-2", className ?? "px-3")} />;
  }
  return (
    <div
      data-pair-block
      data-pair-active={active || undefined}
      className={cn("flex min-w-0 items-center gap-1 py-2", className ?? "px-3")}
    >
      {withBack && (
        <GlassIconButton
          label={identity.backLabel}
          size="sm"
          className={CHROME_BTN}
          onClick={identity.onBack}
        >
          <ArrowLeft size={16} />
        </GlassIconButton>
      )}
      <button
        type="button"
        onClick={onActivate}
        title={`切换到《${identity.title}》`}
        className="focus-visible:focus-ring hover:bg-surface-1 flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-0.5 text-left transition-colors"
      >
        <span className="border-hairline block aspect-[3/4] h-9 shrink-0 overflow-hidden rounded-[3.5px] border">
          {identity.coverUrl ? (
            <img
              src={identity.coverUrl}
              alt=""
              className="h-full w-full object-cover"
              draggable={false}
            />
          ) : (
            <span className="bg-surface-1 text-text-3 flex h-full w-full items-center justify-center">
              <BookOpen size={13} />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block truncate text-sm",
              active ? "text-text-1 font-medium" : "text-text-2",
            )}
            data-reader-title
          >
            {identity.title}
          </span>
          <span className="text-text-3 block truncate text-xs" data-reader-chapter>
            第 {identity.index} / {identity.total} {identity.isPdf ? "页" : "章"}
            {!identity.isPdf && identity.chapterLabel && ` · ${identity.chapterLabel}`}
          </span>
        </span>
      </button>
      <GlassIconButton
        label="上一章"
        size="sm"
        className={CHROME_BTN}
        onClick={() => {
          onInteract?.();
          identity.onStep(-1);
        }}
        disabled={identity.index <= 1}
      >
        <CaretLeft size={16} />
      </GlassIconButton>
      <GlassIconButton
        label="下一章"
        size="sm"
        className={CHROME_BTN}
        onClick={() => {
          onInteract?.();
          identity.onStep(1);
        }}
        disabled={identity.index >= identity.total}
      >
        <CaretRight size={16} />
      </GlassIconButton>
    </div>
  );
}

/**
 * One half of the window. A plain wrapper except for the pointer handler:
 * activation has to happen on the way *down*, before the pane's own scroll
 * or text selection sees the event, so the pane the reader reached for is
 * the one that answers before they have finished clicking.
 *
 * Clicks inside a foliate book never reach this handler — the book lives in
 * an iframe inside a shadow root, and neither pointer events nor `focusin`
 * cross that boundary. That path is answered from the section document
 * itself (`FoliateBookView`'s per-section `pointerdown`), which is the only
 * place a click on a book's text is visible at all.
 */
function PairPane({
  bookId,
  active,
  onActivate,
  children,
}: {
  bookId: string;
  active: boolean;
  onActivate: (bookId: string) => void;
  children: React.ReactNode;
}) {
  return (
    <section
      data-pair-pane
      data-pair-active={active || undefined}
      aria-label={active ? "当前阅读" : "对照书籍"}
      onPointerDown={() => onActivate(bookId)}
      onWheel={() => onActivate(bookId)}
      className="relative flex min-h-0 min-w-0 flex-col"
    >
      {/* Which half answers the keyboard, the voice and the chrome is
          invisible until a keypress lands in the wrong book. One accent line
          on the pane the reader last clicked says it without a mode switch —
          it moves when they click the other side.

          A `shadow-[inset_…]` on this section was the first try and does not
          work: the reader paints its own paper (`surface.background`) as an
          opaque child, and a parent's inset shadow sits below every child. */}
      {active && (
        <span
          aria-hidden
          className="bg-accent pointer-events-none absolute inset-x-0 top-0 z-10 h-px"
        />
      )}
      {children}
    </section>
  );
}
