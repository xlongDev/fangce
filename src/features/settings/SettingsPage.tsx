import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Archive,
  ArrowsClockwise,
  ArrowSquareOut,
  BookOpenText,
  CaretDown,
  CaretRight,
  ClockCounterClockwise,
  CloudArrowUp,
  Copy,
  FolderOpen,
  Monitor,
  Moon,
  Sun,
  Info,
  Palette,
  Trash,
  TextAa,
} from "@phosphor-icons/react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useLocation, useNavigate } from "react-router-dom";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { relaunch } from "@tauri-apps/plugin-process";

import { GlassButton, GlassIconButton } from "@/components/glass/button";
import { GlassDialog } from "@/components/glass/overlay";
import { GlassInput, GlassSwitch } from "@/components/glass/input";
import appIcon from "../../../src-tauri/icons/128x128@2x.png";
import {
  ACCENT_PRESETS,
  accentHex,
  useSettings,
  type AccentChoice,
  type ShelfDensity,
  type ThemeMode,
} from "@/stores/settings";
import { resetAllSettings } from "@/stores/reset";
import { showToast } from "@/stores/toasts";
import { useSystemInfo } from "@/hooks/useSystemInfo";
import { useFontOptions } from "@/hooks/useFontOptions";
import { useReaderSettings } from "@/stores/reader";
import { useSavePath } from "@/hooks/useSavePath";
import { useSaveSyncConfig, useSyncConfig, useSyncNow, useTestSyncConfig } from "@/hooks/useSync";
import { useDeleteDictionary, useDictionaries, useImportDictionary } from "@/hooks/useDictionaries";
import { useDeleteFont, useFonts, useImportFont } from "@/hooks/useFonts";
import { useDownloadCatalogFont, useRemoveCatalogFont } from "@/hooks/useCatalogFonts";
import { CATALOG_FONTS, catalogSheetBytes, type CatalogFont } from "@/lib/fontCatalog";
import { useUpdater, type UpdateState } from "@/stores/updater";
import { useExportBackup, useExportDatabaseBackup, useStageBackup } from "@/hooks/useBackup";
import { useOperations, useUndoOperation } from "@/hooks/useLibrary";
import { ipc, isDesktopRuntime } from "@/lib/ipc";
import { acceptOf, pickFiles as pickBrowserFiles } from "@/lib/pickFile";
import { formatFileSize } from "@/features/library/format";
import { ColorPicker } from "@/features/reader/ColorPicker";
import {
  Actions,
  Feedback,
  Row,
  SECTIONS,
  SettingsGroup,
  Unsaved,
  type SectionId,
} from "@/features/settings/section";
import { AiSection } from "@/features/settings/ai/AiForm";
import { CatalogExportRow } from "@/features/settings/CatalogExportRow";
import { KindleSection } from "@/features/settings/KindleSection";
import { KeymapSection } from "@/features/settings/KeymapSection";
import { SecretsNotice } from "@/features/settings/SecretsNotice";
import { StorageSection } from "@/features/settings/StorageSection";
import type { Operation, SyncChange, SyncConfig, SyncReport, SyncTally } from "@/types/ipc";
import { cn } from "@/lib/cn";
import { DURATION, EASE_LAND, EASE_OUT, SPRING } from "@/lib/motion";

/**
 * The rail is a jump table over the groups that actually mount. Send to Kindle
 * has no SMTP relay in the browser, so its group returns null there — leaving
 * its rail entry would give the reader a jump to nowhere.
 */
const VISIBLE_SECTIONS = isDesktopRuntime
  ? SECTIONS
  : SECTIONS.filter((section) => section.id !== "kindle");

/**
 * Whether the pane has nowhere left to scroll.
 *
 * Its own function because the scroll handler and a rail jump both need it and
 * have to mean the same thing by it — including that a pane taller than its
 * content is *not* at the end, or the last group would be highlighted from the
 * first frame. The last two groups cannot be scrolled to the top at all: the
 * pane stops at the bottom, and that is the case a jump has to recognise as
 * having arrived.
 */
function scrolledToEnd(root: HTMLElement): boolean {
  const scrollable = root.scrollHeight > root.clientHeight + 8;
  return scrollable && root.scrollTop + root.clientHeight >= root.scrollHeight - 8;
}

/**
 * Where in the pane a jump can actually put a group.
 *
 * Asking for more than the pane can scroll clamps to the bottom, so a group past
 * the end is as far up as the bottom and nowhere further. This is the question a
 * jump's arrival is about — "is the pane where it can get to?" — and asking
 * `scrolledToEnd` instead answers it wrongly in the case that matters: a pane
 * parked at its bottom, asked for a group further *up*, is at the end and has
 * not moved at all, so the claim was dropped on the spot and the sight-line rule
 * below lit the last group while the pane went on to show 同步.
 */
function reachableTop(root: HTMLElement, top: number): number {
  return Math.min(top, root.scrollHeight - root.clientHeight);
}

/** Ease-in-out cubic: slow off the mark, soft landing. */
function easeInOut(p: number): number {
  return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
}

const THEMES: readonly { value: ThemeMode; label: string; icon: typeof Sun }[] = [
  { value: "light", label: "浅色", icon: Sun },
  // Light → system → dark, the same scale as the sidebar's own switcher: three
  // points from explicit to explicit, with the automatic choice in the middle.
  { value: "system", label: "跟随系统", icon: Monitor },
  { value: "dark", label: "深色", icon: Moon },
];

/** One ripple, keyed by a counter so a second click restarts it mid-flight. */
interface AccentPulse {
  key: string;
  seq: number;
}

/**
 * A preset bead, the rainbow one included.
 *
 * The selection ring is one shared layout element rather than six independent
 * box-shadows: a change of accent then reads as the ring travelling to the new
 * colour, not as two unrelated states swapping. The ripple is the other half —
 * it happens at the bead that was pressed, which is where the eye already is.
 */
function AccentBead({
  label,
  id,
  color,
  background,
  active,
  ringId,
  pulse,
  reduce,
  onSelect,
  onPulseDone,
}: {
  label: string;
  id: string;
  color: string;
  background?: string;
  active: boolean;
  ringId: string;
  pulse: AccentPulse | null;
  reduce: boolean;
  onSelect: () => void;
  onPulseDone: (seq: number) => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      title={label}
      data-accent-id={id}
      onClick={onSelect}
      className={cn(
        "focus-visible:focus-ring relative flex h-7 w-7 items-center justify-center rounded-full transition-transform",
        active ? "scale-105" : "hover:scale-105",
      )}
    >
      {active && (
        <motion.span
          layoutId={ringId}
          aria-hidden
          data-accent-ring
          // The ring hugs the 16px dot, not the 28px hit area: `inset-1`
          // leaves a 2px gap, so the shadow reads as a ring rather than a halo.
          className="pointer-events-none absolute inset-1 rounded-full"
          style={{ boxShadow: `0 0 0 1.5px var(--surface-3), 0 0 0 2.5px ${color}` }}
          transition={reduce ? { duration: 0 } : SPRING.layout}
        />
      )}
      <span
        aria-hidden
        className="block h-4 w-4 rounded-full"
        // Never hand React an undefined `background`: writing the shorthand
        // clears the `background-color` set beside it, leaving an empty bead.
        style={background ? { background } : { backgroundColor: color }}
      />
      {pulse && (
        <motion.span
          key={pulse.seq}
          aria-hidden
          data-accent-pulse
          className="pointer-events-none absolute inset-0 rounded-full"
          style={{ boxShadow: `0 0 0 1.5px ${color}` }}
          initial={{ scale: 0.8, opacity: 0.6 }}
          animate={{ scale: 1.9, opacity: 0 }}
          transition={{ duration: 0.45, ease: EASE_LAND }}
          onAnimationComplete={() => onPulseDone(pulse.seq)}
        />
      )}
    </button>
  );
}

/**
 * Presets first, then one rainbow bead for a colour of the reader's own. The
 * picker stays in the row rather than opening a native dialog, the same reason
 * the reader's ruler colour uses `ColorPicker`.
 */
function AccentRow({
  accent,
  onChange,
}: {
  accent: AccentChoice;
  onChange: (choice: AccentChoice) => void;
}) {
  const reduce = useReducedMotion();
  const ringId = useId();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pulse, setPulse] = useState<AccentPulse | null>(null);
  const seq = useRef(0);
  const custom = accent.kind === "custom" ? accent.hex : null;
  const selected = accent.kind === "preset" ? accent.id : null;

  /** Feedback alone — opening the picker must not adopt a colour yet. */
  const ripple = (key: string) => {
    if (reduce) return;
    seq.current += 1;
    setPulse({ key, seq: seq.current });
  };

  /** A change of colour, with the ripple at the bead that caused it. */
  const choose = (key: string, choice: AccentChoice) => {
    onChange(choice);
    setPickerOpen(false);
    ripple(key);
  };

  const pulseDone = (done: number) =>
    setPulse((current) => (current?.seq === done ? null : current));

  return (
    <Row
      label="强调色"
      hint="按钮、焦点与筛选标记的颜色。预设按明暗各取一档；自定义色两档通用，按钮文字依据亮度自动选择。"
    >
      <div className="w-full">
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          {ACCENT_PRESETS.map((preset) => (
            <AccentBead
              key={preset.id}
              label={preset.label}
              id={preset.id}
              color={preset.dark}
              active={selected === preset.id}
              ringId={`accent-ring-${ringId}`}
              pulse={pulse?.key === preset.id ? pulse : null}
              reduce={!!reduce}
              onSelect={() => choose(preset.id, { kind: "preset", id: preset.id })}
              onPulseDone={pulseDone}
            />
          ))}
          <AccentBead
            label="自定义强调色"
            id="custom"
            color={custom ?? "#e9a13b"}
            background={
              custom
                ? undefined
                : "conic-gradient(from 40deg, #f76f6f, #ffd12e, #7cd92c, #56aee2, #b08fe8, #f76f6f)"
            }
            active={custom !== null}
            ringId={`accent-ring-${ringId}`}
            pulse={pulse?.key === "custom" ? pulse : null}
            reduce={!!reduce}
            onSelect={() => {
              setPickerOpen((wasOpen) => !wasOpen);
              if (!pickerOpen) ripple("custom");
            }}
            onPulseDone={pulseDone}
          />
        </div>
        <AnimatePresence initial={false}>
          {pickerOpen && (
            <motion.div
              key="accent-picker"
              data-accent-picker
              initial={{ height: 0 }}
              animate={{ height: "auto" }}
              exit={{ height: 0 }}
              transition={{ duration: reduce ? 0 : DURATION.base, ease: EASE_OUT }}
              className="overflow-hidden"
            >
              {/* The row only makes room; the contents drop into that room from
                  the bead above. Padding stays on the measured child so a
                  collapsed `height: 0` cannot leak it. */}
              <motion.div
                className="origin-top pt-3"
                initial={reduce ? { opacity: 0 } : { y: -10, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                exit={reduce ? { opacity: 0 } : { y: -8, opacity: 0 }}
                // Same curve as the height above: one easing for the whole
                // reveal, and no spring overshoot past the resting position.
                transition={{ duration: reduce ? 0 : DURATION.base, ease: EASE_OUT }}
              >
                <ColorPicker
                  value={custom ?? accentHex(accent, "dark")}
                  onChange={(hex) => onChange({ kind: "custom", hex })}
                />
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </Row>
  );
}

export function SettingsPage() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<SectionId>("appearance");
  const reduce = useReducedMotion();
  /** Each group's offset in the scroll container, cached — reading `offsetTop`
   *  per scroll frame would force a layout on every one of them. */
  const offsets = useRef<{ id: SectionId; top: number }[]>([]);
  /**
   * How many groups the cache was built from.
   *
   * A group that is not in the DOM yet when the cache is built is not watched by
   * the `ResizeObserver` either, and when it arrives every group below it *moves
   * without changing size* — a change no observer reports. Both `AI 助手` and
   * `同步` return `null` until their configs resolve, so this is the normal case
   * and not a corner: measured on the demo shelf, 关于 was cached at 1414 against
   * a real 2562, the AI form's height missing from everything below it. The
   * sight-line rule takes the last group whose top has passed the line, so with
   * that cache *every* group answered as passed and the rail read 关于 from the
   * first screen down — and a jump was told the pane had nowhere left to scroll,
   * which is how a click on 同步 ended up lighting 关于.
   */
  const counted = useRef(-1);

  const measure = useCallback(() => {
    const root = scrollRef.current;
    if (!root) return;
    // One query for both the count and the offsets: the count is what says the
    // cache is still about the same set of groups.
    const found = root.querySelectorAll("[data-section]");
    counted.current = found.length;
    offsets.current = VISIBLE_SECTIONS.map((section) => ({
      id: section.id,
      top: root.querySelector<HTMLElement>(`[data-section="${section.id}"]`)?.offsetTop ?? 0,
    }));
  }, []);

  /** The jump the rail asked for, held until the pane finishes travelling. */
  const jumping = useRef<{ id: SectionId; top: number } | null>(null);
  /** A rail jump waiting for a group whose config is still resolving. */
  const jumpFrame = useRef<number | undefined>(undefined);
  /** The running jump scroll, so a new click, wheel or unmount can stop it. */
  const scrollAnim = useRef<number | undefined>(undefined);
  /**
   * The arrival timer belongs to a *jump*, not to the effect that started it.
   * Left as a local `let` it outlived its jump: clicking a second rail entry
   * inside its 120ms window let the old timer release the new jump's claim
   * mid-flight, and the sight-line rule lit the sections being scrolled past
   * (measured: 词典 → 外观 → AI 助手 → 词典 on a 20ms second click).
   */
  const settleTimer = useRef<number | undefined>(undefined);

  /**
   * Where a finished jump left the pane.
   *
   * A smooth scroll that asked for more than the pane has keeps emitting events
   * at the position it stopped at — and the rule below reads that position as
   * "nowhere left to scroll", which is its signal to hand the highlight to the
   * *last* group. So the tail of the jump's own scroll arrives looking exactly
   * like the reader having scrolled to the bottom, and the rail lights the wrong
   * entry the moment a jump lands on a group that cannot reach the top.
   *
   * Held as a position rather than released on a deadline: the difference
   * between the two is *where* the pane is, not *when* the event arrived, and a
   * runner handing out scroll events five times a second is slower than any
   * settle timer that would be reasonable here. An event at this position is the
   * jump's own tail and is ignored; the first one at a different position is the
   * reader, and the rule resumes.
   */
  const settled = useRef<number | null>(null);

  /**
   * Which section the rail highlights: the last one whose top has passed a
   * sight-line 15% down the pane. An observer band was the first attempt, but
   * it reports the first section touching the band, which is the *previous*
   * one right after a rail jump — and it never reaches a short last group.
   */
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    // A form mounts once its config resolves and changes every offset below
    // it, so re-measure on layout changes rather than on a timer.
    const resize = new ResizeObserver(measure);
    resize.observe(root);
    /** Measure, and start watching every group the response contains. */
    const sync = () => {
      for (const section of root.querySelectorAll("[data-section]")) resize.observe(section);
      measure();
    };
    sync();

    // Released a beat after the pane stops moving, not the moment it arrives:
    // a scroll that asks for more than the pane has keeps emitting events at
    // the same position, and releasing on the first of them would let the next
    // one fall through to the sight-line rules. The timer lives on a ref rather
    // than here, and carries the claim it belongs to: a second rail click in
    // its 120ms window used to let the old timer release the *new* jump, and
    // the sight-line rule lit the groups being passed (词典 → 外观 → AI 助手 →
    // 词典, measured on a 20ms second click).
    const onScroll = () => {
      // A group can arrive after this effect ran — see `counted` — and re-reading
      // the offsets costs a query and no layout, where reading them per frame
      // would not.
      if (root.querySelectorAll("[data-section]").length !== counted.current) sync();

      // A jump owns the highlight while it is claimed. Two things go wrong
      // otherwise, and both read as the rail ignoring the click: the smooth
      // scroll passes through every group on the way, ticking the highlight
      // through each of them; and the last two groups cannot reach the top at
      // all — the pane runs out of scroll and stops at the bottom, where the
      // rule below hands the highlight to the final group. Measured on a
      // 1280×900 pane: 重置 asks for 2020 against a maximum of 1835.
      const jump = jumping.current;
      if (jump) {
        // "Arrived" is where the pane can put this group, so running out of
        // scroll is an arrival too — that is as far as it is ever going to get.
        if (Math.abs(root.scrollTop - reachableTop(root, jump.top)) < 2) {
          clearTimeout(settleTimer.current);
          settleTimer.current = window.setTimeout(() => {
            // A different claim means this timer belonged to a jump that has
            // already been superseded. Releasing now would hand the sight-line
            // rule the middle of the new jump.
            if (jumping.current !== jump) return;
            jumping.current = null;
            settled.current = root.scrollTop;
            settleTimer.current = undefined;
          }, 120);
        }
        return;
      }

      // The tail of a jump that has already let go: same position, so not the
      // reader. See `settled`.
      if (settled.current !== null) {
        if (Math.abs(root.scrollTop - settled.current) < 2) return;
        settled.current = null;
      }

      // At the end of the scroll the sight-line can still sit inside the group
      // above a short final one, so the bottom wins outright — but only when
      // there is something to scroll: a pane taller than its content is always
      // "at the end" and would otherwise highlight the last group from the
      // start.
      const atEnd = scrolledToEnd(root);
      const line = root.scrollTop + root.clientHeight * 0.15;
      const last = offsets.current.at(-1)?.id ?? "appearance";
      let current: SectionId = offsets.current[0]?.id ?? "appearance";
      for (const entry of offsets.current) if (entry.top <= line) current = entry.id;
      setActive(atEnd ? last : current);
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    // Real input ends a jump that is still travelling, so a claim cannot outlive
    // the reader taking the pane for themselves. Driven by input rather than by
    // `scroll` because a jump's own smooth scroll fires that too — the same
    // reason the shelf does it, and the same events.
    const drop = () => {
      if (scrollAnim.current !== undefined) {
        cancelAnimationFrame(scrollAnim.current);
        scrollAnim.current = undefined;
      }
      clearTimeout(settleTimer.current);
      settleTimer.current = undefined;
      if (jumping.current === null) return;
      jumping.current = null;
      settled.current = root.scrollTop;
    };
    root.addEventListener("wheel", drop, { passive: true });
    root.addEventListener("pointerdown", drop);
    return () => {
      clearTimeout(settleTimer.current);
      if (jumpFrame.current !== undefined) cancelAnimationFrame(jumpFrame.current);
      if (scrollAnim.current !== undefined) cancelAnimationFrame(scrollAnim.current);
      resize.disconnect();
      root.removeEventListener("scroll", onScroll);
      root.removeEventListener("wheel", drop);
      root.removeEventListener("pointerdown", drop);
    };
  }, [measure]);

  const jumpTo = useCallback(
    (id: SectionId) => {
      const root = scrollRef.current;
      if (!root) return;
      // Claim the highlight before the group exists: a form still loading its
      // config returns null, and a click with no immediate answer reads as
      // ignored. The same retry the hash jump uses, for the same reason.
      setActive(id);
      // Supersede the previous jump's arrival timer before claiming this one.
      // Its callback also checks claim identity, but there is no reason to
      // leave a dead timer armed for 120ms after every rail click.
      clearTimeout(settleTimer.current);
      settleTimer.current = undefined;
      if (jumpFrame.current !== undefined) cancelAnimationFrame(jumpFrame.current);
      let frames = 0;
      const seek = () => {
        const target = root.querySelector<HTMLElement>(`[data-section="${id}"]`);
        if (!target) {
          if (frames++ < 120) jumpFrame.current = requestAnimationFrame(seek);
          return;
        }
        const top = Math.max(target.offsetTop - 16, 0);
        jumping.current = { id, top };
        if (scrollAnim.current !== undefined) cancelAnimationFrame(scrollAnim.current);
        scrollAnim.current = undefined;
        if (reduce) {
          root.scrollTop = top;
        } else {
          // Not `scrollTo({ behavior: "smooth" })`: WebKit's native smooth
          // scroll covers a ~5,700px jump in about eight frames (~700px a
          // frame), and painting a band that size on this page takes 30–60ms
          // — measured as 42–64ms frames, which is what made the highlight
          // slide stutter. A gentler ease-in-out spread over ~40 frames keeps
          // each band small, and the per-frame cap stops a single slow frame
          // (a dense stretch of glass controls) from snowballing into a jump
          // two or three times larger on the next one.
          const from = root.scrollTop;
          const distance = Math.abs(top - from);
          const duration = Math.min(560, Math.max(240, 220 + distance * 0.06));
          const started = performance.now();
          const reachable = reachableTop(root, top);
          let last = started;
          const step = (now: number) => {
            const p = Math.min(1, (now - started) / duration);
            const desired = from + (reachable - from) * easeInOut(p);
            const gap = now - last;
            last = now;
            // A fixed 240px/frame cap stretches a 4,500px jump over 20+ frames
            // when WebKit drops below ~10fps (CI: ~1s/frame = 30s of continuous
            // scroll, where no control ever settles). Fast frames keep the cap
            // that bounds each painted band; slow frames land at the target.
            const delta = desired - root.scrollTop;
            root.scrollTop =
              gap > 100 || Math.abs(delta) <= 240
                ? desired
                : root.scrollTop + Math.sign(delta) * 240;
            if (p < 1 || Math.abs(reachable - root.scrollTop) >= 1) {
              scrollAnim.current = requestAnimationFrame(step);
            } else {
              root.scrollTop = reachable;
              scrollAnim.current = undefined;
            }
          };
          scrollAnim.current = requestAnimationFrame(step);
        }
        // A jump to where the pane can already reach fires no scroll event at all,
        // and a claim nobody releases would then swallow the reader's next scroll.
        // Compared against where the pane *can* go rather than where it was asked to
        // go: a pane parked at its bottom, asked for a group further up, is not there
        // yet — and releasing it here is what let the rule below light 关于 for a
        // click on 同步.
        if (Math.abs(root.scrollTop - reachableTop(root, top)) < 2) {
          jumping.current = null;
          settled.current = root.scrollTop;
        }
      };
      seek();
    },
    [reduce],
  );

  /**
   * `/settings#ai` — a link from elsewhere in the app, e.g. 去设置 beside an
   * API-key error in the reader's guide panel.
   *
   * The same jump the rail uses, for the same reason: a group's position is
   * only known to this pane. The retry is not defensive — `AI 助手` and `同步`
   * return `null` until their configs resolve, so the group a link is aimed at
   * is very often not in the DOM on the frame the route arrives. A hash naming
   * nothing (or a group that never mounts) leaves the pane where it is.
   */
  const { hash } = useLocation();
  useEffect(() => {
    const id = hash.slice(1) as SectionId;
    if (!VISIBLE_SECTIONS.some((section) => section.id === id)) return;
    let frames = 0;
    let frame = 0;
    const look = () => {
      const root = scrollRef.current;
      if (!root) return;
      if (root.querySelector(`[data-section="${id}"]`)) {
        jumpTo(id);
        return;
      }
      // ~2s at 60fps: long enough for a local config query, short enough that a
      // group which is never going to mount does not keep a frame loop alive.
      if (frames++ < 120) frame = requestAnimationFrame(look);
    };
    look();
    return () => cancelAnimationFrame(frame);
  }, [hash, jumpTo]);

  /**
   * One glass pane that travels along the rail, measured from the entry the
   * pane says is current.
   *
   * It used to be a `layoutId` pill mounted inside each active button: a fresh
   * raster of the material at every stop and a `transform` written by motion
   * every frame. This is the same device the tag rail and the sidebar use — one
   * element that never unmounts, moved by a CSS transition on the app's
   * spring token (`--ease-spring`, the overshoot is what makes it read as a
   * glide rather than a slide). It is also the only shape that works in both
   * layouts: the rail is a scrolling row under `lg` and a column at `lg`, so the
   * pane has to carry its own width and a horizontal offset too.
   *
   * Coordinates are the rail's content box (rect delta + scroll offset), so the
   * pane scrolls with the entries on narrow screens. No dependency list, like
   * the sidebar's copy of this: the placement is a pure function of the DOM,
   * and re-writing the same transform is a no-op for the browser.
   *
   * 🔴 Only `transform` and `opacity` are transitioned. The pane also carries
   * `width` and `height`, written straight onto its style — putting them in the
   * transition made WebKit drop frames while the pane underneath was
   * smooth-scrolling: measured in WebKit at 2x, 37–80ms frames on long jumps
   * (字体 / 同步) against 18–35ms with the transform-only transition. In the
   * column layout (lg) the entries are one width anyway; in the narrow row a
   * changed width snaps instead of sliding.
   */
  const railRef = useRef<HTMLUListElement>(null);
  const railPaneRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const rail = railRef.current;
    const pane = railPaneRef.current;
    if (!rail || !pane) return;
    const entry = rail.querySelector<HTMLElement>('button[aria-current="true"]');
    pane.style.opacity = entry ? "1" : "0";
    if (!entry) return;
    const box = entry.getBoundingClientRect();
    const base = rail.getBoundingClientRect();
    pane.style.width = `${box.width}px`;
    pane.style.height = `${box.height}px`;
    pane.style.transform = `translate(${box.left - base.left + rail.scrollLeft}px, ${
      box.top - base.top + rail.scrollTop
    }px)`;
  });

  return (
    <div ref={scrollRef} data-settings-scroll className="relative h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-6 pt-8 pb-16 lg:px-8">
        <header className="pb-8">
          <h1 className="text-text-1 text-2xl font-semibold tracking-tight">设置</h1>
          <p className="text-text-2 mt-1.5 text-sm leading-relaxed">
            外观、AI 助手、词典、字体与同步。所有配置均保存在本机。
          </p>
        </header>

        <div className="flex flex-col gap-8 lg:flex-row lg:gap-10">
          <nav aria-label="设置分类" className="lg:sticky lg:top-8 lg:w-36 lg:self-start">
            <ul
              ref={railRef}
              className="relative flex gap-1 overflow-x-auto pb-1 lg:flex-col lg:overflow-visible lg:pb-0"
            >
              {/* The pane itself, first in the list so the entries paint over
                  it — `relative` on each button is what puts the icon and the
                  label above it. `pointer-events-none` because the rail is a
                  row of targets and this sits across all of them. */}
              <span
                ref={railPaneRef}
                aria-hidden
                data-settings-rail-pane
                className="glass pointer-events-none absolute top-0 left-0 rounded-lg opacity-0 transition-[transform,opacity] duration-[420ms] ease-[var(--ease-spring)] will-change-transform motion-reduce:transition-none"
              />
              {VISIBLE_SECTIONS.map(({ id, label, icon: Icon }) => {
                const on = active === id;
                return (
                  <li key={id} className="shrink-0 lg:shrink">
                    <button
                      type="button"
                      aria-current={on ? "true" : undefined}
                      onClick={() => jumpTo(id)}
                      className={cn(
                        "press focus-visible:focus-ring relative flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] whitespace-nowrap",
                        on
                          ? "text-text-1 font-medium"
                          : "text-text-2 hover:text-text-1 hover:bg-surface-1",
                      )}
                    >
                      <Icon
                        size={15}
                        weight={on ? "fill" : "regular"}
                        className={cn("relative", on ? "text-accent" : "text-text-3")}
                      />
                      <span className="relative">{label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>

          <SettingsBody />
        </div>
      </div>
    </div>
  );
}

/**
 * The form column: every group, none of which depends on which rail entry is
 * lit.
 *
 * Memoised on purpose. The rail's `active` state lives in `SettingsPage` and
 * changes on every click and on every sight-line tick while scrolling — and a
 * re-render of the whole tree is thousands of nodes of glass controls, whose
 * style recalc showed up as a ~30ms frame right after each click (measured in
 * WKWebView: the first frame after a rail click is 33–35ms even when the
 * scroll is suppressed). Keeping the groups out of that render leaves the rail
 * and the scrolling pane to the browser alone.
 */
const SettingsBody = memo(function SettingsBody() {
  const theme = useSettings((s) => s.theme);
  const accent = useSettings((s) => s.accent);
  const transparency = useSettings((s) => s.transparency);
  const shelfDensity = useSettings((s) => s.shelfDensity);
  const setTheme = useSettings((s) => s.setTheme);
  const setAccent = useSettings((s) => s.setAccent);
  const setTransparency = useSettings((s) => s.setTransparency);
  const setShelfDensity = useSettings((s) => s.setShelfDensity);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-6">
      <AppearanceSection
        theme={theme}
        onThemeChange={setTheme}
        accent={accent}
        onAccentChange={setAccent}
        reducedTransparency={transparency === "reduced"}
        onTransparencyChange={(reduced) => setTransparency(reduced ? "reduced" : "full")}
        shelfDensity={shelfDensity}
        onShelfDensityChange={setShelfDensity}
      />
      <AiSection />
      <DictionarySection />
      <KeymapSection />
      <FontSection />
      <SyncSection />
      <KindleSection />
      <StorageSection />
      <BackupSection />
      <OperationsSection />
      <ResetSection />
      <AboutSection />
    </div>
  );
});

/** Quiet "this form has edits the store has not seen" flag. */
interface AppearanceSectionProps {
  theme: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  accent: AccentChoice;
  onAccentChange: (choice: AccentChoice) => void;
  reducedTransparency: boolean;
  onTransparencyChange: (reduced: boolean) => void;
  shelfDensity: ShelfDensity;
  onShelfDensityChange: (density: ShelfDensity) => void;
}

function AppearanceSection({
  theme,
  onThemeChange,
  accent,
  onAccentChange,
  reducedTransparency,
  onTransparencyChange,
  shelfDensity,
  onShelfDensityChange,
}: AppearanceSectionProps) {
  const reduce = useReducedMotion();
  const trackRef = useRef<HTMLDivElement>(null);
  const [cells, setCells] = useState<readonly { x: number; w: number }[]>([]);
  const fontOptions = useFontOptions();
  const defaultFont = useReaderSettings((s) => s.fontFamily);
  const byBook = useReaderSettings((s) => s.byBook);
  const applyFontToAllBooks = useReaderSettings((s) => s.applyFontToAllBooks);
  const [applyFontOpen, setApplyFontOpen] = useState(false);
  const overriddenBooks = Object.values(byBook).filter(
    (own) => own.fontFamily !== undefined && own.fontFamily !== defaultFont,
  ).length;
  const activeIndex = Math.max(
    0,
    THEMES.findIndex((option) => option.value === theme),
  );

  // The labels are shrink-to-fit (跟随系统 is wider than 浅色), so the thumb's
  // offsets are measured rather than derived from an index. Measured once and
  // on resize — switching theme does not change the geometry.
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const measure = () => {
      const outer = track.getBoundingClientRect();
      const next = [...track.querySelectorAll("label")].map((label) => {
        const rect = label.getBoundingClientRect();
        return { x: rect.left - outer.left - track.clientLeft, w: rect.width };
      });
      setCells((prev) =>
        prev.length === next.length &&
        prev.every((c, i) => c.x === next[i]!.x && c.w === next[i]!.w)
          ? prev
          : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <SettingsGroup id="appearance" icon={Palette} title="外观">
        <Row label="主题" hint="控制整个界面的明暗。">
          <div
            ref={trackRef}
            className="glass relative inline-flex rounded-lg p-0.5"
            role="radiogroup"
            aria-label="主题"
          >
            {/* A CSS transform transition runs on the compositor while switching
              theme recalculates the whole document on the main thread. A JS
              spring would stall there and read as a hitch. */}
            {cells.length > 0 && (
              <span
                aria-hidden="true"
                className="glass-thumb pointer-events-none absolute top-0.5 bottom-0.5 left-0 rounded-md"
                style={{
                  width: cells[activeIndex]!.w,
                  transform: `translateX(${cells[activeIndex]!.x}px)`,
                  transitionProperty: "transform",
                  transitionDuration: reduce ? "0ms" : "340ms",
                  transitionTimingFunction: reduce ? undefined : "var(--ease-spring)",
                  willChange: "transform",
                }}
              />
            )}
            {THEMES.map(({ value, label, icon: Icon }) => {
              const active = theme === value;
              return (
                // Native radios keep arrow-key navigation and screen reader
                // semantics; the input is hidden and the label carries the whole
                // visual treatment.
                <label
                  key={value}
                  className={cn(
                    "focus-within:focus-ring relative inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[13px] transition-colors",
                    active ? "text-text-1" : "text-text-2 hover:text-text-1",
                  )}
                >
                  <input
                    type="radio"
                    name="theme"
                    value={value}
                    checked={active}
                    onChange={() => onThemeChange(value)}
                    className="sr-only"
                  />
                  <Icon size={14} weight={active ? "fill" : "regular"} className="relative" />
                  <span className="relative">{label}</span>
                </label>
              );
            })}
          </div>
        </Row>

        <AccentRow accent={accent} onChange={onAccentChange} />

        <Row label="默认阅读字体" hint="对没有单独设置字体的书生效；PDF / 漫画等固定版式不受影响。">
          <div className="w-full">
            <div className="flex flex-wrap gap-1.5 sm:justify-end">
              {fontOptions.map((option) => {
                const active = option.key === defaultFont;
                return (
                  <button
                    key={option.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => useReaderSettings.getState().update({ fontFamily: option.key })}
                    className={cn(
                      "focus-visible:focus-ring rounded-full px-2.5 py-1 text-[12px] transition-colors",
                      active
                        ? "border-accent text-accent border"
                        : "border-hairline text-text-2 hover:text-text-1 border",
                    )}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
            {overriddenBooks > 0 && (
              <div className="mt-2 flex sm:justify-end">
                <button
                  type="button"
                  onClick={() => setApplyFontOpen(true)}
                  className="text-accent focus-visible:focus-ring rounded text-[11px] hover:underline"
                >
                  应用到所有书（{overriddenBooks} 本已单独设置字体） ›
                </button>
              </div>
            )}
          </div>
        </Row>

        <Row label="书架封面大小" hint="调整网格视图中封面的大小；每行本数会随窗口宽度自动变化。">
          <div className="glass relative inline-flex h-9 items-center rounded-lg p-0.5">
            {(
              [
                { value: "compact", label: "紧凑" },
                { value: "normal", label: "标准" },
                { value: "comfortable", label: "舒适" },
              ] as const
            ).map((option) => {
              const active = shelfDensity === option.value;
              return (
                <label
                  key={option.value}
                  className={cn(
                    "focus-within:focus-ring relative inline-flex h-8 cursor-pointer items-center rounded-md px-3 text-[13px] transition-colors",
                    active ? "text-text-1" : "text-text-2 hover:text-text-1",
                  )}
                >
                  <input
                    type="radio"
                    name="shelfDensity"
                    value={option.value}
                    checked={active}
                    onChange={() => onShelfDensityChange(option.value)}
                    className="sr-only"
                  />
                  {active && (
                    <motion.span
                      layoutId="shelf-density-thumb"
                      className="glass-thumb absolute inset-0 rounded-md"
                      transition={reduce ? { duration: 0 } : SPRING.layout}
                    />
                  )}
                  <span className="relative">{option.label}</span>
                </label>
              );
            })}
          </div>
        </Row>

        <Row
          label="减少透明度"
          hint="关闭毛玻璃模糊效果，改用接近不透明的背景，以便对透明度敏感的用户或在低端设备上获得更清晰的显示。"
        >
          <GlassSwitch
            checked={reducedTransparency}
            onCheckedChange={onTransparencyChange}
            ariaLabel="减少透明度"
          />
        </Row>
      </SettingsGroup>

      <GlassDialog
        open={applyFontOpen}
        onOpenChange={setApplyFontOpen}
        title="把默认字体应用到所有书？"
        description={`将清除 ${overriddenBooks} 本书单独设置的字体，统一使用「${
          fontOptions.find((option) => option.key === defaultFont)?.label ?? "当前默认"
        }」；字号、行距、页边距等其他单书设置不变。`}
        widthClass="w-[min(92vw,440px)]"
      >
        <div className="flex justify-end gap-2 pt-4">
          <GlassButton variant="subtle" onClick={() => setApplyFontOpen(false)}>
            取消
          </GlassButton>
          <GlassButton
            variant="primary"
            onClick={() => {
              applyFontToAllBooks(defaultFont);
              setApplyFontOpen(false);
              showToast("success", `已统一 ${overriddenBooks} 本书的字体`);
            }}
          >
            应用
          </GlassButton>
        </div>
      </GlassDialog>
    </>
  );
}

/** The line beside the update button, and whether it is bad news. */
function updateStatus(state: UpdateState): { text: string; bad: boolean } {
  switch (state.status) {
    case "idle":
      return { text: "", bad: false };
    case "checking":
      return { text: "正在检查…", bad: false };
    case "current":
      return { text: "已是最新版本。", bad: false };
    case "available":
      return { text: `发现新版本 ${state.version}。`, bad: false };
    case "downloading":
      return {
        text: state.percent === null ? "正在下载…" : `正在下载 ${state.percent}%…`,
        bad: false,
      };
    case "failed":
      return { text: state.message, bad: true };
  }
}

/**
 * The library as one file — the half of the app that sync does not cover.
 *
 * Sync carries progress, highlights and bookmarks and nothing else, so a new
 * machine still means importing every book again. A backup is the data
 * directory verbatim, which is also why a restore cannot happen in place: the
 * running process holds the database open, so it is unpacked beside the data
 * directory and swapped in on the next start. The displaced library is kept
 * next to it rather than deleted. Progress lives in the shell pill: this page
 * is a long scroll container, and a strip at its foot is a strip nobody sees.
 */
function BackupSection() {
  const { choose, error: dialogError } = useSavePath();
  const [status, setStatus] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const [busy, setBusy] = useState<"export" | "exportDatabase" | "restore" | null>(null);
  const [snapshotLimit, setSnapshotLimit] = useState<0 | 1 | 3>(1);
  const backup = useExportBackup();
  const databaseBackup = useExportDatabaseBackup();
  const restore = useStageBackup();

  useEffect(() => {
    if (!isDesktopRuntime) return;
    void ipc
      .backupSnapshotLimit()
      .then((value) => setSnapshotLimit(value as 0 | 1 | 3))
      .catch(() => {});
  }, []);

  const changeSnapshotLimit = async (limit: 0 | 1 | 3) => {
    setStatus(null);
    try {
      await ipc.backupSetSnapshotLimit(limit);
      setSnapshotLimit(limit);
      setStatus({
        tone: "ok",
        text: limit === 0 ? "删除前快照已关闭。" : `删除前快照保留最近 ${limit} 份。`,
      });
    } catch (error) {
      setStatus({ tone: "bad", text: String(error) });
    }
  };

  const onExport = async () => {
    setStatus(null);
    // The browser has no panel to ask and nowhere to write: its archive is its
    // own (the stores have no desktop shape) and goes straight to a download.
    let path: string | null = null;
    if (isDesktopRuntime) {
      path = await choose({
        defaultPath: `fangce-backup-${stamp()}.zip`,
        filters: [{ name: "书库备份", extensions: ["zip"] }],
      });
      if (!path) return;
    }
    setBusy("export");
    backup.mutate(path, {
      onSettled: () => setBusy(null),
    });
  };

  const onExportDatabase = async () => {
    setStatus(null);
    const path = await choose({
      defaultPath: `fangce-db-backup-${stamp()}.zip`,
      filters: [{ name: "数据库备份", extensions: ["zip"] }],
    });
    if (!path) return;
    setBusy("exportDatabase");
    databaseBackup.mutate(path, {
      onSettled: () => setBusy(null),
    });
  };

  const applyRestore = (target: string | File) => {
    setBusy("restore");
    restore.mutate(target, {
      onSuccess: () => {
        // The desktop can only swap directories before the database is opened,
        // which is during startup, so it restarts itself. The browser's stores
        // were written back directly — but everything the shelf is showing came
        // from queries, and a reload is the honest way to show the new library.
        if (isDesktopRuntime) void relaunch();
        else window.location.reload();
      },
      onError: () => setBusy(null),
    });
  };

  const onRestoreSnapshot = async () => {
    setStatus(null);
    try {
      const path = await ipc.backupLatestSnapshot();
      if (!path) {
        setStatus({ tone: "bad", text: "暂无删除前快照。" });
        return;
      }
      const go = window.confirm(
        "恢复最近快照将把数据库与封面还原至删除前的状态，此后的标注与封面改动将丢失；书籍文件不受影响。是否继续？",
      );
      if (go) applyRestore(path);
    } catch (error) {
      setStatus({ tone: "bad", text: String(error) });
    }
  };

  const onRestore = async () => {
    setStatus(null);
    let target: string | File | null = null;
    if (isDesktopRuntime) {
      const picked = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "书库备份", extensions: ["zip"] }],
      });
      target = typeof picked === "string" ? picked : null;
    } else {
      target = (await pickBrowserFiles(acceptOf(["zip"])))[0] ?? null;
      // The desktop keeps the displaced library as `<data dir>-previous`, so a
      // restore it regrets can be undone. Here the stores are emptied first and
      // the archive the reader is holding is the only way back — worth asking.
      const go =
        target !== null &&
        window.confirm(
          "恢复操作将用备份内容替换当前书库，现有的书籍、标注与书签将被清除。是否继续？",
        );
      if (!go) return;
    }
    if (target === null) return;
    applyRestore(target);
  };

  return (
    <SettingsGroup
      id="backup"
      icon={Archive}
      title="书库备份"
      description={
        isDesktopRuntime
          ? "将书库内的书籍文件、封面、词典、字体与阅读记录打包为一个 zip 文件；原地读的书只备份记录，原文件不在包内。WebDAV 同步仅涵盖进度、标注与书签，不包含上述内容。"
          : "将书籍、标注、书签与阅读记录打包为一个 zip 文件下载至本机。浏览器存储可能被系统清理，该文件为唯一的备份。"
      }
    >
      <Row
        label="备份"
        hint={
          isDesktopRuntime
            ? "整库打包，包含已导入的词典与字体。AI 与同步的凭据不写入备份，恢复后需重新填写。"
            : "整库打包：书籍原文件、封面、标注、书签与阅读记录。本机浏览器数据被清除时，可用其恢复。"
        }
      >
        <GlassButton
          variant="subtle"
          size="sm"
          onClick={() => void onExport()}
          disabled={busy !== null}
        >
          {busy === "export" ? "正在备份…" : "导出备份"}
        </GlassButton>
      </Row>
      {isDesktopRuntime && (
        <Row
          label="数据库与封面"
          hint="仅保存书目、标签、标注、阅读记录、操作日志与封面图（凭据除外），不打包书籍文件；恢复时仅替换数据库与封面，书架上的书籍不受影响。"
        >
          <GlassButton
            variant="subtle"
            size="sm"
            onClick={() => void onExportDatabase()}
            disabled={busy !== null}
          >
            {busy === "exportDatabase" ? "正在备份…" : "导出数据库与封面"}
          </GlassButton>
        </Row>
      )}
      {isDesktopRuntime && (
        <Row
          label="删前快照"
          hint="在执行不可逆删除前自动保存数据库与封面。关闭表示不生成快照；保留份数越多，占用空间越大。关闭后既有快照仍可恢复。"
        >
          <div className="flex items-center gap-1.5">
            {([0, 1, 3] as const).map((value) => (
              <GlassButton
                key={value}
                variant={snapshotLimit === value ? "primary" : "subtle"}
                size="sm"
                className="px-2.5"
                aria-pressed={snapshotLimit === value}
                disabled={busy !== null}
                onClick={() => void changeSnapshotLimit(value)}
              >
                {value === 0 ? "关" : `${value} 份`}
              </GlassButton>
            ))}
          </div>
        </Row>
      )}
      {isDesktopRuntime && (
        <Row
          label="恢复快照"
          hint="将数据库与封面还原至最近一次删除前的状态；书籍文件不受影响，此后的标注与封面改动将丢失。"
        >
          <GlassButton
            variant="subtle"
            size="sm"
            onClick={() => void onRestoreSnapshot()}
            disabled={busy !== null}
          >
            {busy === "restore" ? "正在恢复…" : "恢复最近快照"}
          </GlassButton>
        </Row>
      )}
      <Row
        label="恢复"
        hint={
          isDesktopRuntime
            ? "替换当前书库，重启后生效；数据库与封面备份仅替换这两项。被替换的数据保留在数据目录旁的 -previous 目录中。"
            : "替换当前书库（操作前将先行确认），恢复完成后页面重新载入。现有的书籍、标注与书签将被清除。"
        }
      >
        <GlassButton
          variant="subtle"
          size="sm"
          onClick={() => void onRestore()}
          disabled={busy !== null}
        >
          {busy === "restore" ? "正在恢复…" : "从备份恢复"}
        </GlassButton>
      </Row>
      <CatalogExportRow />
      <Actions>
        <Feedback status={status} />
        {dialogError && <Feedback status={{ tone: "bad", text: dialogError }} />}
      </Actions>
    </SettingsGroup>
  );
}

/** Date stamp for the default backup file name: `20260919`. */
function stamp(): string {
  const now = new Date();
  const month = `${now.getMonth() + 1}`.padStart(2, "0");
  const day = `${now.getDate()}`.padStart(2, "0");
  return `${now.getFullYear()}${month}${day}`;
}

/**
 * The one control on this page that throws away more than one setting at a
 * time, and the only one the reader cannot preview — so it sits behind a
 * confirmation, and the row says what is out of scope as plainly as what is
 * in. "Restore" promises a state, not a list, and a reader who has spent an
 * evening tuning typography needs to know whether their books survive it.
 */
/**
 * 操作记录: what changed, when, and by whom.
 *
 * The answer to a question this app could not answer until an agent could
 * write: 「昨天谁把这三十本的出版社改了」. Newest first, because that is how
 * someone looks for what happened while they were away.
 *
 * The MCP badge is the only source marker. A row without one was the reader's
 * own doing, which needs no label — a log that says 「你」 on every line of a
 * page you just turned is noise.
 */
/** One entry per question a reader comes to this page with. */
export interface OperationKind {
  key: string;
  label: string;
  matches: (action: string) => boolean;
}

/**
 * The filter chips, in the order they are offered.
 *
 * A record may answer to two kinds: `update_metadata_cover` is one save that
 * changed the fields *and* the picture, and 「我什么时候换过封面」 and 「谁改了
 * 出版社」 are both questions about the same line. Filtering is used instead of
 * grouping by kind because grouping by kind would fight the day headings — two
 * grouping dimensions nested is a fold inside a fold, and a reader would have
 * to open two things to see one row.
 */
/**
 * Whether a log line is about a cover, and so leads to the cover manager.
 * `fill_metadata` is shared by plain fills and cover fills, so the summary
 * has to break the tie — a publisher batch must not offer a cover jump.
 */
export function isCoverOperation(action: string, summary: string): boolean {
  if (
    action === "cover" ||
    action === "update_metadata_cover" ||
    action === "cover_retire" ||
    action === "cover_restore" ||
    action === "cover_purge" ||
    action === "cover_orphan_cleanup" ||
    action === "cover_dedupe"
  ) {
    return true;
  }
  return action === "fill_metadata" && summary.includes("封面");
}

export const KINDS: OperationKind[] = [
  { key: "all", label: "全部", matches: () => true },
  {
    key: "metadata",
    label: "修改信息",
    matches: (action) =>
      action === "update_metadata" ||
      action === "update_metadata_cover" ||
      action === "rename_titles",
  },
  { key: "favorite", label: "收藏", matches: (action) => action === "favorite" },
  { key: "fill", label: "补全", matches: (action) => action === "fill_metadata" },
  {
    key: "cover",
    label: "更换封面",
    // `cover` is the rows written before a save and a cover were one call.
    matches: (action) => action === "cover" || action === "update_metadata_cover",
  },
  {
    key: "delete",
    label: "删除",
    matches: (action) => action === "trash" || action === "purge" || action === "empty_trash",
  },
];

function OperationsSection() {
  // A list that scrolls and groups by day can hold more than a screenful:
  // fifty rows was one afternoon of fills, which made 「上周」 unreachable.
  const { data, isPending, isError } = useOperations(200);
  const undo = useUndoOperation();
  const navigate = useNavigate();
  const { state } = useLocation();
  /** A cover-management row can send the reader here to see its timeline
   *  entry. Consumed once: it opens the day and lights the row, but a later
   *  refetch or a filter change must not keep a stale row highlighted. */
  const focusCallId =
    state && typeof state === "object" && "focusOperation" in state
      ? String((state as { focusOperation: unknown }).focusOperation)
      : null;
  const calls = useMemo(() => groupByCall(data ?? []), [data]);
  const [picked, setPicked] = useState("all");
  const kind = KINDS.find((entry) => entry.key === picked) ?? KINDS[0]!;
  const visible = useMemo(() => calls.filter((call) => kind.matches(call.action)), [calls, kind]);
  const days = useMemo(() => groupByDay(visible), [visible]);
  /** The day holding the focused call is opened even when it is old. */
  const focusDay = focusCallId
    ? days.find((day) => day.calls.some((call) => call.callId === focusCallId))?.key
    : undefined;
  /** Per-day overrides; a day not named here follows `day.recent`. Keyed by the
   *  day, not by index, so the state survives a refetch that adds a new day. */
  const [closed, setClosed] = useState<Record<string, boolean>>({});

  return (
    <SettingsGroup
      id="operations"
      icon={ClockCounterClockwise}
      title="操作记录"
      description="记录近期修改过哪些书籍、修改时间及操作者。仅记录变更，不记录阅读行为。"
    >
      {!isDesktopRuntime ? (
        <p className="text-text-3 px-5 py-3 text-[13px]">操作记录仅在桌面版中保存。</p>
      ) : isPending ? (
        <p className="text-text-3 px-5 py-3 text-[13px]">正在读取…</p>
      ) : isError ? (
        <p className="text-text-3 px-5 py-3 text-[13px]">读取失败，请离开本页后重新进入重试。</p>
      ) : calls.length === 0 ? (
        <p className="text-text-3 px-5 py-3 text-[13px]">
          暂无记录。修改书籍信息、添加标签、收藏或删除书籍的操作均会记录于此。
        </p>
      ) : (
        <>
          {/* Filtering, not grouping. The day headings are already one
              dimension; a second fold inside them would mean opening two
              things to see one row. The count is on each chip so 「补全」 says
              how much it is hiding before it is clicked. */}
          <div className="border-hairline flex flex-wrap items-center gap-1.5 border-b px-5 py-2">
            {KINDS.map((entry) => {
              const count = calls.filter((call) => entry.matches(call.action)).length;
              const active = entry.key === picked;
              return (
                <button
                  key={entry.key}
                  type="button"
                  onClick={() => setPicked(entry.key)}
                  aria-pressed={active}
                  className={cn(
                    "focus-visible:focus-ring flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
                    active
                      ? "border-accent bg-accent text-on-accent"
                      : "border-hairline text-text-2 hover:bg-surface-2",
                  )}
                >
                  {entry.label}
                  <span className="tabular-nums opacity-70">{count}</span>
                </button>
              );
            })}
          </div>

          {visible.length === 0 ? (
            <p className="text-text-3 px-5 py-3 text-[13px]">该类别暂无记录。</p>
          ) : (
            // A log is read top-down and it grows without bound, so the list
            // owns its own scroll: the page keeps its settings around it, and a
            // week of batch fills no longer pushes everything else off screen.
            <div className="max-h-[58vh] overflow-y-auto">
              {days.map((day) => (
                <OperationsDay
                  key={day.key}
                  day={day}
                  expanded={closed[day.key] ?? (day.recent || day.key === focusDay)}
                  focusCallId={focusCallId}
                  onToggle={() =>
                    setClosed((current) => ({
                      ...current,
                      [day.key]: !(current[day.key] ?? (day.recent || day.key === focusDay)),
                    }))
                  }
                  undoPending={undo.isPending}
                  onUndo={(callId) => undo.mutate(callId)}
                  onOpenCovers={() => navigate("/covers")}
                />
              ))}
            </div>
          )}
        </>
      )}
    </SettingsGroup>
  );
}

interface OperationsDayProps {
  day: OperationDay;
  expanded: boolean;
  /** Call to light up when arriving from 封面管理, or null. */
  focusCallId: string | null;
  onToggle: () => void;
  undoPending: boolean;
  onUndo: (callId: string) => void;
  onOpenCovers: () => void;
}

/**
 * One day of the log, collapsible.
 *
 * 今天 and 昨天 start open — they are what a reader opens this page for — and
 * everything older starts closed, because the page answers 「最近发生了什么」,
 * not 「全部历史」. The count on the heading says how much is behind a folded
 * day, so folding one is never a way to lose something silently.
 *
 * The open/close is a short ease-out on `height`, the same curve the batch
 * sheet's rows use: this is a block becoming visible, not something travelling
 * through space. A spring here would overshoot past its own content.
 */
function OperationsDay({
  day,
  expanded,
  focusCallId,
  onToggle,
  undoPending,
  onUndo,
  onOpenCovers,
}: OperationsDayProps) {
  const reduce = useReducedMotion();
  const transition = reduce ? { duration: 0 } : { duration: 0.18, ease: EASE_OUT };

  return (
    <section>
      {/* Sticky, because once the list scrolls 「这是哪一天」 has to stay
          answerable. Opaque (`surface-3`): a translucent band would let the
          rows show through the heading. */}
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="bg-surface-3 hover:bg-surface-2 focus-visible:focus-ring sticky top-0 z-1 flex w-full items-center gap-2 px-5 py-1.5 text-left"
      >
        <CaretDown
          size={10}
          aria-hidden
          className={cn(
            "text-text-3 shrink-0 transition-transform duration-150",
            expanded && "rotate-180",
          )}
        />
        <span className="text-text-3 text-[11px] font-medium tracking-wide">{day.label}</span>
        <span className="text-text-3 text-[11px] tabular-nums">{day.calls.length}</span>
      </button>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            key="body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={transition}
            className="overflow-hidden"
          >
            <ul className="divide-hairline divide-y">
              {day.calls.map((call) => (
                <li
                  key={call.callId}
                  className={cn(
                    "flex items-center gap-3 px-5 py-2 text-[13px]",
                    focusCallId === call.callId && "bg-accent-soft",
                  )}
                >
                  <time className="text-text-3 w-11 shrink-0 tabular-nums">
                    {TIME.format(new Date(call.at * 1000))}
                  </time>
                  {isCoverOperation(call.action, call.summary) ? (
                    <button
                      type="button"
                      onClick={onOpenCovers}
                      title="在封面管理中查看"
                      className="focus-visible:focus-ring text-text-1 hover:text-accent group -mx-1 flex min-w-0 flex-1 items-center gap-0.5 truncate rounded px-1 text-left"
                    >
                      <span className="min-w-0 flex-1 truncate">{call.summary}</span>
                      <CaretRight
                        size={11}
                        aria-hidden
                        className="text-text-3 group-hover:text-accent shrink-0 transition-colors"
                      />
                    </button>
                  ) : (
                    <span className="text-text-1 min-w-0 flex-1 truncate">{call.summary}</span>
                  )}
                  <span
                    className="text-text-2 max-w-36 shrink-0 truncate"
                    title={call.title ?? undefined}
                  >
                    {call.count > 1 ? `共 ${call.count} 本` : (call.title ?? "—")}
                  </span>
                  {call.source === "mcp" && (
                    <span className="border-hairline text-text-3 shrink-0 rounded-full border px-1.5 text-[11px]">
                      MCP
                    </span>
                  )}
                  {/* The reader pressed the button, but the labels came from a
                      model — that is a different provenance, and the log is the
                      only place it shows. */}
                  {call.source === "ai" && (
                    <span className="border-hairline text-text-3 shrink-0 rounded-full border px-1.5 text-[11px]">
                      AI
                    </span>
                  )}
                  {/* Only for a change that stored what it replaced. A deleted
                      book is not "undone" here — 回收站 is the way back from
                      that, and two undos for one action would be one too
                      many. */}
                  {call.undoable && (
                    <GlassButton
                      size="sm"
                      variant="subtle"
                      disabled={undoPending}
                      onClick={() => onUndo(call.callId)}
                    >
                      撤销
                    </GlassButton>
                  )}
                </li>
              ))}
            </ul>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

/** One log entry per call, not per book.
 *
 * A batch of thirty books is thirty rows that share a `call_id`; listing them
 * separately would bury the last week under one afternoon's tidy-up, and would
 * offer thirty undo buttons for the one action the reader took.
 *
 * The rows arrive newest-first with each call's rows adjacent (they share `at`
 * and are written in one pass), so a single walk is enough — no grouping map,
 * no re-sorting.
 */
export interface OperationCall {
  callId: string;
  at: number;
  /** What the call did: `update_metadata`, `favorite`, `fill_metadata`, `trash`, … The
   *  filter chips read this, so a new action is one line here and one there. */
  action: string;
  summary: string;
  source: string;
  title: string | null;
  count: number;
  undoable: boolean;
}

export function groupByCall(rows: Operation[]): OperationCall[] {
  const out: OperationCall[] = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (last && last.callId === row.callId) {
      last.count += 1;
      // One un-undoable book makes the whole call un-undoable: a half-restored
      // batch is worse than an honest "this one cannot be put back".
      last.undoable = last.undoable && row.undoable;
      continue;
    }
    out.push({
      callId: row.callId,
      at: row.at,
      action: row.action,
      summary: row.summary,
      source: row.source ?? null,
      title: row.bookTitle ?? null,
      count: 1,
      undoable: row.undoable,
    });
  }
  return out;
}

/** One day of calls, in the order the list arrived (newest first). */
export interface OperationDay {
  /** `2026-10-31` — the grouping key, not something the reader sees. */
  key: string;
  /** 「今天」「昨天」「10 月 31 日」. */
  label: string;
  /** 今天 or 昨天: the two days a reader opens this page to look at, and the
   *  two that start expanded. */
  recent: boolean;
  calls: OperationCall[];
}

/**
 * Splits the calls into days.
 *
 * The list is already newest-first, so a single walk is enough — no map, no
 * re-sort. Grouping is what makes a week of fills readable: thirty rows under
 * one heading say 「那天下午你整理过书架」, the same thirty rows with a date on
 * each say nothing new thirty times.
 */
export function groupByDay(calls: OperationCall[]): OperationDay[] {
  const out: OperationDay[] = [];
  for (const call of calls) {
    const key = dayKeyOf(new Date(call.at * 1000));
    const last = out.at(-1);
    if (last?.key === key) {
      last.calls.push(call);
      continue;
    }
    const { label, recent } = dayLabel(call.at);
    out.push({ key, label, recent, calls: [call] });
  }
  return out;
}

function dayKeyOf(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** 「今天」 and 「昨天」 are how a reader thinks about the last two days; past
 *  that the date is the only honest label. The year appears only when it is not
 *  this one — a log that says 2026 on every heading spends the widest part of
 *  the line on the part that never changes. */
function dayLabel(at: number): { label: string; recent: boolean } {
  const date = new Date(at * 1000);
  const now = new Date();
  if (dayKeyOf(date) === dayKeyOf(now)) return { label: "今天", recent: true };
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayKeyOf(date) === dayKeyOf(yesterday)) return { label: "昨天", recent: true };
  const label = date.getFullYear() === now.getFullYear() ? DAY.format(date) : DAY_FULL.format(date);
  return { label, recent: false };
}

/** Only the clock: the day is the group heading now. */
const TIME = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" });

const DAY = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });
const DAY_FULL = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "long",
  day: "numeric",
});

function ResetSection() {
  const [asking, setAsking] = useState(false);

  const restore = () => {
    resetAllSettings();
    showToast("success", "已还原所有设置");
    setAsking(false);
  };

  return (
    <SettingsGroup
      id="reset"
      icon={ArrowsClockwise}
      title="还原所有设置"
      description="将外观、书架与阅读排版恢复为默认值。"
    >
      <Row
        label="还原所有设置"
        hint="主题、侧边栏、书架布局、字号与行距、页边距、纸张、书页配色等将恢复为默认值。书籍、批注、笔记、词典、AI 与同步配置不受影响；自行导入的字体文件将保留，从字体目录安装的字体需重新下载。"
      >
        <GlassButton
          size="sm"
          leading={<ArrowsClockwise size={13} weight="bold" />}
          onClick={() => setAsking(true)}
        >
          还原
        </GlassButton>
      </Row>

      <GlassDialog
        open={asking}
        onOpenChange={setAsking}
        title="还原所有设置？"
        description="所有设置将恢复为默认值，此操作无法撤销。"
        widthClass="w-[min(92vw,440px)]"
      >
        <div className="flex justify-end gap-2">
          <GlassButton size="sm" variant="subtle" onClick={() => setAsking(false)}>
            取消
          </GlassButton>
          <GlassButton size="sm" variant="primary" onClick={restore}>
            还原
          </GlassButton>
        </div>
      </GlassDialog>
    </SettingsGroup>
  );
}

/** Where the repository link points; the opener capability whitelists this URL.
 *  It used to live in the sidebar footer — a link is not a chrome action, and
 *  it was the one item down there nobody would ever press twice. */
const REPO_URL = "https://github.com/xlongDev/fangce";

function AboutSection() {
  const { data, isLoading } = useSystemInfo();
  const { state, checkForUpdate, installAndRestart } = useUpdater();
  const status = updateStatus(state);
  const installing = state.status === "available" || state.status === "downloading";
  const dataDir = data?.dataDir ?? (isLoading ? "读取中" : "未知");

  const copyDataDir = async () => {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(data.dataDir);
      showToast("success", "已复制数据目录路径");
    } catch {
      showToast("error", "复制失败，请手动选中路径");
    }
  };

  const facts: [string, string][] = [
    ["版本", data?.appVersion ?? (isLoading ? "读取中" : "未知")],
    ["平台", data ? `${data.os} ${data.arch}` : "读取中"],
    ["渲染引擎", data?.webview ?? "未知"],
  ];

  return (
    <SettingsGroup id="about" icon={Info} title="关于">
      {/* The app icon itself, then the person behind it, then the machine
          facts. Reusing the bundle PNG keeps About identical to the Dock and
          window icon rather than maintaining a second drawing of the mark. */}
      <div className="flex items-center gap-4 px-5 py-4">
        <img src={appIcon} alt="方册品牌标" width={56} height={56} className="h-14 w-14 shrink-0" />
        <div className="min-w-0">
          <p className="text-text-1 text-[15px] font-semibold">
            方册 <span className="text-text-3 ml-1 text-[12px] font-normal">Colophon</span>
          </p>
          <p className="text-text-3 mt-1 text-[12px] leading-relaxed">本地优先的电子书阅读器</p>
        </div>
      </div>

      <Row label="作者">
        <span className="text-text-2 text-[12.5px]">xlongDev</span>
      </Row>

      {facts.map(([label, value]) => (
        <Row key={label} label={label}>
          <span
            className="text-text-2 w-full truncate text-right font-mono text-[12.5px]"
            title={value}
          >
            {value}
          </span>
        </Row>
      ))}

      {/* The data path is longer than the 22rem right column of `Row`, so it
          gets its own full-width line instead of an ellipsis nobody can read. */}
      <div className="px-5 py-3.5">
        <div className="flex items-center justify-between gap-3">
          <p className="text-text-1 text-[13.5px] font-medium">数据目录</p>
          {isDesktopRuntime && data && (
            <div className="flex items-center gap-1.5">
              <GlassIconButton
                size="sm"
                label="复制数据目录路径"
                onClick={() => void copyDataDir()}
              >
                <Copy size={13} />
              </GlassIconButton>
              <GlassButton
                size="sm"
                leading={<FolderOpen size={13} />}
                onClick={() =>
                  void ipc
                    .systemOpenDataDir()
                    .catch((err: unknown) =>
                      showToast("error", err instanceof Error ? err.message : String(err)),
                    )
                }
              >
                打开目录
              </GlassButton>
            </div>
          )}
        </div>
        <p className="text-text-2 mt-2 font-mono text-[12px] leading-relaxed break-all">
          {dataDir}
        </p>
      </div>

      <Row label="GitHub" hint="源码、更新日志与问题反馈">
        <button
          type="button"
          onClick={() => void openUrl(REPO_URL).catch(() => {})}
          className="text-accent focus-visible:focus-ring inline-flex items-center gap-1 text-[12.5px] transition-opacity hover:opacity-80"
        >
          https://github.com/xlongDev/fangce <ArrowSquareOut size={12} />
        </button>
      </Row>

      <Actions>
        {installing ? (
          <GlassButton
            size="sm"
            variant="primary"
            leading={<ArrowsClockwise size={13} weight="bold" />}
            disabled={state.status === "downloading"}
            onClick={() => void installAndRestart()}
          >
            下载并安装
          </GlassButton>
        ) : (
          <GlassButton
            size="sm"
            leading={<ArrowsClockwise size={13} weight="bold" />}
            disabled={state.status === "checking"}
            onClick={() => void checkForUpdate()}
          >
            检查更新
          </GlassButton>
        )}
        {status.text && (
          <output
            className={cn(
              "text-[12.5px] leading-relaxed",
              status.bad ? "text-danger" : "text-text-3",
            )}
          >
            {status.text}
          </output>
        )}
      </Actions>

      <div className="px-5 py-3.5">
        <p className="text-text-3 text-[12px] leading-relaxed">
          更新包在安装前通过本地生成的密钥校验来源。应用未进行平台签名，若首次打开时被系统拦截，手动放行一次即可。
        </p>
      </div>
    </SettingsGroup>
  );
}

/** What a font file can be, named once for both pickers — the native dialog and
 *  the browser's own. The reader sees the same list in the group's description.
 */
const FONT_EXTENSIONS = ["ttf", "otf", "ttc", "woff", "woff2"] as const;

/** What each bundle format is called in the list. */
const FORMAT_LABELS: Record<string, string> = {
  stardict: "StarDict",
  mdict: "MDict",
};

/**
 * Local dictionaries.
 *
 * The offline layer under the platform dictionary: the reader imports a
 * dictionary they already have, and 词典 answers out of it with no key and no
 * network. On Windows and Linux, where there is no system dictionary, this is
 * the only offline path there is.
 *
 * Two formats, because that is where the files are: StarDict is the open one
 * with a published spec, MDict is the one Chinese dictionary releases mostly
 * ship as.
 */
function DictionarySection() {
  const dictionaries = useDictionaries();
  const upload = useImportDictionary();
  const remove = useDeleteDictionary();
  const [status, setStatus] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);

  const pick = async () => {
    setStatus(null);
    try {
      // The desktop's dialog answers with a path; the browser can only answer
      // with the file itself — and only with an `.mdx`, since a StarDict
      // bundle's other two files have no way to come along.
      let chosen: string | File | null = null;
      if (isDesktopRuntime) {
        const picked = await open({
          multiple: false,
          directory: false,
          filters: [{ name: "词典", extensions: ["ifo", "mdx"] }],
        });
        chosen = typeof picked === "string" ? picked : null;
      } else {
        chosen = (await pickBrowserFiles(acceptOf(["mdx"])))[0] ?? null;
      }
      if (chosen === null) return;
      upload.mutate(chosen, {
        onSuccess: (added) => setStatus({ tone: "ok", text: `已导入《${added.name}》。` }),
        onError: (error) => setStatus({ tone: "bad", text: String(error) }),
      });
    } catch (error) {
      // A rejected dialog is a real failure worth naming — the ACL rules deny
      // `dialog:allow-open` per command, and swallowing it reads as a dead button.
      setStatus({ tone: "bad", text: `无法打开文件选择器：${String(error)}` });
    }
  };

  const list = dictionaries.data ?? [];

  return (
    <SettingsGroup
      id="dictionary"
      icon={BookOpenText}
      title="本地词典"
      description={
        isDesktopRuntime
          ? "导入 StarDict（.ifo、.idx、.dict 置于同一目录）或 MDict（.mdx）。划词查词优先使用系统词典，其次使用此处导入的词典，均未收录时才交由 AI 处理；全部离线，无需 Key。"
          : "浏览器端仅能导入 MDict（.mdx）——该文件为单一文件；StarDict 的三个文件无法在浏览器中一并选取。划词查词优先查询此处导入的词典，均未收录时才交由 AI 处理；全部离线，无需 Key。"
      }
    >
      {list.length === 0 ? (
        <Row label="已导入" hint="尚未导入词典。" />
      ) : (
        list.map((dictionary) => (
          <Row
            key={dictionary.id}
            label={dictionary.name}
            hint={FORMAT_LABELS[dictionary.kind ?? "stardict"]}
          >
            <span className="text-text-3 text-[12.5px]">
              {dictionary.wordcount.toLocaleString()} 条
            </span>
            <button
              type="button"
              aria-label={`删除 ${dictionary.name}`}
              title={`删除 ${dictionary.name}`}
              onClick={() => remove.mutate(dictionary.id)}
              disabled={remove.isPending}
              className="glass text-text-3 hover:text-danger focus-visible:focus-ring press ml-3 shrink-0 rounded-md p-1 disabled:opacity-50"
            >
              <Trash size={14} />
            </button>
          </Row>
        ))
      )}

      <Actions>
        <GlassButton size="sm" onClick={() => void pick()} disabled={upload.isPending}>
          {upload.isPending ? "正在导入…" : "导入词典…"}
        </GlassButton>
        <Feedback status={status} />
      </Actions>

      <LookupSourceRows />
    </SettingsGroup>
  );
}

/**
 * The 词典 popup's own controls, under the imported list: which sources answer
 * at once (the readest source list), at what type size, and whether the term
 * is spoken when the panel opens. The web sources are desktop-only — the
 * browser has no backend to make the request from.
 */
function LookupSourceRows() {
  const sources = useSettings((state) => state.lookupSources);
  const setLookupSources = useSettings((state) => state.setLookupSources);
  const fontSize = useSettings((state) => state.dictFontSize);
  const setFontSize = useSettings((state) => state.setDictFontSize);
  const autoSpeak = useSettings((state) => state.dictAutoSpeak);
  const setAutoSpeak = useSettings((state) => state.setDictAutoSpeak);

  return (
    <>
      <Row label="启用来源" hint="划词查词将同时查询所有已启用的来源，各自返回一组结果。" />
      <Row label="本地词典" hint="系统词典与已导入的词典，均为离线来源。">
        <GlassSwitch
          checked={sources.local}
          onCheckedChange={(local) => setLookupSources({ local })}
          ariaLabel="启用本地词典"
        />
      </Row>
      {isDesktopRuntime && (
        <>
          <Row label="维基词典" hint="网络来源，无需 Key。">
            <GlassSwitch
              checked={sources.wiktionary}
              onCheckedChange={(wiktionary) => setLookupSources({ wiktionary })}
              ariaLabel="启用维基词典"
            />
          </Row>
          <Row label="维基百科" hint="网络来源，提供词条的百科摘要。">
            <GlassSwitch
              checked={sources.wikipedia}
              onCheckedChange={(wikipedia) => setLookupSources({ wikipedia })}
              ariaLabel="启用维基百科"
            />
          </Row>
          <Row label="Urban Dictionary" hint="网络来源，提供英语俚语释义。">
            <GlassSwitch
              checked={sources.urban}
              onCheckedChange={(urban) => setLookupSources({ urban })}
              ariaLabel="启用 Urban Dictionary"
            />
          </Row>
        </>
      )}
      <Row label="AI 兜底" hint="当所有来源均未收录时，使用 AI 解释该词。">
        <GlassSwitch
          checked={sources.ai}
          onCheckedChange={(ai) => setLookupSources({ ai })}
          ariaLabel="启用 AI 兜底"
        />
      </Row>
      <Row label="词典字号" hint={`${fontSize} px，仅影响查词弹窗，与阅读界面相互独立。`}>
        <input
          type="range"
          aria-label="词典字号"
          className="range w-36"
          min={12}
          max={20}
          step={1}
          value={fontSize}
          style={{
            ["--range-fill" as string]: `${((fontSize - 12) / 8) * 100}%`,
          }}
          onChange={(event) => setFontSize(Number(event.currentTarget.value))}
        />
      </Row>
      <Row label="自动播放发音" hint="打开查词弹窗时朗读一次所选词条。">
        <GlassSwitch checked={autoSpeak} onCheckedChange={setAutoSpeak} ariaLabel="自动播放发音" />
      </Row>
    </>
  );
}

/**
 * Fonts for the reading surface.
 *
 * Two ways in. The reader can import a file they already have — nothing ships
 * with the app, because CJK faces are tens of megabytes and their licences
 * belong to their authors. Or they can install one of the catalogue fonts with
 * a click: the catalogue serves only the `@font-face` sheet, and the glyph
 * subsets stream per `unicode-range` while reading, so installing 霞鹜文楷
 * costs 0.2 MB rather than the face's twenty.
 *
 * The catalogue rows are offered, not installed: 下载 fetches the sheet and 删除
 * takes it back out, and both are honest about the one thing the reader gives up
 * — installing needs the network.
 *
 * A catalogue font is a *preference*, not a file: 下载 adopts the rules and
 * flags the entry in `downloadedFonts`, and nothing on disk changes. That is why
 * its row asks "is this entry in the settings" while the 已导入 list below asks
 * "is this font on disk" — two different questions, so two row shapes.
 */
function FontSection() {
  const fonts = useFonts();
  const upload = useImportFont();
  const remove = useDeleteFont();
  const catalogDownload = useDownloadCatalogFont();
  const catalogRemove = useRemoveCatalogFont();
  const downloaded = useSettings((state) => state.downloadedFonts);
  const [status, setStatus] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);

  const pick = async () => {
    setStatus(null);
    try {
      // The desktop's dialog answers with a path; the browser can only answer
      // with the file itself. Both are what `useImportFont` knows how to take.
      let chosen: string | File | null = null;
      if (isDesktopRuntime) {
        const picked = await open({
          multiple: false,
          directory: false,
          filters: [{ name: "字体", extensions: [...FONT_EXTENSIONS] }],
        });
        chosen = typeof picked === "string" ? picked : null;
      } else {
        chosen = (await pickBrowserFiles(acceptOf(FONT_EXTENSIONS)))[0] ?? null;
      }
      if (chosen === null) return;
      upload.mutate(chosen, {
        onSuccess: (added) => setStatus({ tone: "ok", text: `已导入「${added.name}」。` }),
        onError: (error) => setStatus({ tone: "bad", text: String(error) }),
      });
    } catch (error) {
      // Same reasoning as the dictionary row: an ACL denial is a real failure,
      // and swallowing it reads as a button that does nothing.
      setStatus({ tone: "bad", text: `无法打开文件选择器：${String(error)}` });
    }
  };

  const installCatalog = (font: CatalogFont) => {
    setStatus(null);
    catalogDownload.mutate(font, {
      onSuccess: () =>
        setStatus({ tone: "ok", text: `「${font.name}」已安装，可在阅读器的「字体」中选用。` }),
      onError: (error) =>
        setStatus({ tone: "bad", text: `「${font.name}」安装失败：${String(error)}` }),
    });
  };

  const removeCatalog = (font: CatalogFont) => {
    setStatus(null);
    catalogRemove.mutate(font, {
      onSuccess: () => setStatus({ tone: "ok", text: `「${font.name}」已移除。` }),
      onError: (error) => setStatus({ tone: "bad", text: String(error) }),
    });
  };

  const all = fonts.data ?? [];

  return (
    <SettingsGroup
      id="fonts"
      icon={TextAa}
      title="字体"
      description="导入 .ttf / .otf / .ttc / .woff / .woff2 文件，或从下方目录一键安装。目录条目仅下载样式表（0.1–0.2 MB）并保存在本机，安装完成后离线亦可使用；正文字形在阅读时按 unicode-range 按需加载，已阅读部分离线完整，未读过的字在离线时回退至字体栈中的下一款。所有字体均仅保存在本机，不随应用分发。"
    >
      {CATALOG_FONTS.map((font) => {
        const installed = downloaded.includes(font.id);
        const busy = catalogDownload.isPending && catalogDownload.variables?.id === font.id;
        return (
          <Row
            key={font.id}
            label={font.name}
            // The sheet's cost, and the licence it comes under. The URL is in
            // the catalogue (`src/lib/fontCatalog.ts`) rather than on a link
            // here: a desktop webview has no default handler for external
            // links, and a button that half-works is worse than the text.
            hint={`${formatFileSize(catalogSheetBytes(font))}样式表 · ${font.license}`}
          >
            {installed ? (
              <button
                type="button"
                aria-label={`删除 ${font.name}`}
                title={`删除 ${font.name}`}
                onClick={() => removeCatalog(font)}
                disabled={catalogRemove.isPending}
                className="glass text-text-3 hover:text-danger focus-visible:focus-ring press shrink-0 rounded-md p-1 disabled:opacity-50"
              >
                <Trash size={14} />
              </button>
            ) : (
              <GlassButton
                size="sm"
                onClick={() => installCatalog(font)}
                disabled={busy}
                // One 下载 per catalogue entry: the visible text names the
                // action, the label names the font it acts on.
                aria-label={`下载 ${font.name}`}
              >
                {busy ? "下载中…" : "下载"}
              </GlassButton>
            )}
          </Row>
        );
      })}

      {all.length === 0 ? (
        <Row label="已导入" hint="尚未导入字体。" />
      ) : (
        all.map((font) => (
          <Row key={font.id} label={font.name}>
            <button
              type="button"
              aria-label={`删除 ${font.name}`}
              title={`删除 ${font.name}`}
              onClick={() => remove.mutate(font.id)}
              disabled={remove.isPending}
              className="glass text-text-3 hover:text-danger focus-visible:focus-ring press shrink-0 rounded-md p-1 disabled:opacity-50"
            >
              <Trash size={14} />
            </button>
          </Row>
        ))
      )}

      <Actions>
        <GlassButton size="sm" onClick={() => void pick()} disabled={upload.isPending}>
          {upload.isPending ? "正在导入…" : "导入字体…"}
        </GlassButton>
        <Feedback status={status} />
      </Actions>
    </SettingsGroup>
  );
}

/** The form only mounts once the stored config is known, and remounts when the
 * stored value changes — typing stays local state, saving refills the form.
 */
function SyncSection() {
  const config = useSyncConfig();
  if (!config.data) return null;
  return <SyncForm key={config.dataUpdatedAt} initial={config.data} />;
}

const DECISION_LABELS: Record<SyncChange["decision"], string> = {
  uploaded: "本地进度已上传",
  downloaded: "已应用云端进度",
  remoteOnly: "云端存在此书，本地未导入",
  unchanged: "进度一致",
};

function SyncForm({ initial }: { initial: SyncConfig }) {
  const [draft, setDraft] = useState(initial);
  const [status, setStatus] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const [report, setReport] = useState<SyncReport | null>(null);
  const save = useSaveSyncConfig();
  const test = useTestSyncConfig();
  const sync = useSyncNow();
  const dirty = (Object.keys(initial) as (keyof SyncConfig)[]).some(
    (key) => draft[key] !== initial[key],
  );

  const set = (field: keyof SyncConfig) => (value: string) =>
    setDraft((prev) => ({ ...prev, [field]: value }));

  const onTest = () => {
    setStatus(null);
    test.mutate(draft, {
      onSuccess: () => setStatus({ tone: "ok", text: "连接成功。" }),
      onError: (error) => setStatus({ tone: "bad", text: String(error) }),
    });
  };

  const onSave = () => {
    setStatus(null);
    save.mutate(draft, {
      onSuccess: () => setStatus({ tone: "ok", text: "已保存。" }),
      onError: (error) => setStatus({ tone: "bad", text: String(error) }),
    });
  };

  const onSync = () => {
    setStatus(null);
    setReport(null);
    sync.mutate(draft, {
      onSuccess: (result) => {
        setReport(result);
        setStatus({ tone: "ok", text: "同步完成。" });
      },
      onError: (error) => setStatus({ tone: "bad", text: String(error) }),
    });
  };

  const changes = report
    ? report.books.length > 0 || moved(report.annotations) || moved(report.bookmarks)
    : false;

  return (
    <SettingsGroup
      id="sync"
      icon={CloudArrowUp}
      title="WebDAV 同步"
      description="阅读进度、标注与书签以 state.json 形式存储在服务器目录下。"
      badge={<Unsaved dirty={dirty} />}
    >
      <Row
        label="服务器目录"
        hint="坚果云等 WebDAV 服务的目录地址；阅读进度、标注与书签以 state.json 形式存储在该目录下。"
      >
        <GlassInput
          value={draft.url}
          onChange={(event) => set("url")(event.target.value)}
          placeholder="https://dav.jianguoyun.com/dav/方册"
          aria-label="服务器目录"
          spellCheck={false}
        />
      </Row>
      <Row label="账号" hint="服务器允许匿名访问时留空。">
        <GlassInput
          value={draft.username}
          onChange={(event) => set("username")(event.target.value)}
          aria-label="账号"
          autoComplete="off"
          spellCheck={false}
        />
      </Row>
      <Row
        label="密码"
        hint="坚果云需使用「应用密码」，而非登录密码。密码与账号均以系统钥匙串加密保存。"
      >
        <GlassInput
          type="password"
          value={draft.password}
          onChange={(event) => set("password")(event.target.value)}
          aria-label="密码"
          autoComplete="off"
        />
      </Row>

      <Actions>
        <GlassButton variant="subtle" size="sm" onClick={onTest} disabled={test.isPending}>
          {test.isPending ? "正在连接…" : "测试连接"}
        </GlassButton>
        <GlassButton size="sm" onClick={onSave} disabled={save.isPending}>
          {save.isPending ? "正在保存…" : "保存"}
        </GlassButton>
        <GlassButton size="sm" onClick={onSync} disabled={sync.isPending || save.isPending}>
          {sync.isPending ? "正在同步…" : "立即同步"}
        </GlassButton>
        <Feedback status={status} />
      </Actions>

      <SecretsNotice />

      {report && changes && (
        <div className="px-5 py-3.5">
          <ul className="grid gap-1.5">
            {report.books.map((change) => (
              <li
                key={`${change.title}-${change.decision}`}
                className="text-[12.5px] leading-relaxed"
              >
                <span className="text-text-1">{change.title}</span>
                <span className="text-text-3">
                  {" "}
                  · {DECISION_LABELS[change.decision]} · {Math.round((change.progress ?? 0) * 100)}%
                </span>
              </li>
            ))}
            <SyncTallyRow label="标注" tally={report.annotations} />
            <SyncTallyRow label="书签" tally={report.bookmarks} />
          </ul>
        </div>
      )}
    </SettingsGroup>
  );
}

/** Whether a merge moved anything at all for one kind of item. */
function moved(tally: SyncTally): boolean {
  return tally.uploaded + tally.downloaded + tally.deleted > 0;
}

/** One kind's merge counts; renders nothing when that kind did not move. */
function SyncTallyRow({ label, tally }: { label: string; tally: SyncTally }) {
  if (!moved(tally)) return null;
  const parts = [
    tally.uploaded > 0 ? `上传 ${tally.uploaded}` : null,
    tally.downloaded > 0 ? `下载 ${tally.downloaded}` : null,
    tally.deleted > 0 ? `删除 ${tally.deleted}` : null,
  ].filter(Boolean);
  return (
    <li className="text-[12.5px] leading-relaxed">
      <span className="text-text-1">{label}</span>
      <span className="text-text-3"> · {parts.join(" / ")}</span>
    </li>
  );
}
