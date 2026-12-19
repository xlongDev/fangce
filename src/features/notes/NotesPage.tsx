import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowSquareOut,
  BookOpen,
  Check,
  CheckSquare,
  Export,
  MagnifyingGlass,
  Notebook,
  NotePencil,
  Sparkle,
  Trash,
  X,
} from "@phosphor-icons/react";

import { cn } from "@/lib/cn";
import { demoEnabled } from "@/lib/demo";
import { isDesktopRuntime } from "@/lib/ipc";
import { SPRING, useMotion } from "@/lib/motion";
import { displayTitle } from "@/lib/title";
import { useSettings, type NotesView } from "@/stores/settings";
import { useSpeechSession } from "@/stores/speech";
import { useBooks } from "@/hooks/useLibrary";
import { useAiChat } from "@/hooks/useAi";
import {
  useAnnotationsByBook,
  useDeleteAnnotation,
  useDeleteAnnotations,
  useExportNotesSelection,
  useSetAnnotationNote,
} from "@/hooks/useAnnotations";
import { GlassButton } from "@/components/glass/button";
import { GlassDialog, OverlayPortal } from "@/components/glass/overlay";
import { useLandingBox } from "@/hooks/useLandingBox";
import { AiSpeechText } from "@/components/common/AiSpeechText";
import { PageHeader } from "@/components/layout/PageHeader";
import { NoteCell } from "@/features/reader/AnnotationNote";
import { AiNoteDialog } from "@/features/notes/AiNoteDialog";
import { usePrefetchSavedAi, useSaveRecap, useSavedRecap } from "@/hooks/useAiNotes";
import { StructuredNotesCard } from "@/features/notes/StructuredNotesCard";
import { FOLD_MS, useFoldHeight } from "@/features/notes/useFoldHeight";
import { FoldToggle } from "@/features/notes/FoldToggle";
import { AiErrorCard } from "@/components/common/AiErrorCard";
import { AiSpeechButton } from "@/components/common/AiSpeechButton";
import { EmptyState } from "@/components/common/EmptyState";
import { QueryError } from "@/components/common/QueryError";
import { authorLine } from "@/features/library/format";
import { boxOf, useBookHandoff, type CoverBox } from "@/stores/book-handoff";
import {
  exportPayload,
  filterNotes,
  groupByBook,
  inkColor,
  keepEntries,
  tally,
  unitLabel,
  type BookNotes,
  type NoteEntry,
} from "@/features/notes/aggregate";
import type { BookQuery } from "@/types/ipc";

/**
 * Notes — the highlights the reader made *in books*, gathered in one place.
 *
 * This is a view, not a store. Every row is a row of the same `annotations`
 * table the reader writes to, on the same query key, so a note edited here is
 * the note the reader shows next time the book is opened, and vice versa —
 * there is no copy to fall out of step and no sync step to forget.
 *
 * The consequence worth knowing: deleting here deletes the highlight in the
 * book too, exactly as it does from the reader's own annotation list. There is
 * no undo on either surface.
 */

/** Recent-first, which is the order the page groups in: the book you were last
 *  in is the one whose notes you are most likely looking for. */
const SHELF_QUERY: BookQuery = { filter: "all", sort: "recentlyRead" };

/**
 * Where the notes list was when a book was opened.
 *
 * Module scope like the shelf's own offset: the router is a memory router, the
 * page unmounts for the whole reading session, and this should not survive a
 * reload. One number rather than one per view — the view (search + filter)
 * lives in settings and cannot change while the page is unmounted.
 */
let notesScroll = 0;

// `satisfies` so the two cannot drift: a value added here that the store does
// not know about is a compile error, not a filter that silently resets.
const FILTERS = [
  { value: "all", label: "全部" },
  { value: "noted", label: "有笔记" },
] as const satisfies readonly { value: NotesView["filter"]; label: string }[];

type FilterValue = (typeof FILTERS)[number]["value"];

/** Reaches for the native save dialog, so it is kept out of this route's own
 *  chunk — the same split the reader makes for the same reason. */
const ExportNotesDialog = lazy(() =>
  import("@/features/reader/ExportNotesDialog").then((module) => ({
    default: module.ExportNotesDialog,
  })),
);

/** Which set an open export dialog is about. `null` means there is none. */
type ExportScope = "shown" | "selection";

export function NotesPage() {
  const m = useMotion();
  const navigate = useNavigate();
  const books = useBooks(SHELF_QUERY);
  const bookIds = useMemo(() => (books.data ?? []).map((book) => book.id), [books.data]);
  const annotations = useAnnotationsByBook(bookIds);
  const { byBook, error: notesError, refetch: retryNotes } = annotations;
  // Only books that actually carry a highlight render a BookSection with the
  // two saved-AI cards. Prefetching the whole shelf meant 2×N queries for a
  // handful of marked books — and on desktop each is a serial IPC read. By the
  // time a section mounts, these keys are already in flight or cached.
  const notedIds = useMemo(() => [...byBook.keys()], [byBook]);
  usePrefetchSavedAi(notedIds);

  // What the list is narrowed to, from the settings store: following a
  // highlight into its book unmounts this page, and a reader who narrows to
  // 有笔记 and comes back wants the same list, not the whole one again.
  const view = useSettings((s) => s.notesView);
  const setNotesView = useSettings((s) => s.setNotesView);
  const { query, filter } = view;

  /** Batch-manage mode: rows toggle selection instead of opening. */
  const [managing, setManaging] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [exporting, setExporting] = useState<ExportScope | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** The ids one draft run is about, frozen when the sheet opens: ticking
   *  another row behind the dialog is not asking for a second model call. */
  const [draftIds, setDraftIds] = useState<string[] | null>(null);

  /** The page root, so the batch bar can be centred on the pane rather than on
   *  the window (see the placement effect below). */
  const pageRef = useRef<HTMLDivElement>(null);
  const batchBarRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  /** The return flight already placed the list. A flight ends with `id -> null`
   *  and the notes list can settle again while it is in the air; without this
   *  the scroller would jump a second time on the next list update. */
  const restoredFor = useRef<string | null>(null);
  const handoffId = useBookHandoff((s) => s.id);

  // The cover has to be inside *this page's* scroller, not merely the window:
  // the header and the toolbar above it take a fixed slice of the viewport, and
  // the pane is what actually clips a section that was scrolled past. Window
  // coordinates accepted a cover hiding behind the toolbar as a landing pad.
  const coverOnScreen = useCallback((box: Omit<CoverBox, "radius">) => {
    const pane = scrollerRef.current?.getBoundingClientRect();
    if (!pane) return false;
    return box.y + box.h > pane.top && box.y < pane.bottom;
  }, []);

  /** Remembered on every scroll and again on the click that opens a book:
   *  the outgoing page stays mounted for its route-exit animation, so a write
   *  in the unmount cleanup lands after the next page has already restored. */
  const rememberScroll = useCallback(() => {
    const scroller = scrollerRef.current;
    if (scroller) notesScroll = scroller.scrollTop;
  }, []);

  const removeMany = useDeleteAnnotations();
  const exportSelection = useExportNotesSelection();

  // Memoised on the query's own data rather than on `?? []`, which would be a
  // fresh array every render and re-group the whole shelf on each keystroke.
  const shelf = useMemo(() => books.data ?? [], [books.data]);
  const everything = useMemo(() => groupByBook(shelf, byBook), [shelf, byBook]);
  const shown = useMemo(
    () => filterNotes(everything, { query, onlyNoted: filter === "noted" }),
    [everything, query, filter],
  );

  /**
   * Put the list back before the flight looks for its landing box.
   *
   * Primary answer is the exact offset the reader was opened from: the reader
   * came from a cover that was on screen, so returning to the same viewport
   * puts that cover back where it was — no re-centring, no jump. The shelf has
   * done this for its own scroller all along.
   *
   * The offset is only a *position*, though, and this list is derived from a
   * 最近阅读 query plus the annotations table. A write while reading (a
   * highlight deleted, a books query invalidated and re-sorted by lastReadAt)
   * can move sections under the same offset. So after restoring it we still
   * look up the book the handoff is about: if its cover is no longer on screen,
   * bring that book into view instead. Normal trips never take the fallback;
   * it is there so a changed list cannot land a cover on a different book.
   *
   * Before paint, and from the parent: the child registers its landing box in
   * a microtask after the commit, so the box it reads is the one in this new
   * position, not the one scrolled away a frame later.
   */
  useLayoutEffect(() => {
    if (handoffId === null) return;
    const handoff = useBookHandoff.getState();
    if (
      handoff.id !== handoffId ||
      handoff.side !== "reader" ||
      restoredFor.current === handoffId
    ) {
      return;
    }
    const scroller = scrollerRef.current;
    if (!scroller || shown.length === 0) return;
    restoredFor.current = handoffId;
    scroller.scrollTop = notesScroll;

    const target = [...scroller.querySelectorAll<HTMLElement>("[data-note-cover]")].find(
      (element) => element.dataset.noteCover === handoffId,
    );
    if (!target) return;
    const pane = scroller.getBoundingClientRect();
    const cover = target.getBoundingClientRect();
    // Same visibility test the landing box uses: a cover flush with the pane's
    // top edge is still on screen. A 12px inset here re-centred a list that had
    // not changed at all, losing the offset the book was opened from.
    const margin = 0;
    if (cover.top >= pane.top + margin && cover.bottom <= pane.bottom - margin) return;
    scroller.scrollTop += cover.top + cover.height / 2 - (pane.top + pane.height / 2);
  }, [handoffId, shown]);

  /** A real scroll gesture during the flight ends it, as on the shelf: the
   *  cover is aimed at one slot and a scroller moving under it would leave it
   *  jumping to the tile's new position when the handoff ends. `wheel` and
   *  `pointerdown` end it; `scroll` only remembers, because the restore above
   *  scrolls too and would cancel every flight home at birth. */
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const drop = () => {
      const handoff = useBookHandoff.getState();
      if (handoff.id !== null && handoff.side === "reader") handoff.end();
    };
    scroller.addEventListener("scroll", rememberScroll, { passive: true });
    scroller.addEventListener("wheel", drop, { passive: true });
    scroller.addEventListener("pointerdown", drop);
    return () => {
      scroller.removeEventListener("scroll", rememberScroll);
      scroller.removeEventListener("wheel", drop);
      scroller.removeEventListener("pointerdown", drop);
    };
  }, [rememberScroll]);

  /**
   * What the selection actually covers: the checked rows that are still on
   * screen.
   *
   * Derived rather than stored, so narrowing the search narrows the selection
   * instead of leaving the bar counting rows the reader cannot see — and
   * widening brings them back, because `selected` still remembers them. The
   * count, the delete and the export all read this, which is what keeps the
   * bar from promising more than it will do.
   */
  const picked = useMemo(() => keepEntries(shown, selected), [shown, selected]);

  // Both halves count. Until the shelf answers there are no ids to ask about,
  // so the annotation queries have not started and report themselves settled —
  // reading only their flag would flash "还没有标注" over a library that has
  // plenty, which is a lie the reader has no way to tell from the truth.
  const loading = books.isPending || annotations.loading;
  // The read failure, surfaced the same way the shelf does: a human sentence
  // plus the one action that can help (re-ask both halves). A quiet empty
  // shelf is NOT an error and must never become a toast — <QueryError> only.
  const readError = books.error ?? notesError;
  const retryRead = () => {
    void books.refetch();
    void retryNotes();
  };

  const total = tally(everything);
  const visible = tally(shown);
  const pickedCount = tally(picked).highlights;
  const narrowed = query.trim() !== "" || filter !== "all";

  /** The set an open dialog is about — the selection, or the whole screen. */
  const target = exporting === "selection" ? picked : shown;
  const targetCount = tally(target);

  const open = useCallback(
    (entry: NoteEntry) => {
      rememberScroll();
      navigate(`/reader?book=${entry.book.id}&annotation=${entry.annotation.id}`);
    },
    [navigate, rememberScroll],
  );

  const openBook = useCallback(
    (bookId: string) => {
      rememberScroll();
      navigate(`/reader?book=${bookId}`);
    },
    [navigate, rememberScroll],
  );

  const exitManaging = useCallback(() => {
    setManaging(false);
    setSelected(new Set());
    setConfirmDelete(false);
  }, []);

  const toggleSelect = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const shownIds = useMemo(
    () => shown.flatMap((group) => group.entries.map((entry) => entry.annotation.id)),
    [shown],
  );
  const allSelected = visible.highlights > 0 && pickedCount === visible.highlights;
  const toggleSelectAll = () => setSelected(allSelected ? new Set() : new Set(shownIds));

  const confirmBatchDelete = () => {
    removeMany.mutate([...selected], {
      onSuccess: () => {
        setSelected(new Set());
        setConfirmDelete(false);
      },
    });
  };

  /**
   * Escape leaves batch-manage mode.
   *
   * A key handler rather than a click target, for the reason the shelf learned
   * the hard way: the rows are the mode's own selection surface, so any layer
   * that catches a click "outside" catches clicks on the rows too — a selection
   * mode whose selection surface is behind a dismiss layer is not a mode. There
   * is deliberately no scrim here for the same reason.
   *
   * Suppressed while a dialog is up, so Escape there closes the dialog rather
   * than the mode behind it.
   */
  useEffect(() => {
    if (!managing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || confirmDelete || exporting !== null) return;
      exitManaging();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [managing, confirmDelete, exporting, exitManaging]);

  /**
   * Where the batch bar belongs, horizontally.
   *
   * The bar is `position: fixed` in the shell's overlay host, and that host is
   * the window — so a plain `left: 50%` is the *window's* middle, while the bar
   * acts on the pane the sidebar pushes right of it (measured on the shelf at
   * 1440 with the rail open: bar centre 720, pane centre 850).
   *
   * Written as the pane's *gutters* — padding on a full-width wrapper — rather
   * than as a `left` on the bar itself, and that is not a style preference: an
   * absolutely positioned box with a `left` and no `right` is shrink-to-fit
   * against the space between that `left` and the viewport edge, so a bar told
   * to sit at the pane's centre is silently capped at (viewport − centre) wide
   * and its labels wrap to one character per line.
   *
   * Straight onto the element rather than into state: the sidebar animates its
   * own width over ~340ms, so this has to track the spring frame by frame.
   */
  useLayoutEffect(() => {
    if (!managing) return;
    const pane = pageRef.current;
    const bar = batchBarRef.current;
    if (!pane || !bar) return;
    const place = () => {
      const box = pane.getBoundingClientRect();
      bar.style.paddingLeft = `${box.left}px`;
      bar.style.paddingRight = `${window.innerWidth - box.right}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [managing]);

  return (
    // `data-notes-page` is what the batch bar's placement effect measures and
    // what the e2e measures with it, so the assertion and the implementation
    // cannot drift apart — the same contract `[data-shelf-scroller]` carries
    // for the shelf's bar.
    <div ref={pageRef} data-notes-page className="flex h-full flex-col">
      {/* The second clause of that subtitle is the one worth saying: a note
          edited here is the same row the reader reads, not a copy. The
          sentence it replaced tried to say that as 「这里改动的那一份，就是书里
          的那一份」 and only managed to be unclear about which copy was which. */}
      <PageHeader title="笔记" subtitle="划线和笔记按书归到这里，改动会写回书里。" />

      <div className="flex min-h-0 flex-1 flex-col px-8 pb-8">
        <motion.div
          initial={m.reduce ? false : { opacity: 0, y: m.rise }}
          animate={{ opacity: 1, y: 0 }}
          transition={m.enter}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <Toolbar
            query={query}
            onQuery={(value) => setNotesView({ query: value })}
            filter={filter}
            onFilter={(value) => setNotesView({ filter: value })}
            total={total}
            visible={visible}
            narrowed={narrowed}
            managing={managing}
            onToggleManaging={() => (managing ? exitManaging() : setManaging(true))}
            onExport={() => setExporting("shown")}
          />

          <div ref={scrollerRef} data-notes-scroller className="min-h-0 flex-1 overflow-y-auto">
            {readError ? (
              <QueryError
                error={readError}
                onRetry={retryRead}
                icon={<Notebook size={26} weight="duotone" />}
                title="笔记读不出来"
                description="标注或书库这次没有读出来。先重试一次；如果还是不行，多半是本地的数据库文件出了问题。"
                className="min-h-[40vh]"
              />
            ) : loading && everything.length === 0 ? (
              <p className="text-text-3 flex h-full items-center justify-center text-[13px]">
                正在读取标注…
              </p>
            ) : shown.length === 0 ? (
              <Board
                narrowed={narrowed}
                hasAny={total.highlights > 0}
                onClear={() => setNotesView({ query: "", filter: "all" })}
              />
            ) : (
              <div className="pb-4">
                {shown.map((group) => (
                  <BookSection
                    key={group.book.id}
                    group={group}
                    onOpen={open}
                    managing={managing}
                    selected={selected}
                    onToggleSelect={toggleSelect}
                    onAiDraft={(id) => setDraftIds([id])}
                    coverOnScreen={coverOnScreen}
                    onOpenBook={openBook}
                  />
                ))}
              </div>
            )}
          </div>
        </motion.div>
      </div>

      <OverlayPortal>
        {/* No scrim behind the bar — see the Escape handler above for what one
            cost the shelf. The wrapper is always mounted, with the bar itself
            inside `AnimatePresence`: the placement effect writes the pane's
            gutters onto the wrapper as padding, and a `fixed inset-x-0` box has
            no width ceiling for those gutters to run into. Empty it is
            zero-height and `pointer-events-none`, so it costs nothing between
            uses. */}
        <div
          ref={batchBarRef}
          className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center"
        >
          <AnimatePresence>
            {managing && (
              <motion.div
                initial={{ opacity: 0, y: m.reduce ? 0 : 16, scale: m.reduce ? 1 : 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: m.reduce ? 0 : 16, scale: m.reduce ? 1 : 0.96 }}
                transition={m.panel}
                // Centred by the wrapper's flex, not by a `-translate-x-1/2`:
                // motion writes `transform` for the spring, and a half-width
                // nudge is only safe in a property it does not touch.
                className="glass-2 shadow-panel pointer-events-auto flex items-center gap-1.5 rounded-2xl p-2 pl-4 whitespace-nowrap"
                data-batch-bar
              >
                <span className="text-text-2 mr-1 text-sm whitespace-nowrap">
                  已选{" "}
                  <motion.span
                    key={pickedCount}
                    initial={{ y: 8, opacity: 0 }}
                    animate={{ y: 0, opacity: 1 }}
                    transition={SPRING.tap}
                    className="text-text-1 inline-block font-semibold tabular-nums"
                  >
                    {pickedCount}
                  </motion.span>{" "}
                  条
                </span>
                <GlassButton size="sm" variant="subtle" onClick={toggleSelectAll}>
                  {allSelected ? "取消全选" : "全选"}
                </GlassButton>
                <GlassButton
                  size="sm"
                  variant="subtle"
                  disabled={pickedCount === 0}
                  onClick={() => setExporting("selection")}
                >
                  <Export size={13} /> 导出所选
                </GlassButton>
                <GlassButton
                  size="sm"
                  variant="subtle"
                  // Desktop calls the model; ?demo=1 answers from the sample
                  // store so the sheet can be walked in a browser.
                  disabled={pickedCount === 0 || (!isDesktopRuntime && !demoEnabled())}
                  onClick={() =>
                    setDraftIds(
                      picked.flatMap((group) => group.entries.map((entry) => entry.annotation.id)),
                    )
                  }
                >
                  <Sparkle size={13} /> AI 补笔记
                </GlassButton>
                <GlassButton
                  size="sm"
                  variant="ghost"
                  className="text-danger"
                  disabled={pickedCount === 0 || removeMany.isPending}
                  onClick={() => setConfirmDelete(true)}
                >
                  删除
                </GlassButton>
                <GlassButton size="sm" variant="primary" onClick={exitManaging}>
                  完成
                </GlassButton>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </OverlayPortal>

      <GlassDialog
        open={confirmDelete}
        onOpenChange={(next) => {
          if (!next) setConfirmDelete(false);
        }}
        title={`删除选中的 ${pickedCount} 条标注？`}
        description="这些标注会从它们所在的书里一并消失，写在旁边的笔记也一样。此操作无法撤销。"
        widthClass="w-[min(92vw,420px)]"
      >
        <div className="flex justify-end gap-2">
          <GlassButton
            variant="subtle"
            onClick={() => setConfirmDelete(false)}
            disabled={removeMany.isPending}
          >
            取消
          </GlassButton>
          <GlassButton
            variant="ghost"
            className="text-danger"
            onClick={confirmBatchDelete}
            disabled={removeMany.isPending}
          >
            删除
          </GlassButton>
        </div>
      </GlassDialog>

      {/* Exporting happens over the page, not instead of it: the list stays
          where it was, and closing the dialog puts the reader back on the rows
          they were reading from. */}
      {exporting !== null && (
        <Suspense fallback={null}>
          <ExportNotesDialog
            subject={
              target.length === 1
                ? `《${target[0]?.book.title ?? ""}》`
                : `这 ${target.length} 本书`
            }
            name={target.length === 1 ? (target[0]?.book.title ?? "") : "笔记"}
            highlights={targetCount.highlights}
            notes={targetCount.notes}
            busy={exportSelection.isPending}
            error={exportSelection.error ? String(exportSelection.error) : null}
            onCancel={() => {
              setExporting(null);
              exportSelection.reset();
            }}
            onConfirm={(path, format, includeAi) =>
              exportSelection.mutate(
                {
                  ...exportPayload(target),
                  path,
                  name: target.length === 1 ? (target[0]?.book.title ?? "") : "笔记",
                  format,
                  includeAi,
                },
                { onSuccess: () => setExporting(null) },
              )
            }
          />
        </Suspense>
      )}

      <AiNoteDialog
        open={draftIds !== null}
        ids={draftIds ?? []}
        onClose={() => setDraftIds(null)}
      />
    </div>
  );
}

function Toolbar({
  query,
  onQuery,
  filter,
  onFilter,
  total,
  visible,
  narrowed,
  managing,
  onToggleManaging,
  onExport,
}: {
  query: string;
  onQuery: (value: string) => void;
  filter: FilterValue;
  onFilter: (value: FilterValue) => void;
  total: { highlights: number; notes: number };
  visible: { highlights: number; notes: number };
  narrowed: boolean;
  managing: boolean;
  onToggleManaging: () => void;
  onExport: () => void;
}) {
  const reduce = useReducedMotion();
  return (
    <div className="border-hairline flex flex-wrap items-center gap-3 border-b px-4 py-3">
      <div className="relative min-w-[180px] flex-1">
        <MagnifyingGlass
          size={14}
          className="text-text-3 pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2"
        />
        <input
          type="text"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          placeholder="搜索原文、笔记或书名"
          aria-label="搜索标注"
          className="glass text-text-1 placeholder:text-text-3 focus-visible:border-accent focus-visible:bg-surface-2 h-8 w-full rounded-md border pr-8 pl-8 text-[13px] transition-colors focus-visible:outline-none"
        />
        {query !== "" && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => onQuery("")}
            className="focus-visible:focus-ring text-text-3 hover:text-text-1 absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 transition-colors"
          >
            <X size={13} />
          </button>
        )}
      </div>

      {/* Segmented control; the highlight is one element shared between the two
          cells, so the fill slides rather than cross-fading. The cells carry
          `aria-pressed` themselves — the shelf's layout switch does the same,
          and a `role="group"` wrapper on a `div` is not worth a `fieldset`. */}
      <div className="glass flex items-center rounded-full p-0.5">
        {FILTERS.map((option) => {
          const active = filter === option.value;
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={active}
              onClick={() => onFilter(option.value)}
              className={cn(
                "focus-visible:focus-ring relative flex h-7 items-center rounded-full px-3 text-[12.5px] transition-colors",
                active ? "text-text-1" : "text-text-3 hover:text-text-2",
              )}
            >
              {active && (
                <motion.span
                  layoutId="notes-filter-pill"
                  className="bg-surface-3 shadow-glass absolute inset-0 rounded-full"
                  transition={reduce ? { duration: 0 } : SPRING.layout}
                />
              )}
              <span className="relative">{option.label}</span>
            </button>
          );
        })}
      </div>

      <p className="text-text-3 shrink-0 text-[12px]">
        {narrowed
          ? `${visible.highlights} / ${total.highlights} 条`
          : `${total.highlights} 条标注 · ${total.notes} 条笔记`}
      </p>

      {/* Exporting the screen is the reader's plain reading of "导出" — what is
          on it, filtered and all. Exporting a *selection* is the batch bar's
          job, and says so. */}
      <GlassButton
        size="sm"
        variant="subtle"
        disabled={visible.highlights === 0}
        onClick={onExport}
      >
        <Export size={14} /> 导出
      </GlassButton>
      {/* Disabled with nothing to manage: entering a selection mode over an
          empty list is a mode with no way to leave except the bar's 完成, which
          reads as a dead end. */}
      <GlassButton
        size="sm"
        variant={managing ? "primary" : "subtle"}
        disabled={!managing && visible.highlights === 0}
        onClick={onToggleManaging}
      >
        <CheckSquare size={14} /> {managing ? "完成" : "选择"}
      </GlassButton>

      {/* A resident live region carrying one sentence, rather than a region
          inserted with its text already in it: screen readers announce changes
          to a region they already know about far more reliably than they
          announce a region that arrived mid-sentence. */}
      <output className="sr-only">
        {narrowed
          ? `筛选后 ${visible.highlights} 条标注，其中 ${visible.notes} 条写了笔记`
          : `共 ${total.highlights} 条标注，其中 ${total.notes} 条写了笔记`}
      </output>
    </div>
  );
}

/** One book's highlights, under a header that names the book. */
function BookSection({
  group,
  onOpen,
  managing,
  selected,
  onToggleSelect,
  onAiDraft,
  coverOnScreen,
  onOpenBook,
}: {
  group: BookNotes;
  onOpen: (entry: NoteEntry) => void;
  managing: boolean;
  selected: ReadonlySet<string>;
  onToggleSelect: (id: string) => void;
  onAiDraft: (id: string) => void;
  coverOnScreen: (box: Omit<CoverBox, "radius">) => boolean;
  onOpenBook: (bookId: string) => void;
}) {
  const { book, entries } = group;
  // The cover a reader flies home to. Only the matching section claims the
  // flight, and it hides its own thumbnail until the flight has landed. It is
  // also the thumbnail the cover takes off from when this book is opened from
  // 笔记 — the same shared element in the other direction.
  const coverRef = useRef<HTMLButtonElement>(null);
  const flying = useBookHandoff((s) => s.id === book.id);
  const beginHandoff = useBookHandoff((s) => s.begin);
  useLandingBox(book.id, coverRef, "shelf", coverOnScreen);
  const openBook = () => {
    const cover = coverRef.current;
    if (cover) {
      // `origin` stays null: the reader's header claims any inbound flight,
      // and on the way back this section claims a null-origin flight. Passing
      // a named origin would strand the cover with no landing pad here.
      beginHandoff({
        id: book.id,
        coverUrl: book.coverUrl ?? null,
        from: boxOf(cover),
        side: "shelf",
      });
    }
    onOpenBook(book.id);
  };
  // The page uses this to find the section for the book the reader just left,
  // before the flight starts looking for a landing box.
  const recap = useAiChat();
  const saved = useSavedRecap(book.id);
  const saveRecap = useSaveRecap();
  /** An arrangement, not a note: it gets a label and a fold, so a long answer
   *  cannot bury the reader's own highlights underneath it. */
  const [recapOpen, setRecapOpen] = useState(false);

  /** The stream is a preview; the stored copy is what survives a page switch.
   *  A preview that differs from the stored one is the only thing 保存 can write. */
  const review = recap.text || saved.data || "";
  const draft = recap.text.trim() !== "" && recap.text !== saved.data;
  /** The id the read-aloud button publishes, and the one `AiSpeechText` matches
   *  to wash the sentence under the voice. Without the same id the highlight
   *  would have no way to know whose voice is on. */
  const recapId = `notes-recap:${book.id}`;
  const recapSpeaking = useSpeechSession(
    (state) => state.origin === "ai" && state.activeId === recapId,
  );
  // A wash inside a four-line clamp is a wash nobody can see. Derived, not
  // stored: the voice either is on this answer or it is not, so the fold opens
  // for exactly as long as the wash can be seen and closes when the voice
  // leaves — no effect copying one piece of state into another.
  const recapExpanded = recapOpen || recapSpeaking;
  const [foldRef, foldHeight] = useFoldHeight(recapExpanded);
  // Only a note is the reader saying something; a bare highlight is a passage
  // they marked. An all-highlight book has nothing for the model to arrange.
  const noted = entries.filter((entry) => (entry.annotation.note ?? "").trim() !== "").length;
  let blocked: string | undefined;
  if (!isDesktopRuntime) blocked = "AI 整理需要调用模型，只在桌面端可用";
  else if (noted === 0) blocked = "给划线写上笔记后才能整理";
  return (
    <section className="px-4 pt-4 first:pt-3">
      <header className="flex items-center gap-3 px-1 pb-2">
        {/* The cover and the title open the book itself, not the first
            highlight — the rows own the deeper link. Disabled in manage mode,
            where nothing opens. */}
        <button
          ref={coverRef}
          data-note-cover={book.id}
          type="button"
          aria-label={`在书中打开《${displayTitle(book.title)}》`}
          title="在书中打开"
          disabled={managing}
          onClick={openBook}
          className={cn(
            "border-hairline focus-visible:focus-ring h-9 w-[27px] shrink-0 cursor-pointer overflow-hidden rounded-[3px] disabled:pointer-events-none",
            flying && "opacity-0",
          )}
        >
          {book.coverUrl ? (
            <img src={book.coverUrl} alt="" className="h-full w-full object-cover" />
          ) : (
            <span className="text-text-3 flex h-full w-full items-center justify-center">
              <BookOpen size={13} />
            </span>
          )}
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="text-text-1 min-w-0 text-[13.5px] font-medium">
            <button
              type="button"
              title={book.title}
              disabled={managing}
              onClick={openBook}
              className="focus-visible:focus-ring block w-full cursor-pointer truncate text-left hover:underline disabled:pointer-events-none disabled:no-underline"
            >
              {displayTitle(book.title)}
            </button>
          </h2>
          <p className="text-text-3 truncate text-[11.5px]">{authorLine(book)}</p>
        </div>
        {/* The reason lives on the wrapper: a disabled GlassButton is
            pointer-events-none, and a hint the reader cannot hover is no hint. */}
        <span className="shrink-0" title={blocked}>
          <GlassButton
            size="sm"
            variant="subtle"
            disabled={blocked !== undefined || recap.streaming}
            onClick={() => recap.sendNotesRecap(book.id)}
            className="h-7 rounded-full px-2.5 text-[11.5px]"
            live={recap.streaming}
          >
            {recap.streaming ? "AI 整理中…" : review ? "重新整理" : "AI 整理成一段"}
          </GlassButton>
        </span>
        <span className="text-text-3 shrink-0 text-[11.5px]">{entries.length} 条</span>
      </header>

      {(review || recap.error) && (
        <div
          className={cn(
            "border-hairline mb-2 rounded-lg border px-3 py-2.5",
            // 霞: the same field line the structured-notes card wears — the
            // card is what the model is writing into, and a rim on a card this
            // wide reads as a neon frame rather than as a lit edge.
            recap.streaming && "ai-field",
          )}
        >
          {recap.error ? (
            <AiErrorCard message={recap.error} />
          ) : (
            <>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="text-text-3 text-[11px]">
                  {draft ? "AI 整理 · 未保存" : "AI 整理 · 已保存"}
                </span>
                <div className="flex items-center gap-2">
                  {draft && (
                    <button
                      type="button"
                      disabled={recap.streaming || saveRecap.isPending}
                      onClick={() => saveRecap.mutate({ bookId: book.id, text: recap.text })}
                      className="text-accent focus-visible:focus-ring text-[11px] font-medium transition-colors hover:opacity-70 disabled:opacity-45"
                    >
                      {saveRecap.isPending ? "保存中…" : "保存"}
                    </button>
                  )}
                  {/* ponytail: a character count stands in for measuring rendered
                      lines; below it the text never needs a clamp. Upgrade to a
                      measured height only if the fold has to be exact. */}
                  {review.length > 160 && !recapSpeaking && (
                    <FoldToggle
                      expanded={recapExpanded}
                      onClick={() => setRecapOpen((open) => !open)}
                    />
                  )}
                </div>
              </div>
              <div className="flex items-start gap-2">
                {/* One box whose height travels between the two readings, so
                    the fold is one change rather than a collapse followed by an
                    expansion. The inner node swaps synchronously; `useFoldHeight`
                    measures it before paint and animates the difference. */}
                <motion.div
                  ref={foldRef}
                  style={{ height: foldHeight, overflow: "hidden" }}
                  className="min-w-0 flex-1"
                >
                  {/* Same ink and leading in both readings, so the swap itself
                      has nothing to jump: the new content fades in while the
                      height travels, and the extra lines are revealed by the
                      clip rather than popping in all at once. */}
                  <motion.div
                    key={recapExpanded ? "full" : "short"}
                    initial={{ opacity: 0.5 }}
                    animate={{ opacity: 1 }}
                    transition={{ duration: FOLD_MS }}
                  >
                    {recapExpanded ? (
                      // The wash measures the exact string the voice was given,
                      // so the expanded view must be the layout that marks it
                      // up — a clamped paragraph has no map back to the units.
                      <AiSpeechText id={recapId} text={review} />
                    ) : (
                      <p
                        className={cn(
                          "text-text-1 text-[13px] leading-relaxed",
                          review.length > 160 && "line-clamp-4",
                        )}
                      >
                        {review}
                      </p>
                    )}
                  </motion.div>
                </motion.div>
                <AiSpeechButton
                  id={recapId}
                  text={review}
                  title="批注回顾"
                  chapter={displayTitle(book.title)}
                  coverUrl={book.coverUrl}
                  disabled={recap.streaming}
                  streaming={recap.streaming}
                  label="朗读这段回顾"
                />
              </div>
              {draft && saved.data && (
                <p className="text-text-3 mt-1.5 text-[11px]">保存后会覆盖上一次保存的版本。</p>
              )}
            </>
          )}
        </div>
      )}

      <StructuredNotesCard
        bookId={book.id}
        title={displayTitle(book.title)}
        coverUrl={book.coverUrl ?? undefined}
        disabled={blocked !== undefined}
      />

      <ul className="space-y-0.5">
        {entries.map((entry) => (
          <NoteRow
            key={entry.annotation.id}
            entry={entry}
            onOpen={onOpen}
            managing={managing}
            selected={selected.has(entry.annotation.id)}
            onToggleSelect={onToggleSelect}
            onAiDraft={onAiDraft}
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * One highlight: the passage, where it lives, and the note hanging off it.
 *
 * The row owns its own mutations rather than taking them as props, because the
 * cache patch a note write performs is keyed by book — a single shared mutation
 * would have to be re-pointed at a different book for every row.
 *
 * In manage mode the row becomes one big target: an overlay button carries the
 * gesture and takes its name from the passage, and the content underneath drops
 * pointer events so a click anywhere on the row — passage, meta line or note —
 * lands on it. The passage stops being a button in that mode rather than
 * becoming a second one, because a focusable control buried under an overlay is
 * reachable by Tab and clickable by nobody.
 */
function NoteRow({
  entry,
  onOpen,
  managing,
  selected,
  onToggleSelect,
  onAiDraft,
}: {
  entry: NoteEntry;
  onOpen: (entry: NoteEntry) => void;
  managing: boolean;
  selected: boolean;
  onToggleSelect: (id: string) => void;
  onAiDraft: (id: string) => void;
}) {
  const { annotation, book } = entry;
  const setNote = useSetAnnotationNote(book.id);
  const remove = useDeleteAnnotation(book.id);
  const busy = setNote.isPending || remove.isPending;
  /** The backend only drafts for highlights with no note. Offering the button
   *  on a row that already has one would produce nothing but an error. */
  const canDraft = (annotation.note ?? "").trim() === "";
  const [editing, setEditing] = useState(false);
  /** Names the overlay button after the passage it stands for: an empty overlay
   *  has no accessible name of its own, and the passage is the one thing that
   *  tells this row apart from its neighbours. */
  const passageId = useId();

  return (
    <li
      className={cn(
        "note-row relative flex gap-2.5 rounded-lg px-2 py-2.5 transition-colors",
        selected ? "bg-surface-2" : "hover:bg-surface-1",
      )}
    >
      {managing && (
        <button
          type="button"
          aria-pressed={selected}
          aria-labelledby={passageId}
          onClick={() => onToggleSelect(annotation.id)}
          className="focus-visible:focus-ring absolute inset-0 z-10 rounded-lg"
        />
      )}

      {/* The ink the passage carries in the book, so a row is recognisable as
          the highlight it is rather than as a generic quotation. */}
      <span
        aria-hidden
        className="pointer-events-none w-[3px] shrink-0 self-stretch rounded-full"
        style={{ background: inkColor(annotation) }}
      />
      <div className={cn("min-w-0 flex-1", managing && "pointer-events-none")}>
        {managing ? (
          <p id={passageId} className="text-text-1 text-[13px] leading-relaxed">
            {annotation.text}
          </p>
        ) : (
          <button
            type="button"
            onClick={() => onOpen(entry)}
            title="在书中打开"
            className="focus-visible:focus-ring text-text-1 block w-full rounded-md text-left text-[13px] leading-relaxed"
          >
            {annotation.text}
          </button>
        )}

        <div className="mt-1 flex items-center gap-1">
          <p className="text-text-3 flex-1 text-[11px]">
            第 {annotation.chapterIdx + 1} {unitLabel(book.format)}
          </p>
          {managing ? (
            <CheckMark selected={selected} />
          ) : (
            // `.note-row-actions` is the row's hover reveal, shared with the
            // 添加笔记 button below — see globals.css. It is a wrapper so all
            // three icons arrive and leave as one gesture rather than three
            // separate fades.
            <div className="note-row-actions flex items-center gap-1">
              {/* An explicit way into the note. Clicking the note's own text has
                  always opened the editor, but nothing said so — a pencil next
                  to the other two row actions is the affordance the text could
                  not be. Disabled while the field is open, so it does not read
                  as a second, competing action. */}
              <button
                type="button"
                aria-label="编辑笔记"
                title="编辑笔记"
                disabled={busy || editing}
                onClick={() => setEditing(true)}
                className="focus-visible:focus-ring text-text-3 hover:text-text-1 rounded p-1.5 transition-colors disabled:opacity-40"
              >
                <NotePencil size={13} />
              </button>
              {canDraft && (isDesktopRuntime || demoEnabled()) && (
                <button
                  type="button"
                  aria-label="AI 补笔记"
                  title="AI 补笔记"
                  disabled={busy || editing}
                  onClick={() => onAiDraft(annotation.id)}
                  className="focus-visible:focus-ring text-text-3 hover:text-accent rounded p-1.5 transition-colors disabled:opacity-40"
                >
                  <Sparkle size={13} />
                </button>
              )}
              <button
                type="button"
                aria-label="在书中打开"
                title="在书中打开"
                onClick={() => onOpen(entry)}
                className="focus-visible:focus-ring text-text-3 hover:text-text-1 rounded p-1.5 transition-colors"
              >
                <ArrowSquareOut size={13} />
              </button>
              <button
                type="button"
                aria-label="删除标注"
                title="删除标注"
                disabled={busy}
                onClick={() => remove.mutate(annotation.id)}
                className="focus-visible:focus-ring text-text-3 hover:text-danger rounded p-1.5 transition-colors disabled:opacity-50"
              >
                <Trash size={13} />
              </button>
            </div>
          )}
        </div>

        {/* In manage mode the note is read-only prose rather than a cell: the
            reader still needs it to judge the row, but there is nothing to edit
            on the way to a delete. */}
        {managing ? (
          annotation.note !== null && (
            <p className="border-hairline text-text-2 mt-1.5 border-l pl-2.5 text-[12.5px] leading-relaxed whitespace-pre-wrap">
              {annotation.note}
            </p>
          )
        ) : (
          <div className="mt-1.5">
            <NoteCell
              note={annotation.note ?? null}
              disabled={busy}
              editing={editing}
              revealOnHover
              onEditingChange={setEditing}
              onSave={(note) => setNote.mutate({ id: annotation.id, note })}
            />
          </div>
        )}
      </div>
    </li>
  );
}

/** The selected state of a row in manage mode — the same mark the shelf's tiles
 *  wear, so the two selection modes read as one gesture. */
function CheckMark({ selected }: { selected: boolean }) {
  return (
    <span
      className={cn(
        "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-colors",
        selected ? "border-accent bg-accent text-on-accent" : "border-hairline",
      )}
    >
      <motion.span
        initial={false}
        animate={{ scale: selected ? 1 : 0.4, opacity: selected ? 1 : 0 }}
        transition={SPRING.tap}
        className="flex"
      >
        <Check size={12} weight="bold" />
      </motion.span>
    </span>
  );
}

/**
 * Nothing to show — either because nothing was ever marked, or because the
 * filter excluded everything. The two want different sentences: one is a
 * starting point, the other is a dead end with a way out of it.
 */
function Board({
  narrowed,
  hasAny,
  onClear,
}: {
  narrowed: boolean;
  hasAny: boolean;
  onClear: () => void;
}) {
  if (narrowed && hasAny) {
    return (
      <EmptyState
        icon={<MagnifyingGlass size={22} weight="duotone" />}
        title="没有匹配的标注"
        description="换一个词试试，或者把筛选放宽。"
        action={
          <button
            type="button"
            onClick={onClear}
            className="press focus-visible:focus-ring border-hairline text-text-2 hover:text-text-1 rounded-md border px-3.5 py-1.5 text-[13px] transition-colors"
          >
            清空筛选
          </button>
        }
      />
    );
  }

  return (
    <EmptyState
      icon={<Notebook size={22} weight="duotone" />}
      title="还没有标注"
      description="在阅读器里选中正文就能划线和写笔记，它们会按书归到这里。"
    />
  );
}
