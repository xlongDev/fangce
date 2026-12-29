import {
  Suspense,
  lazy,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { useLocation, useOutlet } from "react-router-dom";
import { AnimatePresence, motion, useReducedMotion, type Variants } from "motion/react";

import { SidebarGlyph, TitleBar } from "@/components/layout/TitleBar";
import { isDesktopRuntime } from "@/lib/ipc";
import { cn } from "@/lib/cn";
import { SHELF_VIEWS } from "@/lib/routes";
import { NavList } from "@/components/layout/NavList";
import { UpdateBanner } from "@/components/layout/UpdateBanner";
import { Toaster } from "@/components/common/Toaster";
import { CommandPalette } from "@/components/command/CommandPalette";
import { GlassSidebar } from "@/components/glass/sidebar";
import { GlassPanel } from "@/components/glass/panel";
import { Wordmark } from "@/components/brand/Wordmark";
import { ErrorBoundary } from "@/components/common/ErrorBoundary";
import { BookCoverFlight } from "@/components/motion/BookCoverFlight";
import { LibraryPage } from "@/features/library/LibraryPage";
import type { LibraryFilter } from "@/features/library/shelfQuery";
import { fontFaceCss, readerGlassVars } from "@/features/reader/theme";
import { TtsHost } from "@/features/reader/TtsHost";
import { TtsPlayer } from "@/features/reader/TtsPlayer";
import { useCommandPalette } from "@/stores/command-palette";
import { useSettings } from "@/stores/settings";
import { useChrome } from "@/stores/chrome";
import { useActiveReadingSurface } from "@/hooks/useReadingSurface";
import { useDeepLink } from "@/hooks/useDeepLink";
import { useFonts } from "@/hooks/useFonts";
import { useHotkeys } from "@/hooks/useHotkeys";
import { BackupRunPill } from "@/features/settings/BackupRunPill";
import { GuideBatchPill } from "@/features/library/GuideBatchPill";
import { FillRunPill } from "@/features/library/FillRunPill";
import { TagRunPill } from "@/features/library/TagRunPill";
import { CleanupRunPill } from "@/features/library/CleanupRunPill";
import { KindleSendPill } from "@/features/library/KindleSendPill";
import { LibraryMigrationPill } from "@/features/library/LibraryMigrationPill";
import { LibraryMigrationDialog } from "@/features/library/LibraryMigrationDialog";
import { LibraryCleanupDialog, LibraryCleanupPill } from "@/features/library/LibraryCleanupDialog";
// The export pill only exists once someone starts an export. Loading it lazily
// keeps its glass/fold code out of the reader's first paint.
const AudiobookRunPill = lazy(() =>
  import("@/features/library/AudiobookRunPill").then((module) => ({
    default: module.AudiobookRunPill,
  })),
);
// 三条后台任务的「返回界面 / 查看详情」详情层挂在 shell：进度跨页面继续，
// 读者在任何页面都能就地打开，不必先跳回书架。三个 sheet 只在 store 标志
// 置真时才渲染内容，lazy 不拖首屏。
const FillRunSheet = lazy(() =>
  import("@/features/library/BatchFillDialog").then((module) => ({
    default: module.FillRunSheet,
  })),
);
const TagReviewSheet = lazy(() =>
  import("@/features/library/AiTagDialog").then((module) => ({
    default: module.TagReviewSheet,
  })),
);
const AiCleanupSheet = lazy(() =>
  import("@/features/library/AiCleanupDialog").then((module) => ({
    default: module.AiCleanupDialog,
  })),
);
const AudiobookBatchSheet = lazy(() =>
  import("@/features/library/AudiobookBatchDialog").then((module) => ({
    default: module.AudiobookBatchSheet,
  })),
);
const PackPasswordDialog = lazy(() =>
  import("@/features/library/PackDialog").then((module) => ({
    default: module.PackPasswordDialog,
  })),
);
import { registerCoreCommands, useNavigationBridge } from "@/features/command/registerCoreCommands";
import { DURATION, EASE_OUT } from "@/lib/motion";

/** The shelf route that a pathname represents, or null for other pages. */
function shelfFilterOf(pathname: string): LibraryFilter | null {
  switch (pathname) {
    case "/":
      return "all";
    case "/recent":
      return "recent";
    case "/favorites":
      return "favorites";
    case "/tags":
      return "tags";
    // The bin is a shelf view too — same page, different rows. Leaving it out
    // mounted a second LibraryPage on every trip to 回收站 while the persistent
    // shelf faded out underneath; that remount re-ran the shelf's mount-time
    // work (notably `ai_guide_status`, a multi-second scan on a large library).
    case "/trash":
      return "trash";
    default:
      return null;
  }
}

/**
 * The rail's own header: the mark, and — off macOS — the toggle.
 *
 * macOS keeps its toggle in the title bar, next to the traffic lights, because
 * it has to outlive the rail. Nothing changes there: the collapsed rail shows
 * the mark alone, and the footer's toggle opens it again.
 *
 * Web has no title bar, so the toggle moves in here — and these are two
 * different actions, deliberately. The header's button **hides** the rail (it
 * leaves, and `AppShell` draws the restore button); the mark itself, when the
 * rail is collapsed, **expands** it back, which is what the mark being the
 * only thing left implies.
 */
function SidebarHeader({ collapsed }: { collapsed: boolean }) {
  const hidden = useSettings((s) => s.sidebarHidden);
  const setHidden = useSettings((s) => s.setSidebarHidden);
  const toggle = useSettings((s) => s.toggleSidebar);
  const glyph =
    "text-text-3 hover:text-text-1 hover:bg-surface-1 focus-visible:focus-ring grid place-items-center rounded-xs transition-colors";

  if (collapsed && !isDesktopRuntime) {
    // `overflow-hidden` clips the wordmark's label, which `Wordmark` keeps in
    // layout on purpose (it fades rather than unmounts) and which would
    // otherwise push this 28px target out of the 76px rail.
    return (
      <div className="flex items-center pt-1 pr-3 pl-[13px]" data-tauri-drag-region>
        <button
          type="button"
          aria-label="展开侧边栏"
          title="展开侧边栏"
          onClick={toggle}
          className={cn("group/logo relative size-7 shrink-0 overflow-hidden", glyph)}
        >
          <span className="block transition-opacity duration-150 group-hover/logo:opacity-0">
            <Wordmark compact />
          </span>
          <span className="absolute inset-0 grid place-items-center opacity-0 transition-opacity duration-150 group-hover/logo:opacity-100">
            <SidebarGlyph expanded={false} />
          </span>
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center pt-1 pr-3 pl-[13px]" data-tauri-drag-region>
      <Wordmark compact={collapsed} />
      {!isDesktopRuntime && !collapsed && (
        <button
          type="button"
          aria-label="隐藏侧边栏"
          aria-expanded={!hidden}
          title="隐藏侧边栏"
          onClick={() => setHidden(!hidden)}
          className={cn("ml-auto h-7 w-[30px] shrink-0", glyph)}
        >
          <SidebarGlyph expanded />
        </button>
      )}
    </div>
  );
}

// Sidebar content, shared verbatim by the docked pane and the fullscreen edge
// overlay — the overlay is the same sidebar the user already has, just
// summoned over the reading area.
function sidebarBody(collapsed: boolean) {
  return (
    <>
      {/* `pl-[13px]` is 12 + 1: every nav row spends 1px on a transparent
          border before its own padding, and the mark only sits on the same
          centre line as the icons if this row spends the same one. Measured
          before: mark cx 48, first nav icon cx 49 — one pixel, visible
          because the spectrum is the highest-contrast thing up here. */}
      <SidebarHeader collapsed={collapsed} />
      <NavList />
      <div className="mt-auto px-1">
        <NavList.Footer />
      </div>
    </>
  );
}

/**
 * The four shelf views — one page with four filters.
 *
 * Keyed together so the transition does not treat them as four pages. A change
 * of filter then keeps the same `LibraryPage`: the chrome is identical, so only
 * the content should move, and remounting the shelf meant **two** of them on
 * screen for the length of every swap — 168 covers for an 84-book library, on
 * the switches a reader makes most.
 */
/**
 * How far a page travels while being swapped for a sibling, in px.
 *
 * Longer than the vocabulary's `RISE` (10px) on purpose: this is the one motion
 * in the shell that is about *direction* rather than arrival, and 10px reads as
 * a settle rather than a step.
 */
const PAGE_SHIFT = 28;

/**
 * The direction the sidebar recorded on the link that was clicked: +1 for a step
 * down the list, -1 for a step up, 0 for everything that is not a step in that
 * list (the reader, 设置, the command palette, a deep link). See `NavList`.
 */
function stepOf(state: unknown): number {
  const step = (state as { step?: unknown } | null)?.step;
  return typeof step === "number" ? step : 0;
}

/**
 * The swap, as variants, because `custom` is how the direction reaches the
 * leaving page: `AnimatePresence` renders that one from the element it captured
 * before the route changed, so it cannot read the new location for itself.
 *
 * `enter` comes in from the side the reader moved toward and `exit` carries on
 * that way, so the two pages move as one surface stepping through the list.
 * Both collapse to a plain cross-fade at step 0.
 */
const swap: Variants = {
  enter: (direction: number) => ({ opacity: 0, y: direction * PAGE_SHIFT }),
  center: { opacity: 1, y: 0 },
  exit: (direction: number) => ({
    opacity: 0,
    y: direction * -PAGE_SHIFT,
    transition: { duration: DURATION.fast, ease: EASE_OUT },
  }),
};
/**
 * Shelf routes carry no content in their page wrapper — the real shelf is the
 * persistent layer behind it. Fading this empty wrapper would dim the live
 * shelf beneath it twice, so it keeps its step in Y but stays fully opaque.
 */
const shelfSwap: Variants = {
  enter: (direction: number) => ({ y: direction * PAGE_SHIFT }),
  center: { y: 0 },
  exit: (direction: number) => ({
    opacity: 0,
    y: direction * -PAGE_SHIFT,
    transition: { duration: DURATION.fast, ease: EASE_OUT },
  }),
};

export function AppShell() {
  useHotkeys();
  useNavigationBridge();
  // Lives here rather than on the reader route: a link opens a book from
  // wherever the reader is, and /reader is not where it arrives.
  const { lockedPaths, cancelLocked, importLocked } = useDeepLink();
  const collapsed = useSettings((s) => s.sidebarCollapsed);
  const sidebarHidden = useSettings((s) => s.sidebarHidden);
  const showSidebar = useSettings((s) => s.setSidebarHidden);
  const readerFullscreen = useChrome((s) => s.readerFullscreen);
  const openWith = useCommandPalette((s) => s.openWith);
  const reduce = useReducedMotion();

  // While a book is open the whole window wears the reading surface: the
  // chrome palette (data-theme) pairs with the surface's light/dark mode and
  // the glass tokens re-root on its ink with the paper colour as the window
  // backdrop, so title bar, sidebar and panels read as one material with the
  // page. A manually picked night surface darkens the chrome even in a light
  // app theme, and vice versa.
  const { pathname, search, state } = useLocation();
  const reading = pathname.startsWith("/reader");

  /**
   * Which way the reader moved down the sidebar, for the swap this render is
   * about to start. Carried on the navigation (`NavList` writes it), so it is
   * available here without either reading a ref while rendering or holding the
   * previous route in state for a second render of a heavy page.
   */
  const step = stepOf(state);

  /**
   * The swap's identity: the shelf's four views share one page, everything
   * else is its own.
   *
   * It is also the key the enter animation is held on. `motion` builds an
   * animation the moment it is asked for, and that moment is not always the
   * moment the element reaches the document: measured here, shelf → 统计 took
   * **265ms** to commit (500 covers unmounting), the enter animation was
   * created **228ms before** the element appeared, and by then its 220ms had
   * already elapsed — `getAnimations()` answered `finished` on the first
   * frame, so the arriving page simply appeared. The heavier the page, the
   * more certain the animation is spent before it can be seen, which is the
   * one case the swap exists for.
   *
   * So the page is mounted already wearing `enter` (`initial={false}`: no
   * animation, just the offset) and asked for `center` one frame later, once
   * it is definitely in the document. Same duration, same curve, same
   * direction — it just cannot be spent before the page exists.
   */
  const swapKey = SHELF_VIEWS.has(pathname) ? "shelf" : pathname;
  const [settled, setSettled] = useState(swapKey);
  useLayoutEffect(() => {
    const id = requestAnimationFrame(() => setSettled(swapKey));
    return () => cancelAnimationFrame(id);
  }, [swapKey]);

  /**
   * The route element, resolved here rather than by an `<Outlet/>` in the tree.
   *
   * `AnimatePresence` keeps rendering the child it is sending out long after the
   * route has changed, and it renders *that element* again — so a nested
   * `<Outlet/>` re-resolves against the route that just arrived and the page on
   * its way out becomes a second copy of the page coming in. Measured: entering
   * the reader mounted two `ReaderPage`s in one commit, the spare unmounting
   * 229 ms later when the exit ended; the shelf did the same on the way back,
   * which is why a cover looked redrawn just after a flight landed — two copies
   * of the tile were cross-fading ten pixels apart.
   *
   * `useOutlet()` hands back the element already resolved, so the child
   * AnimatePresence holds on to keeps showing the page it is leaving.
   */
  const routedOutlet = useOutlet();
  /**
   * The shelf is mounted once, for the life of the shell, and only hidden while
   * another page is active. Its first mount — 3,500 rows, a virtual window,
   * hundreds of cards — was measured as the entire ~2.8s first-return freeze;
   * hiding it with CSS after mounting did not help, so the mount itself has to
   * move off the return path. The router still gets an empty page wrapper on
   * shelf routes so the existing swap direction is unchanged; the actual shelf
   * lives in the persistent layer below.
   */
  const currentShelfFilter = shelfFilterOf(pathname);
  const [lastShelfFilter, setLastShelfFilter] = useState<LibraryFilter>(
    currentShelfFilter ?? "all",
  );
  if (currentShelfFilter !== null && currentShelfFilter !== lastShelfFilter) {
    setLastShelfFilter(currentShelfFilter);
  }
  const shelfFilter = currentShelfFilter ?? lastShelfFilter;
  const outlet =
    currentShelfFilter !== null ? (
      <div data-shelf-slot className="pointer-events-none h-full" />
    ) : (
      routedOutlet
    );
  // The paper the reader is painting, which the shell re-roots its own glass
  // tokens from: one resolution for the whole app — see `useReadingSurface`.
  const surface = useActiveReadingSurface();
  const shellStyle = reading
    ? ({ ...readerGlassVars(surface), "--app-bg": surface.tint } as CSSProperties)
    : undefined;

  useEffect(() => {
    return registerCoreCommands({
      openPalette: () => openWith("command"),
      openSearch: () => openWith("search"),
    });
  }, [openWith]);

  const sidebarGone = sidebarHidden || readerFullscreen;

  // `@font-face` for the fonts the reader imported, declared once for the app
  // document. A book section is a document of its own and gets its own copy
  // with the injected sheet, but everything rendered *here* — the prose path,
  // the settings picker, the popup — needs this one. The empty list is inside
  // the memo so it cannot re-create the sheet on every render.
  const fonts = useFonts();
  const fontFaces = useMemo(() => fontFaceCss(fonts.data ?? []), [fonts.data]);

  // Navigating out of the reader ends the immersive chrome even if the OS
  // window is still fullscreen — the shell must never be left chrome-less.
  const setReaderFullscreen = useChrome((s) => s.setReaderFullscreen);
  useEffect(() => {
    if (!reading && readerFullscreen) setReaderFullscreen(false);
  }, [reading, readerFullscreen, setReaderFullscreen]);

  // Remember where a book was opened from, for the reader's 返回. Written from
  // the shell because every route lands here and the reader is not mounted
  // when the trip starts; `reading` is excluded so a reader-to-reader jump
  // (a citation in another book) cannot overwrite the real origin. The query
  // string is part of the path: the search page keeps its needle there, so
  // returning from a hit must land back on the same results, not an empty box.
  const setReaderReturnPath = useChrome((s) => s.setReaderReturnPath);
  useEffect(() => {
    if (!reading) setReaderReturnPath(pathname + search);
  }, [reading, pathname, search, setReaderReturnPath]);

  return (
    // The read-aloud engine is hosted here rather than in the reader, so a
    // session outlives the page it started on — that is the whole of "keeps
    // playing in the background". It wraps the shell without adding an element.
    <TtsHost>
      <div
        className="relative flex h-[100dvh] flex-col"
        data-theme={reading ? surface.mode : undefined}
        style={shellStyle}
      >
        <style>{fontFaces}</style>
        <div className="app-backdrop" />
        <div className="app-grain" />
        {!readerFullscreen && <TitleBar />}
        {/* The one place an update can appear without being asked for: one
            delayed check per launch, and this bar is what it raises. Mounted
            always (the check runs while the reader is fullscreen too); it
            renders nothing in the immersive reader — see `UpdateBanner`. */}
        <UpdateBanner />
        {/* Inside the router, unlike `AppProviders`: the 去设置 action needs a
            navigation context, and the shell's root is not a `backdrop-filter`
            element, so `fixed` is not clipped the way a pane would clip it. */}
        <Toaster />
        <div
          className={
            readerFullscreen ? "flex min-h-0 flex-1" : "flex min-h-0 flex-1 gap-3 px-3 pb-3"
          }
        >
          <GlassSidebar hidden={sidebarGone}>{sidebarBody(collapsed)}</GlassSidebar>
          {readerFullscreen && !sidebarHidden && (
            // Fullscreen: the sidebar docks off-canvas and slides in while the
            // pointer rests on the top or bottom strip of the left edge — the
            // middle band stays dead so the flip arrows keep working. It floats
            // with the same rounded corners as the docked pane, in the opaque
            // overlay material so it stays readable over bright pages on dark
            // surfaces. Honours 隐藏侧边栏: hidden means hidden here too.
            <div className="group/edge pointer-events-none absolute inset-y-0 left-0 z-50">
              {/* Explicit width: an absolutely positioned container with only
                absolute children is zero-width, and inset-x-0 strips inside it
                would be zero-width too — the regression that killed the
                summon gesture. */}
              <div
                className="pointer-events-auto absolute top-0 left-0 h-[30%] w-1.5"
                aria-hidden
              />
              <div
                className="pointer-events-auto absolute bottom-0 left-0 h-[30%] w-1.5"
                aria-hidden
              />
              <div className="pointer-events-auto absolute inset-y-0 left-0 my-3 flex -translate-x-full opacity-0 transition-all duration-200 ease-out group-hover/edge:translate-x-0 group-hover/edge:opacity-100 motion-reduce:transition-none">
                <GlassSidebar overlay hidden={false}>
                  {sidebarBody(collapsed)}
                </GlassSidebar>
              </div>
            </div>
          )}
          {/* 隐藏侧边栏 has no docked restore button any more: the toggle in
              `TitleBar` is always there and always reachable, so a second one
              at the window's left edge only read as the rail failing to leave
              completely. Fullscreen still needs its own, because the title
              bar is not rendered then. */}
          {sidebarHidden && (readerFullscreen || !isDesktopRuntime) && (
            // Only while the pointer is near. A button parked in the corner of
            // the page is the one thing on screen that is not part of the page
            // — the reader who hid the rail did so to get rid of exactly that.
            // It comes back where the rail used to be, in the same glass the
            // rail is made of, and the hot zone is a good deal larger than the
            // 24px target so it is reachable without aiming.
            <div className="group/reveal absolute top-2 left-9 z-30 flex h-16 w-24 items-start p-2">
              {/* `glass-2`, not `glass`: at 58% white the pane read as a
                  white disc pasted onto the page — the one thing in the corner
                  that was not made of the page. Elevation 2 is 30% white with
                  a blur behind it, so it takes the colour it sits on. */}
              <button
                type="button"
                aria-label="显示侧边栏"
                onClick={() => showSidebar(false)}
                className="glass-2 text-text-2 hover:text-text-1 focus-visible:focus-ring grid size-6 place-items-center rounded-xs opacity-0 transition-opacity duration-200 group-hover/reveal:opacity-100"
              >
                <SidebarGlyph expanded={false} />
              </button>
            </div>
          )}
          <GlassPanel
            // The pane everything is read in, and the reference a modal centres
            // itself against. The sidebar pushes it ~130px right of the window's
            // centre, so a window-centred dialog reads as off-centre. See
            // `GlassDialog`.
            //
            // Elevation 1, not the default 2. The reader re-roots `--surface-2`
            // to a wash of the page's ink (9%), so the default made this pane a
            // grey rim around white paper while every other pane in the app is
            // white glass — the same component reading as two different
            // materials depending on the route. `--surface-1` is not re-rooted,
            // so elevation 1 keeps the rim the same white as the shelf's.
            elevation={1}
            data-content-pane
            className={
              readerFullscreen
                ? "relative min-w-0 flex-1 overflow-hidden rounded-none"
                : "relative min-w-0 flex-1 overflow-hidden"
            }
          >
            {/* One shelf for the life of the shell. The first mount of 3,500
                books was measured as the whole first-return freeze; from here
                on 返回 only fades this already-live page back in. It sits under
                the routed page, which is empty on shelf routes, so there is
                still exactly one `[data-shelf-scroller]` on screen. */}
            <motion.div
              data-persistent-shelf
              className="absolute inset-0 h-full"
              initial={false}
              animate={{ opacity: currentShelfFilter === null ? 0 : 1 }}
              transition={{ duration: reduce ? 0 : DURATION.fast, ease: EASE_OUT }}
              style={{ pointerEvents: currentShelfFilter === null ? "none" : "auto" }}
              aria-hidden={currentShelfFilter === null}
            >
              <LibraryPage filter={shelfFilter} active={currentShelfFilter !== null} />
            </motion.div>
            {/* Per-route boundary: a crashing feature page keeps the sidebar and
              the command palette alive so the user can navigate away. */}
            <ErrorBoundary scope="页面" bare>
              {/* Lazy route chunks resolve on first navigation; local disk,
                so a plain fallback is enough. */}
              <Suspense fallback={null}>
                {/* Swapping pages: the page the reader left carries on in the
                  direction they moved down the sidebar, and the one they asked
                  for comes in from the other side, so the two read as one
                  surface stepping through the list. `popLayout` takes the
                  leaving page out of flow, so the arriving one is laid out at
                  its final place on the first frame rather than being pushed
                  around by a page that is already on its way out.

                  What this must not animate is anything that changes the
                  resolution of the page's raster, and both alternatives did:

                  1. It used to animate `filter: blur(6px)`, which re-rasterises
                     the whole layer every frame — the most expensive thing this
                     shell could animate, on every navigation. A `filter` — even
                     `blur(0px)` — also makes its element the containing block
                     for `position: fixed` descendants, and that resting value
                     is what put the reader's selection toolbar 273 px off and
                     sliced it at the pane edge.
                  2. It then carried the depth with `scale`, which has the same
                     cost for the same reason: a scaled subtree is rasterised at
                     the new resolution each frame. A reader page (composited
                     section iframes) and a shelf (a few hundred covers) are the
                     worst cases for it, and the reader -> shelf direction pays
                     it twice, on both pages at once.

                  A translate moves an already-rasterised layer. At rest motion
                  normalises the offset away, so the wrapper is neither a filter
                  nor a transform and fixed overlays inside a page keep the
                  viewport as their containing block. */}
                <AnimatePresence mode="popLayout" initial={false} custom={step}>
                  <motion.div
                    key={swapKey}
                    data-page-swap={pathname}
                    custom={step}
                    variants={currentShelfFilter !== null ? shelfSwap : swap}
                    initial={false}
                    animate={reduce || settled === swapKey ? "center" : "enter"}
                    exit={reduce ? undefined : "exit"}
                    // Leaving is quicker than arriving. Both pages are mounted for
                    // as long as the exit runs, and the page being left is the
                    // expensive one — the reader holds the whole book and its
                    // section iframes while the shelf mounts underneath it. A
                    // short exit cuts that overlap window roughly in half and
                    // reads as the new page taking over rather than two pages
                    // trading places; the arriving page keeps the house duration.
                    transition={{ duration: reduce ? 0 : DURATION.base, ease: EASE_OUT }}
                    className={cn(
                      "relative z-10 h-full",
                      currentShelfFilter !== null && "pointer-events-none",
                    )}
                  >
                    {outlet}
                  </motion.div>
                </AnimatePresence>
              </Suspense>
            </ErrorBoundary>
            {/* Read-aloud, anchored to the pane's own bottom edge: the pill
              follows the reader from route to route, and the card opens over
              whatever page is behind it. Inside the pane rather than in the
              window so it lines up with the content the sidebar leaves behind —
              the `relative` above is what gives it that origin.

              Two things the reader owns that this has to be told, because it is
              no longer inside the reader: whether to paint itself in the reading
              surface's ink (`onReadingSurface` — the same material as the page
              it is floating on), and whether the pane's bottom edge is already
              taken by the reader's own footer. */}
            <TtsPlayer onReadingSurface={reading} liftForFooter={reading && !readerFullscreen} />
          </GlassPanel>
        </div>
        {/* Where the reader's floating overlays are portalled: the selection
          toolbar and the 词典/翻译 popup.

          A `backdrop-filter` makes its element the containing block for
          `position: fixed` descendants (as does a `filter` or a `transform`).
          The pane above carries one for the glass, and it also has
          `overflow: hidden` — so an overlay rendered inside it was positioned
          from the pane's own origin and then sliced by the pane's edge. The
          selection toolbar landed 273px right and 37px low, and lost its right
          end to the page edge.

          This host sits inside the shell, so the reading surface's tokens and
          `data-theme` still reach the overlays; everything portalled into it
          is `position: fixed`, so it takes no room in the column. */}
        <div data-overlay-host>
          {/* The cover carried from the shelf into the reader lives here, not in
            the reader: a route change blurs and scales the page it leaves, and
            an element inside that page would be dragged along with it. */}
          <BookCoverFlight pathname={pathname} />
        </div>
        <CommandPalette />
        {/* 备份进度同样跟着 shell：设置页可以离开，打包不能因此看不见。 */}
        <BackupRunPill />
        {/* The batch AI-guide run floats over every page — the loop outlives
            the shelf that started it, so its progress has to as well. */}
        <GuideBatchPill />
        {/* 整架补全同样会跨页面继续跑：进度和停止跟着 shell，而不是书架。 */}
        <FillRunPill />
        {/* 批量打标签照旧：关闭对话框不打断任务，进度和停止留在这里。 */}
        <TagRunPill />
        {/* AI 整理书籍信息同理：关窗后继续跑，进度和「审阅」入口跟着 shell。 */}
        <CleanupRunPill />
        {/* 批量发 Kindle：确认即关对话框，进度和终态跟着 shell 跨页面。 */}
        <KindleSendPill />
        {/* 复制进书库 / 转为原地读：前台进度对话框与后台胶囊都挂在 shell。 */}
        <LibraryMigrationPill />
        <LibraryMigrationDialog />
        <LibraryCleanupPill />
        <LibraryCleanupDialog />
        {/* 全书有声书导出同理：对话框可以关，合成继续，进度留在 shell。 */}
        <Suspense fallback={null}>
          <AudiobookRunPill />
        </Suspense>
        {/* 三条 run 的详情层：胶囊的「返回界面 / 查看详情」就地打开，不跳书架。 */}
        <Suspense fallback={null}>
          <FillRunSheet />
          <TagReviewSheet />
          <AiCleanupSheet />
          <AudiobookBatchSheet />
          {lockedPaths && (
            <PackPasswordDialog
              count={lockedPaths.length}
              onCancel={cancelLocked}
              onConfirm={importLocked}
            />
          )}
        </Suspense>
      </div>
    </TtsHost>
  );
}
