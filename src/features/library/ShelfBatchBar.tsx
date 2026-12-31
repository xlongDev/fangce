import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

import { AnimatePresence, motion } from "motion/react";
import {
  ArrowCounterClockwise,
  DotsThreeVertical,
  Export,
  FolderOpen,
  FolderPlus,
  Minus,
  PaperPlaneTilt,
  Sparkle,
  SpeakerHigh,
  Star,
  Tag,
  Trash,
  MagicWand,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";

import { GlassButton, GlassIconButton } from "@/components/glass/button";
import { GlassInput } from "@/components/glass/input";
import { GlassMenu, GlassMenuItem } from "@/components/glass/menu";
import { GlassDialog, OverlayPortal } from "@/components/glass/overlay";
import { Reveal } from "@/components/motion/Reveal";
import { cn } from "@/lib/cn";
import { useSavePath } from "@/hooks/useSavePath";
import { pickOutLibraryDir } from "@/features/library/relink";
import { migrationAvailability } from "@/features/library/migrationAvailability";
import { useBatchExport } from "@/hooks/useCatalogExport";
import { navigateTo } from "@/features/command/registerCoreCommands";
import { showToast } from "@/stores/toasts";
import { useKindleSend } from "@/stores/kindleSend";
import { useLibraryMigration } from "@/stores/libraryMigration";
import type { BatchExportKind } from "@/lib/bindings";
import { SPRING, useMotion } from "@/lib/motion";
import { AiErrorCard } from "@/components/common/AiErrorCard";
import { useAiConfig } from "@/hooks/useAi";
import { isDesktopRuntime, ipc } from "@/lib/ipc";
import { demoEnabled } from "@/lib/demo";
import { useFillRun } from "@/stores/fillRun";
import { useCleanupRun } from "@/stores/cleanupRun";
import { useGuideBatch } from "@/stores/guideBatch";
import { useAudiobookRun } from "@/stores/audiobookRun";
import type { ShelfSelection } from "@/features/library/useShelfSelection";
import type { AudiobookBatchTarget } from "@/features/library/AudiobookBatchDialog";

/** The audiobook sheet — voice picker, run state and detail — is only needed
 *  once a reader asks for it. The launcher used to own its own dialog; the
 *  compact bar needs to open the same dialog from a menu row, so the state now
 *  lives here and both the icon and the row call the same `openAudiobook`. */
const AudiobookBatchDialog = lazy(async () => {
  const module = await import("./AudiobookBatchDialog");
  return { default: module.AudiobookBatchDialog };
});

// These two sheets are also opened from AppShell's global pills. Keeping the
// library launcher on the same lazy() import lets Rollup share one chunk with
// those sheets instead of pulling both dialogs into the first-paint bundle.
const BatchFillDialog = lazy(async () => {
  const module = await import("./BatchFillDialog");
  return { default: module.BatchFillDialog };
});
const AiTagDialog = lazy(async () => {
  const module = await import("./AiTagDialog");
  return { default: module.AiTagDialog };
});

type BatchDensity = "full" | "compact" | "tight";

/**
 * Thresholds are in pane pixels, measured against Chrome and WebKit:
 * the full bar is ~934px wide with twelve actions (its gap and text-button
 * padding are tightened so the count and 取消全选 can still grow inside the
 * pane), and grows to ~1154px once the filter chip is at its 220px cap. An
 * unfiltered shelf can therefore show
 * every button at 1240 and up; the same window with a long scope has to fold
 * them. Compact keeps only 删除 and 完成 outside the menu, so it fits down to
 * ~520px; below that the menu trigger and the count still fit, the chip does not.
 */
const FULL_BAR_MIN = 950;
const FULL_BAR_WITH_SCOPE_MIN = 1140;
const COMPACT_BAR_MIN = 620;

/** What a batch of books can become — the same four choices as one book,
 *  except the three file shapes are wrapped in one ZIP so a batch still has a
 *  single destination. */
const BATCH_EXPORTS: ReadonlyArray<{
  key: BatchExportKind;
  label: string;
  hint: string;
}> = [
  {
    key: "originals",
    label: "原文件",
    hint: "按书架顺序导出原始文件并打包为 ZIP；保留原格式，兼容其他阅读器。",
  },
  {
    key: "packs",
    label: "书档",
    hint: "每本书一个 .ctz，装在一个 ZIP 里：阅读进度、收藏和全部标注，只有本应用认得。",
  },
  {
    key: "encrypted",
    label: "加密书档",
    hint: "每本书一个 .ctzx，共用同一个密码，装在一个 ZIP 里。",
  },
  {
    key: "catalog",
    label: "书目 CSV",
    hint: "选中行的书单 CSV：补全后的书名、作者、标签、进度与收藏，可在设置页导入恢复。",
  },
];

/**
 * The batch bar, and the confirmation it asks for.
 *
 * `anchorRef` is the shelf's scroller: the bar is `position: fixed` in the
 * shell's overlay host, and that host is the *window* — so a plain `left: 50%`
 * is the window's middle while the shelf sits ~130px right of it (the
 * sidebar). The placement is therefore written as the pane's gutters (padding
 * on a full-width wrapper) rather than as a `left` on the bar.
 */
export function ShelfBatchBar({
  anchorRef,
  selection,
  busy,
  mode = "shelf",
  scopeLabel = null,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  selection: ShelfSelection;
  busy: { favorite: boolean; delete: boolean };
  /** The bin's bar offers two actions, not six: nothing on a trashed book can
   *  be labelled, favourited or summarised — it is not on the shelf. */
  mode?: "shelf" | "trash";
  /** What the current grid is narrowed to, spelled out before a whole-selection
   *  action. `null` on the unfiltered shelf and in the bin. */
  scopeLabel?: string | null;
}) {
  const m = useMotion();
  const trashed = mode === "trash";
  const barRef = useRef<HTMLDivElement>(null);
  const [density, setDensity] = useState<BatchDensity>("full");
  const densityRef = useRef<BatchDensity>("full");
  /** Opt-in on the irreversible confirm: unlink in-place originals too. */
  const [deleteSources, setDeleteSources] = useState(false);
  const [audiobookIds, setAudiobookIds] = useState<AudiobookBatchTarget[] | null>(null);
  const [guideConfirm, setGuideConfirm] = useState(false);
  const [copyConfirm, setCopyConfirm] = useState(false);
  const [outConfirm, setOutConfirm] = useState(false);
  /** The AI labelling sheet. Its ids are frozen when it opens: a reader who
   *  ticks another book behind the dialog is not asking for a second model
   *  call about it. */
  const [tagIds, setTagIds] = useState<string[] | null>(null);
  /** The catalogue fill sheet. It owns its own selection of ids, because the
   *  batch it proposes for is fixed when it opens — a reader who ticks another
   *  book behind the dialog is not asking for a new lookup. */
  const [fillIds, setFillIds] = useState<string[] | null>(null);
  /** The batch export's ids freeze when the dialog opens, like fill and tags. */
  const [exportIds, setExportIds] = useState<string[] | null>(null);
  const [exportKind, setExportKind] = useState<BatchExportKind>("originals");
  const [exportPassword, setExportPassword] = useState("");
  // Plain packs expose conversations to anyone who gets the ZIP, so carrying
  // them is opt-in. Encrypted packs start with them included.
  const [exportIncludeAi, setExportIncludeAi] = useState(false);
  /** The Kindle sheet freezes its ids like every other batch sheet: a book
   *  ticked behind the dialog is not part of this submission. */
  const [kindleIds, setKindleIds] = useState<string[] | null>(null);
  const kindleRunning = useKindleSend((s) => s.run?.status === "sending");
  const exportBatch = useBatchExport();
  const { choose: chooseExportPath, error: exportPathError } = useSavePath();
  /** 整架补全的进度。名字避开下面导读批处理那个 `run`。 */
  const fillRun = useFillRun();
  const audiobookStopping = useAudiobookRun(
    (s) => s.batch?.status === "stopping" || (s.run?.status === "stopping" && s.batch === null),
  );

  /** Which books already have a cached guide, so the confirm dialog can skip
   *  them out of the queue and out of the token estimate. Refetched on open:
   *  a run that just finished wrote new entries, and the store cannot reach
   *  this cache to invalidate it. */
  const cached = useQuery({
    queryKey: ["ai", "guide-status"],
    queryFn: () => ipc.aiGuideStatus(),
    enabled: isDesktopRuntime,
    // Only the confirm dialog reads this, and it refetches on open anyway.
    // Without a stale time every remount of the bar re-ran a query that scans
    // the whole chapters table on the backend — seconds of main-thread work
    // on a large library.
    staleTime: Number.POSITIVE_INFINITY,
  });
  const cachedIds = useMemo(
    () => new Set((cached.data ?? []).map((entry) => entry.bookId)),
    [cached.data],
  );

  /** The books a run would actually generate, right now. */
  const pending = useMemo(
    () => selection.selectedBooks.filter((book) => !cachedIds.has(book.id)),
    [selection.selectedBooks, cachedIds],
  );

  const { data: config } = useAiConfig();
  const ready = !!config && config.model.trim() !== "" && config.baseUrl.trim() !== "";

  /** The global run: its progress is the shell's pill. Books picked while it
   *  runs are appended to that same run; only a stop in progress must finish. */
  const run = useGuideBatch((s) => s.run);
  const appending = run?.status === "running";
  const stopping = run?.status === "stopping";

  // 收藏 and 取消收藏 are one toggle over the selection, not two commands: the
  // only question is which way the next click moves the batch. A mixed
  // selection is treated as "not all favourited" so the first click is the
  // additive, non-destructive one.
  const favoriteCount = useMemo(
    () => selection.selectedBooks.filter((book) => book.favorite).length,
    [selection.selectedBooks],
  );
  const allFavorited = selection.count > 0 && favoriteCount === selection.count;
  const favoriteLabel = selection.count === 0 ? "收藏" : allFavorited ? "取消收藏" : "全部收藏";
  const favoriteTitle =
    selection.count === 0
      ? "收藏"
      : allFavorited
        ? `取消收藏（${selection.count} 本）`
        : favoriteCount > 0
          ? `全部收藏（${selection.count} 本，其中 ${favoriteCount} 本已收藏）`
          : `全部收藏（${selection.count} 本）`;
  const toggleFavorite = () => selection.favorite(!allFavorited);
  const favoriteIcon = (
    <span className="relative grid h-4 w-4 place-items-center">
      <Star
        size={14}
        weight={allFavorited ? "fill" : "regular"}
        className={allFavorited ? "text-accent" : undefined}
      />
      {allFavorited && <Minus size={9} weight="bold" className="text-on-accent absolute" />}
    </span>
  );

  /**
   * Where the bar belongs, horizontally, and which actions fit there.
   *
   * Not a style preference: an absolutely positioned box with a `left` and no
   * `right` is shrink-to-fit against the space between that `left` and the
   * viewport edge, so a bar told to sit at the pane's centre was silently
   * capped at (viewport − centre) wide. At 1280 that is 765px and the bar
   * needed 510, so nothing showed; at the ~1080 window in the bug report it is
   * ~416px, and every label in the bar wrapped to one character per line —
   * 已选 0 本 and 取消收藏 stacked vertically. Padding on a full-width wrapper
   * has no such ceiling, and `justify-center` inside it centres on the pane.
   *
   * The gutters are written straight onto the wrapper instead of into state:
   * the sidebar animates its own width over ~340ms, so this tracks the spring
   * frame by frame, and a re-render per frame is the one thing the shelf's
   * windowed grid cannot afford. Density is state, but only crosses a
   * threshold twice during that animation — React bails out on the same value.
   *
   * `anchorRef.parentElement` is the page's own root, which is the pane's
   * content box — the pane carries no padding of its own.
   */
  useLayoutEffect(() => {
    if (!selection.managing) return;
    const pane = anchorRef.current?.parentElement;
    const bar = barRef.current;
    if (!pane || !bar) return;
    const place = () => {
      const box = pane.getBoundingClientRect();
      bar.style.paddingLeft = `${box.left}px`;
      bar.style.paddingRight = `${window.innerWidth - box.right}px`;
      const fullMin = scopeLabel ? FULL_BAR_WITH_SCOPE_MIN : FULL_BAR_MIN;
      const next: BatchDensity =
        box.width >= fullMin ? "full" : box.width >= COMPACT_BAR_MIN ? "compact" : "tight";
      if (next !== densityRef.current) {
        densityRef.current = next;
        setDensity(next);
      }
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [selection.managing, anchorRef, scopeLabel]);

  const shortScopeLabel = scopeLabel?.replace(/^当前范围：/, "范围：") ?? null;
  const { externalCount, libraryCount, canCopyInto, canCopyOut, copyIntoTip, copyOutTip } =
    migrationAvailability(selection.selectedBooks, isDesktopRuntime);

  const openGuideConfirm = () => {
    void cached.refetch();
    setGuideConfirm(true);
  };

  // Both migrations run in the shell's store so the dialog can close at once
  // and the run pill carries per-book progress across pages.
  const startCopyInto = () => {
    const ids = selection.selectedBooks.map((book) => book.id);
    setCopyConfirm(false);
    void useLibraryMigration.getState().start("into", ids);
  };
  const startCopyOut = async () => {
    const ids = selection.selectedBooks.map((book) => book.id);
    const dir = await pickOutLibraryDir();
    if (dir !== null) {
      setOutConfirm(false);
      void useLibraryMigration.getState().start("out", ids, dir);
    }
  };

  // The bar and the overflow menu are two faces of the same commands. Every
  // sheet freezes its ids at the click that opens it, so a book ticked behind
  // the sheet cannot join a batch whose scope was already shown to the reader.
  const openExport = () => {
    setExportKind("originals");
    setExportPassword("");
    setExportIncludeAi(false);
    setExportIds(selection.selectedBooks.map((book) => book.id));
  };
  const openAudiobook = () =>
    setAudiobookIds(selection.selectedBooks.map((book) => ({ id: book.id, title: book.title })));
  const openKindle = () => {
    setKindleIds(selection.selectedBooks.map((book) => book.id));
  };

  const pickExportKind = (next: BatchExportKind) => {
    setExportKind(next);
    setExportIncludeAi(next === "encrypted");
  };

  const confirmExport = async () => {
    if (!exportIds) return;
    const catalog = exportKind === "catalog";
    const encrypted = exportKind === "encrypted";
    const packsAi = exportKind === "packs" || encrypted;
    const chosen = BATCH_EXPORTS.find((entry) => entry.key === exportKind)!;
    const path = await chooseExportPath({
      title: catalog ? "批量导出书目" : `批量导出${chosen.label}`,
      defaultPath: `方册-${chosen.label}.${catalog ? "csv" : "zip"}`,
      filters: [
        {
          name: chosen.label,
          extensions: [catalog ? "csv" : "zip"],
        },
      ],
    });
    if (path === null) return;
    exportBatch.mutate(
      {
        ids: exportIds,
        path,
        kind: exportKind,
        password: encrypted ? exportPassword : undefined,
        includeAi: packsAi && exportIncludeAi,
      },
      {
        onSuccess: ({ exported, skipped }) => {
          setExportIds(null);
          showToast(
            "success",
            skipped > 0 ? `已导出 ${exported} 本，跳过 ${skipped} 本。` : `已导出 ${exported} 本。`,
          );
        },
      },
    );
  };

  const confirmKindleSend = () => {
    if (!kindleIds) return;
    // 确认即关对话框：发送交给 store，进度胶囊挂在 shell 上跨页面存活。
    setKindleIds(null);
    void useKindleSend.getState().start(kindleIds);
  };

  const encryptedExport = exportKind === "encrypted";
  const packsAiExport = exportKind === "packs" || encryptedExport;
  const exportReady = !encryptedExport || exportPassword.length > 0;

  return (
    <>
      <OverlayPortal>
        {/* No scrim behind the bar.
            One used to sit here — a `fixed inset-0 z-30` button whose job was
            "click outside to exit". It also covered the shelf, and the shelf
            is the thing this mode is *for*: every click on a card landed on
            the scrim instead, so the mode exited and nothing was ever
            selected (measured in both engines: the topmost element at a
            card's centre was the scrim, not the card). A selection mode whose
            selection surface is behind a dismiss layer is not a mode.
            The way out is 完成, or Escape — see the key handler in
            `useShelfSelection`.

            The wrapper is always mounted, with the bar itself inside
            `AnimatePresence`: the placement effect writes the pane's gutters
            onto it as padding, and a `fixed inset-x-0` box has no width
            ceiling for those gutters to run into. Empty it is zero-height and
            `pointer-events-none`, so it costs nothing between uses. */}
        <div
          ref={barRef}
          className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center"
        >
          <AnimatePresence>
            {selection.managing && (
              <motion.div
                // Selection changes the count (0 → 3798) and flips 全选 to
                // 取消全选, so this bar is shrink-to-fit and its width changes
                // with every pick. Without `layout` it snaps to the new size
                // under the reader's finger; FLIP glides the edges out from
                // the centre while the number itself does its own roll.
                layout={!m.reduce}
                initial={{ opacity: 0, y: m.reduce ? 0 : 16, scale: m.reduce ? 1 : 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: m.reduce ? 0 : 16, scale: m.reduce ? 1 : 0.96 }}
                transition={m.panel}
                // Centred by the wrapper's flex, not by a `-translate-x-1/2`:
                // motion writes `transform` for the spring, and the half-width
                // nudge is only safe in a property it does not touch. The
                // `whitespace-nowrap` is the last line of defence — a label
                // that wrapped to one character per line is what this bug
                // looked like from the outside.
                // A denser liquid pane than `glass-2`: the bar floats over
                // book covers, and a 7.5%-white fill let bright art read
                // through the labels. `glass-liquid` keeps the blur, the lit
                // rim and the specular while giving the text a darker bed.
                // Twelve actions now sit in the full row: 0 → 84 selected and
                // 全选 → 取消全选 add ~35px, so the row needs that much slack
                // below the pane width to FLIP outward instead of being pinned
                // by `max-w-full` (measured at 1280: pane 994, full row 1038
                // at the old 6px gap / 12px button padding). Tighten only the
                // full row's gap and text buttons (`w-8` icon buttons keep
                // their square padding); compact and tight stay roomier.
                className="glass-liquid pointer-events-auto flex max-w-full items-center gap-1.5 rounded-2xl p-2 pl-4 whitespace-nowrap [--liquid-density:92%] data-[density=full]:gap-1 data-[density=full]:[&>button:not(.w-8)]:px-2.5"
                data-batch-bar
                data-density={density}
              >
                <span className="text-text-1 mr-1 text-sm whitespace-nowrap">
                  已选{" "}
                  <motion.span
                    key={selection.count}
                    initial={{ y: 8, opacity: 0 }}
                    animate={{ y: 0, opacity: 1 }}
                    transition={SPRING.tap}
                    className="text-text-1 inline-block font-semibold tabular-nums"
                  >
                    {selection.count}
                  </motion.span>{" "}
                  本
                </span>
                {scopeLabel && density !== "tight" && (
                  <span
                    className={cn(
                      "text-text-3 truncate text-[11px]",
                      density === "full" ? "max-w-[220px]" : "max-w-[120px]",
                    )}
                    title={scopeLabel}
                  >
                    {density === "full" ? scopeLabel : shortScopeLabel}
                  </span>
                )}
                <GlassButton
                  size="sm"
                  variant="subtle"
                  title={scopeLabel ?? "全选当前书库"}
                  onClick={selection.toggleAll}
                >
                  {selection.allSelected ? "取消全选" : "全选"}
                </GlassButton>
                {trashed ? (
                  <>
                    <GlassButton
                      size="sm"
                      variant="subtle"
                      disabled={selection.count === 0}
                      onClick={selection.restore}
                    >
                      <ArrowCounterClockwise size={13} /> 恢复
                    </GlassButton>
                    <GlassButton
                      size="sm"
                      variant="ghost"
                      className="text-danger"
                      disabled={selection.count === 0 || busy.delete}
                      onClick={selection.openDelete}
                    >
                      彻底删除
                    </GlassButton>
                  </>
                ) : (
                  <>
                    {/* Full pane: every action stays one click away. */}
                    {density === "full" && (
                      <>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          disabled={selection.count === 0}
                          onClick={selection.requestTags}
                        >
                          <Tag size={13} /> 打标签
                        </GlassButton>
                        {/* Beside 打标签: the same question — what is this book
                            about — answered by a model instead of by the reader.
                            Still the reader's call: nothing is written until the
                            preview is confirmed. */}
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          disabled={selection.count === 0 || !isDesktopRuntime}
                          onClick={() => setTagIds(selection.selectedBooks.map((book) => book.id))}
                        >
                          <Sparkle size={13} /> AI 标签
                        </GlassButton>
                        {/* Beside AI 标签: the same shape — model proposes, reader
                            confirms — for dirty titles and missing authors. */}
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          disabled={selection.count === 0 || !isDesktopRuntime}
                          onClick={() =>
                            useCleanupRun
                              .getState()
                              .prepare(selection.selectedBooks.map((book) => book.id))
                          }
                        >
                          <Sparkle size={13} /> AI 整理信息
                        </GlassButton>
                        {/* Beside 打标签: the same question — "what does this
                            book say about itself" — answered by a catalogue
                            instead of by the reader. */}
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          // Enabled in the demo build too: it serves canned
                          // proposals, which is what lets a browser test open
                          // this sheet at all. A run keeps going after the
                          // dialog is closed, so the bar has to say so —
                          // otherwise the reader closes it, sees nothing
                          // happening, and starts a second one.
                          disabled={
                            !fillRun.running &&
                            (selection.count === 0 || (!isDesktopRuntime && !demoEnabled()))
                          }
                          onClick={() => setFillIds(selection.selectedBooks.map((book) => book.id))}
                        >
                          <MagicWand size={13} />
                          {fillRun.running ? `补全中 ${fillRun.done}/${fillRun.total}` : "补全信息"}
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          disabled={selection.count === 0 || stopping || !isDesktopRuntime}
                          onClick={openGuideConfirm}
                        >
                          {/* Same mark as the reader's AI 导读 button. */}
                          <Sparkle size={13} /> 生成导读
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          title={copyIntoTip}
                          disabled={!canCopyInto}
                          onClick={() => setCopyConfirm(true)}
                        >
                          <FolderPlus size={13} /> 复制进书库
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          title={copyOutTip}
                          disabled={!canCopyOut}
                          onClick={() => setOutConfirm(true)}
                        >
                          <FolderOpen size={13} /> 转为原地读
                        </GlassButton>
                        <GlassIconButton
                          size="sm"
                          variant="subtle"
                          label={favoriteLabel}
                          title={favoriteTitle}
                          aria-pressed={selection.count > 0 ? allFavorited : undefined}
                          data-batch-favorite
                          disabled={selection.count === 0 || busy.favorite}
                          onClick={toggleFavorite}
                        >
                          {favoriteIcon}
                        </GlassIconButton>
                        {isDesktopRuntime && (
                          <GlassIconButton
                            size="sm"
                            variant="subtle"
                            label="导出"
                            title="批量导出"
                            disabled={selection.count === 0}
                            onClick={openExport}
                          >
                            <Export size={13} />
                          </GlassIconButton>
                        )}
                        {isDesktopRuntime && (
                          <GlassIconButton
                            size="sm"
                            variant="subtle"
                            label="有声书"
                            title="批量导出有声书"
                            disabled={selection.count === 0 || audiobookStopping}
                            onClick={openAudiobook}
                          >
                            <SpeakerHigh size={13} />
                          </GlassIconButton>
                        )}
                        {isDesktopRuntime && (
                          <GlassIconButton
                            size="sm"
                            variant="subtle"
                            label="发送到 Kindle"
                            title="批量发送到 Kindle"
                            disabled={selection.count === 0 || kindleRunning}
                            onClick={openKindle}
                          >
                            <PaperPlaneTilt size={13} />
                          </GlassIconButton>
                        )}
                      </>
                    )}
                    {/* Narrow pane: one upward menu with the same commands.
                        Nothing is a second layer — each row either runs its
                        action or opens the same sheet the button did. */}
                    {density !== "full" && (
                      <GlassMenu
                        label="更多批量操作"
                        placement="up"
                        align="right"
                        widthClass="w-56"
                        panelClassName="glass-menu-legible shadow-panel p-1 [&_[role=menuitem]]:text-text-1"
                        trigger={
                          <GlassButton size="sm" variant="subtle" title="更多批量操作">
                            <DotsThreeVertical size={13} /> 更多
                          </GlassButton>
                        }
                      >
                        <GlassMenuItem
                          icon={<Tag size={14} />}
                          label="打标签"
                          disabled={selection.count === 0}
                          onClick={selection.requestTags}
                        />
                        <GlassMenuItem
                          icon={<Sparkle size={14} />}
                          label="AI 标签"
                          disabled={selection.count === 0 || !isDesktopRuntime}
                          onClick={() => setTagIds(selection.selectedBooks.map((book) => book.id))}
                        />
                        <GlassMenuItem
                          icon={<Sparkle size={14} />}
                          label="AI 整理信息"
                          disabled={selection.count === 0 || !isDesktopRuntime}
                          onClick={() =>
                            useCleanupRun
                              .getState()
                              .prepare(selection.selectedBooks.map((book) => book.id))
                          }
                        />
                        <GlassMenuItem
                          icon={<MagicWand size={14} />}
                          label={
                            fillRun.running ? `补全中 ${fillRun.done}/${fillRun.total}` : "补全信息"
                          }
                          disabled={
                            !fillRun.running &&
                            (selection.count === 0 || (!isDesktopRuntime && !demoEnabled()))
                          }
                          onClick={() => setFillIds(selection.selectedBooks.map((book) => book.id))}
                        />
                        <GlassMenuItem
                          icon={<Sparkle size={14} weight="duotone" />}
                          label="生成导读"
                          disabled={selection.count === 0 || stopping || !isDesktopRuntime}
                          onClick={openGuideConfirm}
                        />
                        <GlassMenuItem
                          icon={<FolderPlus size={14} />}
                          label="复制进书库"
                          disabled={!canCopyInto}
                          onClick={() => setCopyConfirm(true)}
                        />
                        <GlassMenuItem
                          icon={<FolderOpen size={14} />}
                          label="转为原地读"
                          disabled={!canCopyOut}
                          onClick={() => setOutConfirm(true)}
                        />
                        <GlassMenuItem
                          icon={favoriteIcon}
                          label={favoriteLabel}
                          disabled={selection.count === 0 || busy.favorite}
                          onClick={toggleFavorite}
                        />
                        {isDesktopRuntime && (
                          <>
                            <div aria-hidden="true" className="bg-hairline mx-2 my-1 h-px" />
                            <GlassMenuItem
                              icon={<Export size={14} />}
                              label="导出"
                              disabled={selection.count === 0}
                              onClick={openExport}
                            />
                            <GlassMenuItem
                              icon={<SpeakerHigh size={14} />}
                              label="有声书"
                              disabled={selection.count === 0 || audiobookStopping}
                              onClick={openAudiobook}
                            />
                            <GlassMenuItem
                              icon={<PaperPlaneTilt size={14} />}
                              label="发送到 Kindle"
                              disabled={selection.count === 0 || kindleRunning}
                              onClick={openKindle}
                            />
                          </>
                        )}
                      </GlassMenu>
                    )}
                    <GlassIconButton
                      size="sm"
                      variant="ghost"
                      className="text-danger"
                      label="删除"
                      title="删除选中的书"
                      disabled={selection.count === 0 || busy.delete}
                      onClick={selection.openDelete}
                    >
                      <Trash size={14} />
                    </GlassIconButton>
                    <GlassButton size="sm" variant="primary" onClick={selection.exit}>
                      完成
                    </GlassButton>
                  </>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </OverlayPortal>

      <GlassDialog
        open={selection.deleteOpen}
        onOpenChange={(next) => {
          if (!next) {
            setDeleteSources(false);
            selection.closeDelete();
          }
        }}
        title={
          trashed
            ? `彻底删除选中的 ${selection.count} 本书？`
            : `删除选中的 ${selection.count} 本书？`
        }
        // Two different sentences, because they are two different operations:
        // one can be undone from the bin, the other cannot be undone at all.
        description={
          trashed
            ? "书籍文件、封面、笔记和阅读进度会一并删除，此操作无法撤销。"
            : `选中的书籍会移到回收站，可以随时恢复。${
                scopeLabel ? `${scopeLabel}；全选只作用于这个范围，删除后会自动清除筛选。` : ""
              }`
        }
        widthClass="w-[min(92vw,420px)]"
      >
        {trashed && selection.selectedBooks.some((book) => book.external) && (
          <label className="flex cursor-pointer items-start gap-2 text-left">
            <input
              type="checkbox"
              checked={deleteSources}
              onChange={(event) => setDeleteSources(event.target.checked)}
              disabled={busy.delete}
              className="glass-checkbox mt-0.5 h-4 w-4 rounded"
            />
            <span className="text-text-2 text-xs leading-relaxed">
              同时删除原地读的原文件
              <span className="text-text-3 block">
                默认保留磁盘上的原文件；勾选后一并永久删除，不可撤销。
              </span>
            </span>
          </label>
        )}
        {!trashed && selection.selectedBooks.some((book) => book.external) && (
          <p className="text-text-3 text-xs leading-relaxed">
            原地读的书会保留原文件；要一并删除原文件，请在回收站「彻底删除」时勾选。
          </p>
        )}
        <div className="flex justify-end gap-2 pt-3">
          <GlassButton
            variant="subtle"
            onClick={() => {
              setDeleteSources(false);
              selection.closeDelete();
            }}
            disabled={busy.delete}
          >
            取消
          </GlassButton>
          <GlassButton
            variant="ghost"
            className="text-danger"
            onClick={() => {
              selection.confirmDelete(deleteSources);
              setDeleteSources(false);
            }}
            disabled={busy.delete}
          >
            {trashed ? "彻底删除" : "删除"}
          </GlassButton>
        </div>
      </GlassDialog>

      {/* 书架上的「启动」入口：选中书后带 ids 打开。胶囊的「返回界面」重开
          走 AppShell 上的全局 sheet（FillRunSheet / TagReviewSheet / AudiobookBatchSheet），
          不依赖书架挂载，读者在任何页面都能就地看进度。 */}
      <Suspense fallback={null}>
        <BatchFillDialog
          open={fillIds !== null}
          ids={fillIds ?? []}
          onClose={() => setFillIds(null)}
        />

        <AiTagDialog open={tagIds !== null} ids={tagIds ?? []} onClose={() => setTagIds(null)} />

        <AudiobookBatchDialog
          open={audiobookIds !== null}
          books={audiobookIds ?? []}
          onClose={() => setAudiobookIds(null)}
        />
      </Suspense>

      {/* Batch AI guides: confirm (with the token estimate), then hand the run
          to the global store — progress floats as a shell-level pill, and the
          reader keeps using the app. 停止 takes effect between books on
          purpose: a stream cancelled midway comes back as Ok with a stump, and
          a stump must not be cached. */}
      <GlassDialog
        open={guideConfirm}
        onOpenChange={setGuideConfirm}
        title="批量生成 AI 导读"
        widthClass="w-[min(92vw,440px)]"
        animateSize
      >
        <div className="space-y-3">
          <p className="text-text-2 text-sm leading-relaxed">
            {appending &&
              "已有生成任务正在进行，确认后会追加到同一任务，不覆盖已生成的导读与进度。"}
            选中 {selection.count} 本
            {selection.count > pending.length &&
              `，其中 ${selection.count - pending.length} 本已有导读会自动跳过`}
            。
            {pending.length > 0
              ? `将为 ${pending.length} 本新生成；每本约消耗 1 万 tokens（导读只读书名、目录和几段章节开头，素材有固定上限，输出约一千字），共约 ${pending.length} 万 tokens，实际随模型不同略有出入。`
              : "所选书籍都已生成过导读，没有需要新建的。"}
          </p>
          {!ready && <AiErrorCard message="还没有配置 AI 模型，先到设置里填写接口地址与模型名称" />}
          <div className="flex justify-end gap-2 pt-1">
            <GlassButton variant="subtle" onClick={() => setGuideConfirm(false)}>
              取消
            </GlassButton>
            <GlassButton
              variant="primary"
              disabled={pending.length === 0 || !ready}
              onClick={() => {
                setGuideConfirm(false);
                void useGuideBatch.getState().start(pending);
              }}
            >
              {appending ? "追加生成" : "开始生成"}
            </GlassButton>
          </div>
        </div>
      </GlassDialog>

      <GlassDialog
        open={copyConfirm}
        onOpenChange={setCopyConfirm}
        title="复制进书库"
        description="把选中的原地读书复制一份到书库目录，之后不再依赖原文件。"
        widthClass="w-[min(92vw,440px)]"
      >
        <div className="text-text-2 space-y-2 text-sm leading-relaxed">
          {libraryCount > 0 && (
            <p>
              其中 {externalCount} 本为原地读会被复制，其余 {libraryCount}{" "}
              本已在书库内，会自动跳过。
            </p>
          )}
          <p>已复制进书库的书会自动跳过；原文件不会移动或删除，确认迁移无误后可自行清理。</p>
          <p>
            原文件已缺失的书无法复制，需先打开该书「重新定位原文件」，或重新导入（不勾原地读）。
          </p>
        </div>
        <div className="flex justify-end gap-2 pt-4">
          <GlassButton variant="subtle" onClick={() => setCopyConfirm(false)}>
            取消
          </GlassButton>
          <GlassButton variant="primary" onClick={startCopyInto}>
            开始复制
          </GlassButton>
        </div>
      </GlassDialog>

      <GlassDialog
        open={outConfirm}
        onOpenChange={setOutConfirm}
        title="转为原地读"
        description="选一个书库之外的目录，把选中的书复制一份过去并标为原地读。"
        widthClass="w-[min(92vw,440px)]"
      >
        <div className="text-text-2 space-y-2 text-sm leading-relaxed">
          <p>
            书库里的副本会保留，确认新文件无误后可自行清理；目标目录不能选在书库内，同名文件会自动加序号，不会覆盖。
          </p>
          {externalCount > 0 && (
            <p>
              其中 {libraryCount} 本为书库副本会被复制，其余 {externalCount}{" "}
              本已是原地读，会自动跳过。
            </p>
          )}
        </div>
        <div className="flex justify-end gap-2 pt-4">
          <GlassButton variant="subtle" onClick={() => setOutConfirm(false)}>
            取消
          </GlassButton>
          <GlassButton variant="primary" onClick={() => void startCopyOut()}>
            选择目录并开始
          </GlassButton>
        </div>
      </GlassDialog>

      <GlassDialog
        open={exportIds !== null}
        onOpenChange={(next) => {
          if (!next && !exportBatch.isPending) setExportIds(null);
        }}
        title="批量导出"
        description={`选中的 ${exportIds?.length ?? 0} 本会写进一个文件。`}
        widthClass="w-[min(92vw,440px)]"
        animateSize
      >
        <div className="space-y-3">
          <div className="flex flex-wrap gap-1.5">
            {BATCH_EXPORTS.map(({ key, label }) => (
              <button
                key={key}
                type="button"
                aria-pressed={exportKind === key}
                disabled={exportBatch.isPending}
                onClick={() => pickExportKind(key)}
                className={cn(
                  "border-hairline text-text-2 hover:text-text-1 rounded-full border px-2.5 py-1 text-[12px] transition-colors",
                  exportKind === key && "border-accent text-accent",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <p className="text-text-3 text-xs">
            {BATCH_EXPORTS.find((entry) => entry.key === exportKind)!.hint}
          </p>

          {encryptedExport && (
            <Reveal>
              <GlassInput
                type="password"
                value={exportPassword}
                onChange={(event) => setExportPassword(event.target.value)}
                placeholder="设置一个打开书档的密码"
                aria-label="书档密码"
                disabled={exportBatch.isPending}
              />
              <p className="text-text-3 mt-1.5 text-xs">
                这批书档共用一个密码；密码不会存进书库，忘了就无法恢复。
              </p>
            </Reveal>
          )}

          {packsAiExport && (
            <label className="flex w-full cursor-pointer items-start gap-2 text-left">
              <input
                type="checkbox"
                checked={exportIncludeAi}
                onChange={(event) => setExportIncludeAi(event.target.checked)}
                disabled={exportBatch.isPending}
                className="glass-checkbox mt-0.5 h-4 w-4 rounded"
              />
              <span className="text-text-2 text-xs leading-relaxed">
                包含 AI 导读与对话
                <span className="text-text-3 block">
                  {encryptedExport
                    ? "和每个书档一起加密；导入后落在新书上，生成时间一并保留。"
                    : "明文书档会带上对话原文（可能含私人提问）；默认不带，只在迁移记录时勾选。"}
                </span>
              </span>
            </label>
          )}

          {(exportPathError || exportBatch.error) && (
            <p className="text-danger text-xs">{exportPathError ?? String(exportBatch.error)}</p>
          )}

          <p className="text-text-3 text-xs">
            整库迁移请用{" "}
            <button
              type="button"
              disabled={exportBatch.isPending}
              onClick={() => {
                setExportIds(null);
                navigateTo("/settings#backup");
              }}
              className="text-accent focus-visible:focus-ring rounded hover:underline"
            >
              设置 › 书库备份
            </button>
            。
          </p>
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <GlassButton
            variant="subtle"
            disabled={exportBatch.isPending}
            onClick={() => setExportIds(null)}
          >
            取消
          </GlassButton>
          <GlassButton
            variant="primary"
            disabled={exportBatch.isPending || !exportReady}
            onClick={() => void confirmExport()}
          >
            {exportBatch.isPending ? "正在导出…" : "选择保存位置"}
          </GlassButton>
        </div>
      </GlassDialog>

      <GlassDialog
        open={kindleIds !== null}
        onOpenChange={(next) => {
          if (!next) setKindleIds(null);
        }}
        title="批量发送到 Kindle"
        description={`选中的 ${kindleIds?.length ?? 0} 本会提交到 Kindle。每封最多 25 个附件、附件总计 50 MB，超出会自动拆分；非 EPUB、空文件或超过 50 MB 的书会跳过。发送在后台进行，可继续操作书架。`}
        widthClass="w-[min(92vw,440px)]"
      >
        <div className="flex justify-end gap-2">
          <GlassButton variant="subtle" onClick={() => setKindleIds(null)}>
            取消
          </GlassButton>
          <GlassButton variant="primary" onClick={confirmKindleSend}>
            开始发送
          </GlassButton>
        </div>
      </GlassDialog>
    </>
  );
}
