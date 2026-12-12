import { AnimatePresence, motion } from "motion/react";
import { CaretRight, CheckCircle, SpeakerHigh } from "@phosphor-icons/react";

import { GlassButton } from "@/components/glass/button";
import { OverlayPortal } from "@/components/glass/overlay";
import { SpectrumBar } from "@/components/common/SpectrumBar";
import { navigateTo } from "@/features/command/registerCoreCommands";
import { formatBytes } from "@/features/library/format";
import { cn } from "@/lib/cn";
import { ipc, isDesktopRuntime } from "@/lib/ipc";
import {
  runPillBottom,
  RUN_PILL_MAX_WIDTH,
  useRunPillMotion,
  useRunPillPeek,
  useRunPillSlot,
} from "@/features/library/runPillSlots";
import { useAudiobookRun } from "@/stores/audiobookRun";
import { showToast } from "@/stores/toasts";

/** Batch details live on the shelf, so the pill only has to navigate there. */
function openBatchSheet() {
  navigateTo("/");
  useAudiobookRun.getState().openBatchSheet();
}

/** 续导沿用原音色与目录，manifest 会跳过已写章节。Store 的 `start` 会清掉
 *  胶囊标志，所以跟失败重试一样显式把它放回后台。 */
function resumeExport() {
  useAudiobookRun.getState().resume();
  useAudiobookRun.getState().setBackground(true);
}

/**
 * Whole-book export progress, floating over every page.
 *
 * The run lives in `stores/audiobookRun` and the event subscription lives at
 * module scope for the same reason as the AI-guide pill: the dialog that
 * started it is allowed to close, and the route that hosted it is allowed to
 * change, while Rust keeps synthesising. Mounting here in the shell keeps
 * progress and 停止 reachable from anywhere.
 *
 * Folding is presentation only — same hooks, same stack, same `1fr → 0fr`
 * columns as the other run pills. No motion `layout`: resampling the glass
 * blur reads as judder.
 */
export function AudiobookRunPill() {
  const { fold, surface, entrance } = useRunPillMotion();
  const run = useAudiobookRun((s) => s.run);
  const lastExport = useAudiobookRun((s) => s.lastExport);
  const batch = useAudiobookRun((s) => s.batch);
  const recovered = useAudiobookRun((s) => s.recovered);
  const batchSheetOpen = useAudiobookRun((s) => s.batchSheetOpen);
  const cancel = useAudiobookRun((s) => s.cancel);
  const background = useAudiobookRun((s) => s.background);
  const collapsed = useAudiobookRun((s) => s.collapsed);
  const setCollapsed = useAudiobookRun((s) => s.setCollapsed);
  const dismiss = useAudiobookRun((s) => s.dismiss);
  const { countHidden, peekHandlers } = useRunPillPeek(collapsed);

  // 失败、停止、暂停都是需要用户看见的终态：它们都留一个「继续」入口，
  // 否则重新打开对话框只会看到「已停止」却没有下一步。成功保留打开目录。
  const failed = run !== null && run.status === "failed";
  const completed = run !== null && run.status === "done" && !run.cancelled;
  const stopped = run !== null && run.status === "done" && run.cancelled;
  const chapterCount =
    run !== null && completed && lastExport?.bookId === run.bookId && lastExport.path === run.path
      ? lastExport.chapters
      : null;
  const byteCount =
    run !== null && completed && lastExport?.bookId === run.bookId && lastExport.path === run.path
      ? (lastExport.bytes ?? 0)
      : 0;

  const batchSucceeded = batch?.items.filter((item) => item.phase === "succeeded").length ?? 0;
  const batchFailed = batch?.items.filter((item) => item.phase === "failed").length ?? 0;
  const batchCancelled = batch?.items.filter((item) => item.phase === "cancelled").length ?? 0;
  const batchPaused = batch?.items.filter((item) => item.phase === "paused").length ?? 0;
  const batchDoneCount = batchSucceeded + batchFailed + batchCancelled + batchPaused;
  const batchBytes = batch?.items.reduce((sum, item) => sum + (item.bytes ?? 0), 0) ?? 0;
  const batchDone = batch?.status === "done";
  const batchCanResume =
    batch !== null &&
    (batch.status === "paused" || (batchDone && (batchCancelled > 0 || batchPaused > 0)));
  const batchSuccess =
    batch !== null && batchDone && batchFailed === 0 && batchCancelled === 0 && batchPaused === 0;
  // 没点「后台运行」时进度在对话框里，右下角不额外冒出一条（同 tagRun）。
  // 批次终态要留住胶囊：它既是失败清单的入口，也是「已停止」的结果页。
  const visible =
    isDesktopRuntime &&
    background &&
    !batchSheetOpen &&
    run !== null &&
    (batch !== null ? true : run.status !== "done" || completed || stopped);
  const slot = useRunPillSlot("audiobook", visible);
  const hasNews =
    batch !== null
      ? recovered || (batchDone && batchFailed > 0)
      : run !== null && (run.failed !== null || run.status === "stopping" || completed || stopped);
  // 批量分母是本数：已落地（含失败/暂停/停止）的本算整本，正在导出的那本
  // 按章节比例补上。只数终态本会让第一本导到一半时进度条仍停在 0%。
  // 只认 running/stopping：终态那本已经在 batchDoneCount 里，再加就重复。
  const liveFraction =
    run && run.total > 0 && (run.status === "running" || run.status === "stopping")
      ? run.done / run.total
      : 0;
  const percent =
    batch !== null && batch.items.length > 0
      ? ((batchDoneCount + liveFraction) / batch.items.length) * 100
      : run && run.total > 0
        ? (run.done / run.total) * 100
        : 0;
  const detail = batch
    ? batchDone
      ? `成功 ${batchSucceeded} 本 · 失败 ${batchFailed} 本 · 暂停 ${batchPaused} 本 · 已停止 ${batchCancelled} 本${batchBytes > 0 ? ` · 合计 ${formatBytes(batchBytes)}` : ""}`
      : recovered
        ? "上次退出前未完成，已恢复为暂停"
        : `${run?.label ?? "正在导出"}${run?.chapterTitle ? ` · ${run.chapterTitle}` : ""}`
    : failed
      ? (run?.failed ?? "")
      : recovered
        ? "上次退出前未完成，已恢复为暂停"
        : completed
          ? chapterCount !== null
            ? `已完成 ${chapterCount} 章${byteCount > 0 ? ` · ${formatBytes(byteCount)}` : ""}，文件在所选目录`
            : byteCount > 0
              ? `已导出 ${formatBytes(byteCount)}，文件在所选目录`
              : "文件已写入所选目录"
          : `${run?.label ?? ""}${run?.chapterTitle ? ` · ${run.chapterTitle}` : ""}`;

  // 同 AI 标签的「返回界面」：对话框挂在阅读页，先导航过去再开它。
  // openForeground 顺手撤掉胶囊标志，回前台就不会两份进度同时挂着。
  const openForeground = () => {
    if (!run) return;
    navigateTo(`/reader?book=${encodeURIComponent(run.bookId)}`);
    useAudiobookRun.getState().openForeground();
  };

  // 失败点在 manifest 之外，但已写完的章节和已缓存的句子都会被跳过，所以
  // 重试是续跑而不是从头再来。沿用原目录与音色，不必再选一次保存位置。
  const retry = () => {
    if (!run || run.status !== "failed") return;
    useAudiobookRun.getState().start({
      bookId: run.bookId,
      title: run.title,
      voice: run.voice,
      path: run.path,
    });
    // start 故意清掉 background（新任务不该继承旧胶囊）；续跑仍留在后台。
    useAudiobookRun.getState().setBackground(true);
  };

  // 成品的路径跟着这次 run，不依赖对话框是否还开着；失败/停止没有可打开的目录。
  const reveal = () => {
    if (!run || !completed) return;
    void ipc.ttsExportReveal(run.path, run.title).catch((err: unknown) => {
      showToast("error", `打不开导出目录：${String(err)}`);
    });
  };

  return (
    <OverlayPortal>
      <AnimatePresence>
        {visible && run && (
          <motion.div
            {...entrance}
            data-audiobook-run-pill
            data-audiobook-run-done={completed || undefined}
            className={cn("fixed right-6 z-40 flex flex-col items-end", RUN_PILL_MAX_WIDTH)}
            style={{ bottom: runPillBottom(slot) }}
          >
            {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions */}
            <div
              data-audiobook-run-surface
              role={collapsed ? "button" : undefined}
              tabIndex={collapsed ? 0 : undefined}
              aria-label={collapsed ? "展开导出进度" : undefined}
              onClick={collapsed ? () => setCollapsed(false) : undefined}
              {...peekHandlers}
              onKeyDown={
                collapsed
                  ? (event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setCollapsed(false);
                      }
                    }
                  : undefined
              }
              title={collapsed ? "展开导出进度" : undefined}
              className={cn(
                "glass-2 shadow-panel text-text-1 overflow-hidden",
                collapsed ? "rounded-full" : "rounded-2xl",
                collapsed && "focus-visible:focus-ring cursor-default",
              )}
            >
              <div
                className="flex items-center"
                style={{
                  padding: collapsed ? "4px 8px" : "8px 12px 8px 14px",
                  gap: collapsed ? "5px" : "10px",
                  transition: surface,
                }}
              >
                {completed || batchSuccess ? (
                  <CheckCircle
                    size={collapsed ? 11 : 14}
                    weight="duotone"
                    className="text-accent shrink-0"
                    aria-hidden
                  />
                ) : (
                  <SpeakerHigh
                    size={collapsed ? 11 : 14}
                    weight="duotone"
                    className="text-accent shrink-0"
                    aria-hidden
                  />
                )}

                <div
                  className="grid min-w-0"
                  style={{
                    gridTemplateColumns: collapsed ? "0fr" : "1fr",
                    gridTemplateRows: collapsed ? "0fr" : "1fr",
                    marginLeft: collapsed ? "-5px" : "0px",
                    transition: fold,
                  }}
                >
                  <div
                    className={cn(
                      "min-h-0 min-w-0 overflow-hidden whitespace-nowrap",
                      collapsed && "pointer-events-none opacity-0",
                    )}
                    style={{ transition: fold }}
                  >
                    <p className="flex items-baseline gap-1.5 text-[12.5px] leading-snug">
                      <span className="text-text-3 shrink-0">
                        {batch
                          ? batchDone
                            ? batchFailed > 0 || batchCancelled > 0
                              ? "批量结束"
                              : "批量完成"
                            : recovered
                              ? "已恢复"
                              : "正在导出"
                          : failed
                            ? "导出失败"
                            : completed
                              ? "导出完成"
                              : run.paused
                                ? "已暂停"
                                : stopped
                                  ? "已停止"
                                  : "正在导出"}
                      </span>
                      <span className="truncate">《{run.title}》</span>
                    </p>
                    <div
                      className="grid overflow-hidden"
                      style={{
                        gridTemplateRows: !collapsed && hasNews ? "1fr" : "0fr",
                        transition: fold,
                      }}
                    >
                      <p
                        className={cn(
                          "min-h-0 overflow-hidden text-[11px] leading-snug",
                          failed || batchFailed > 0 ? "text-danger" : "text-text-3",
                        )}
                        title={failed ? (run.failed ?? undefined) : undefined}
                      >
                        {detail}
                      </p>
                    </div>
                    {!(completed || (batch !== null && batchDone)) && (
                      <div
                        className="grid overflow-hidden"
                        style={{ gridTemplateRows: !collapsed ? "1fr" : "0fr", transition: fold }}
                      >
                        <div data-audiobook-run-progress className="min-h-0 overflow-hidden">
                          <SpectrumBar
                            percent={percent}
                            label="有声书导出进度"
                            tone="accent"
                            className="mt-1.5 h-1"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <div
                  data-audiobook-run-count
                  className="grid shrink-0"
                  style={{
                    gridTemplateColumns: countHidden ? "0fr" : "1fr",
                    marginLeft: countHidden ? "-5px" : "0px",
                    transition: fold,
                  }}
                >
                  <div
                    className={cn(
                      "min-h-0 min-w-0 overflow-hidden",
                      countHidden && "pointer-events-none opacity-0",
                    )}
                    style={{ transition: fold }}
                  >
                    <span
                      className={cn(
                        "text-text-2 block whitespace-nowrap tabular-nums",
                        collapsed ? "text-[10px] leading-[14px]" : "text-[12px]",
                      )}
                    >
                      {batch
                        ? `${batchDoneCount} / ${batch.items.length} 本`
                        : completed
                          ? chapterCount !== null
                            ? `${chapterCount} 章`
                            : "完成"
                          : run.total > 0
                            ? `${run.done} / ${run.total}`
                            : "准备中"}
                    </span>
                  </div>
                </div>

                <div
                  className="grid shrink-0"
                  style={{
                    gridTemplateColumns: collapsed ? "0fr" : "1fr",
                    gridTemplateRows: collapsed ? "0fr" : "1fr",
                    marginLeft: collapsed ? "-5px" : "0px",
                    transition: fold,
                  }}
                >
                  <div
                    className={cn(
                      "flex min-h-0 min-w-0 items-center gap-0.5 overflow-hidden",
                      collapsed && "pointer-events-none opacity-0",
                    )}
                    style={{ transition: fold }}
                  >
                    {batch ? (
                      <>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          className="shrink-0"
                          style={{ boxShadow: "none" }}
                          onClick={openBatchSheet}
                        >
                          查看详情
                        </GlassButton>
                        {batchDone && batchFailed > 0 && (
                          <GlassButton
                            size="sm"
                            variant="subtle"
                            className="shrink-0"
                            style={{ boxShadow: "none" }}
                            onClick={() => useAudiobookRun.getState().retryFailed()}
                          >
                            重试失败项
                          </GlassButton>
                        )}
                        {batchCanResume ? (
                          <GlassButton
                            size="sm"
                            variant="subtle"
                            className="shrink-0"
                            style={{ boxShadow: "none" }}
                            onClick={resumeExport}
                          >
                            继续
                          </GlassButton>
                        ) : batchDone ? (
                          <GlassButton
                            size="sm"
                            variant="subtle"
                            className="shrink-0"
                            style={{ boxShadow: "none" }}
                            onClick={dismiss}
                          >
                            关闭
                          </GlassButton>
                        ) : run.status === "stopping" ? (
                          <GlassButton
                            size="sm"
                            variant="subtle"
                            className="shrink-0"
                            style={{ boxShadow: "none" }}
                            disabled
                          >
                            {run.label === "正在暂停" ? "暂停中…" : "停止中…"}
                          </GlassButton>
                        ) : (
                          <>
                            <GlassButton
                              size="sm"
                              variant="subtle"
                              className="shrink-0"
                              style={{ boxShadow: "none" }}
                              onClick={() => useAudiobookRun.getState().pause()}
                            >
                              暂停
                            </GlassButton>
                            <GlassButton
                              size="sm"
                              variant="subtle"
                              className="shrink-0"
                              style={{ boxShadow: "none" }}
                              onClick={cancel}
                            >
                              停止
                            </GlassButton>
                          </>
                        )}
                      </>
                    ) : failed ? (
                      <>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          className="shrink-0"
                          style={{ boxShadow: "none" }}
                          onClick={retry}
                        >
                          重试
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          className="shrink-0"
                          style={{ boxShadow: "none" }}
                          onClick={dismiss}
                        >
                          关闭
                        </GlassButton>
                      </>
                    ) : completed ? (
                      <>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          className="shrink-0"
                          style={{ boxShadow: "none" }}
                          onClick={reveal}
                        >
                          打开文件夹
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          className="shrink-0"
                          style={{ boxShadow: "none" }}
                          onClick={dismiss}
                        >
                          关闭
                        </GlassButton>
                      </>
                    ) : stopped ? (
                      <>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          className="shrink-0"
                          style={{ boxShadow: "none" }}
                          onClick={resumeExport}
                        >
                          继续
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          className="shrink-0"
                          style={{ boxShadow: "none" }}
                          onClick={dismiss}
                        >
                          关闭
                        </GlassButton>
                      </>
                    ) : run.status === "stopping" ? (
                      <GlassButton
                        size="sm"
                        variant="subtle"
                        className="shrink-0"
                        style={{ boxShadow: "none" }}
                        disabled
                      >
                        {run.label === "正在暂停" ? "暂停中…" : "停止中…"}
                      </GlassButton>
                    ) : (
                      <>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          className="shrink-0"
                          style={{ boxShadow: "none" }}
                          onClick={openForeground}
                        >
                          返回界面
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          className="shrink-0"
                          style={{ boxShadow: "none" }}
                          onClick={() => useAudiobookRun.getState().pause()}
                        >
                          暂停
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          className="shrink-0"
                          style={{ boxShadow: "none" }}
                          onClick={cancel}
                        >
                          停止
                        </GlassButton>
                      </>
                    )}
                    {!failed && (
                      <button
                        type="button"
                        aria-label="折叠导出进度"
                        title="折叠通知条"
                        onClick={() => setCollapsed(true)}
                        className="focus-visible:focus-ring text-text-3 hover:text-text-1 hover:bg-surface-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors"
                      >
                        <CaretRight size={13} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </OverlayPortal>
  );
}
