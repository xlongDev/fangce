import { useEffect, useRef } from "react";
import { AnimatePresence, motion } from "motion/react";
import { CaretRight, FolderPlus, FolderOpen, WarningCircle, X } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";

import { SpectrumBar } from "@/components/common/SpectrumBar";
import { GlassButton } from "@/components/glass/button";
import { OverlayPortal } from "@/components/glass/overlay";
import { cn } from "@/lib/cn";
import {
  runPillBottom,
  RUN_PILL_MAX_WIDTH,
  useRunPillMotion,
  useRunPillPeek,
  useRunPillSlot,
} from "@/features/library/runPillSlots";
import { useLibraryCleanup } from "@/stores/libraryCleanup";
import { describeMigrationOutcome, useLibraryMigration } from "@/stores/libraryMigration";

/**
 * 复制进书库 / 转为原地读的后台进度胶囊，跟导读/补全/发 Kindle 共用一套折叠骨架和栈位。
 *
 * 默认进度在前台对话框里；只有点了「后台运行」（或运行中关掉对话框）才显示这条
 * 胶囊，胶囊的「返回前台」把对话框叫回来。行进中不显示书名，避免逐本换名时
 * 文字长短跳动；书名只在前台对话框里以固定宽度截断显示。
 */
export function LibraryMigrationPill() {
  const { fold, surface, entrance } = useRunPillMotion();
  const run = useLibraryMigration((s) => s.run);
  const background = useLibraryMigration((s) => s.background);
  const collapsed = useLibraryMigration((s) => s.collapsed);
  const setCollapsed = useLibraryMigration((s) => s.setCollapsed);
  const openForeground = useLibraryMigration((s) => s.openForeground);
  const openDetails = useLibraryMigration((s) => s.openDetails);
  const dismiss = useLibraryMigration((s) => s.dismiss);
  const cleanupPreview = useLibraryCleanup((s) => s.preview);
  const openCleanup = useLibraryCleanup((s) => s.openConfirm);
  const { countHidden, peekHandlers } = useRunPillPeek(collapsed);
  const queryClient = useQueryClient();
  const wasRunning = useRef(false);

  const running = run?.status === "running";
  const finished = run !== null && (run.status === "done" || run.status === "error");
  const outcome = run?.outcome ?? null;
  const hasFailures = outcome !== null && (outcome.failed.length > 0 || outcome.missing.length > 0);
  const visible = run !== null && background;
  const slot = useRunPillSlot("migration", visible);

  // One shelf refresh after the whole batch, not one per book.
  useEffect(() => {
    const was = wasRunning.current;
    wasRunning.current = running;
    if (running || !was) return;
    void queryClient.invalidateQueries({ queryKey: ["books"] });
  }, [running, queryClient]);

  const into = run?.kind === "into";
  const headline = !run
    ? ""
    : running
      ? into
        ? "正在复制进书库"
        : "正在转为原地读"
      : run.status === "error"
        ? into
          ? "复制进书库失败"
          : "转为原地读失败"
        : into
          ? "已复制进书库"
          : "已转为原地读";
  // No per-book title here: a changing title reads as jitter even at fixed width.
  const detail =
    !run || running
      ? ""
      : run.status === "error"
        ? (run.error ?? "")
        : outcome
          ? describeMigrationOutcome(run.kind, outcome).text
          : "";

  return (
    <OverlayPortal>
      <AnimatePresence>
        {visible && run && (
          <motion.div
            {...entrance}
            data-library-migration-pill
            data-library-migration-done={finished || undefined}
            className={cn("fixed right-6 z-40 flex flex-col items-end", RUN_PILL_MAX_WIDTH)}
            style={{ bottom: runPillBottom(slot) }}
          >
            {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions */}
            <div
              data-library-migration-surface
              role={collapsed ? "button" : undefined}
              tabIndex={collapsed ? 0 : undefined}
              aria-label={collapsed ? "展开复制进度" : undefined}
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
              title={collapsed ? "展开复制进度" : undefined}
              className={cn(
                "glass-legible text-text-1 relative overflow-hidden",
                // Shrink to fit like the other run pills: the headline is fixed
                // while running and the counter is tabular, so no progressive
                // jitter, and no empty tail on a short notification.
                collapsed ? "rounded-full" : "max-w-[min(86vw,440px)] rounded-2xl",
                collapsed && "focus-visible:focus-ring cursor-default",
              )}
            >
              <div
                className="flex items-center"
                style={{
                  padding: collapsed ? "4px 8px" : "8px 12px 12px 14px",
                  gap: collapsed ? "5px" : "10px",
                  transition: surface,
                }}
              >
                {into ? (
                  <FolderPlus
                    size={collapsed ? 11 : 14}
                    className={cn("shrink-0", collapsed ? "text-accent" : "text-text-2")}
                    aria-hidden
                  />
                ) : (
                  <FolderOpen
                    size={collapsed ? 11 : 14}
                    className={cn("shrink-0", collapsed ? "text-accent" : "text-text-2")}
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
                    <p className="truncate text-[12.5px] leading-snug">{headline}</p>
                    {detail && (
                      <p
                        className={cn(
                          "truncate text-[11px] leading-snug",
                          run.status === "error" ? "text-danger" : "text-text-3",
                        )}
                      >
                        {detail}
                      </p>
                    )}
                  </div>
                </div>

                <div
                  data-library-migration-count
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
                      {run.done} / {run.total}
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
                    {running && (
                      <GlassButton
                        size="sm"
                        variant="subtle"
                        className="shrink-0"
                        style={{ boxShadow: "none" }}
                        onClick={openForeground}
                      >
                        返回前台
                      </GlassButton>
                    )}
                    {finished && hasFailures && (
                      <GlassButton
                        size="sm"
                        variant="subtle"
                        data-library-migration-details
                        className="shrink-0"
                        style={{ boxShadow: "none" }}
                        onClick={openDetails}
                      >
                        <WarningCircle size={13} />
                        查看详情
                      </GlassButton>
                    )}
                    {finished && (cleanupPreview?.cleanable ?? 0) > 0 && (
                      <GlassButton
                        size="sm"
                        variant="subtle"
                        className="shrink-0"
                        style={{ boxShadow: "none" }}
                        onClick={openCleanup}
                      >
                        清理副本
                      </GlassButton>
                    )}
                    {finished && (
                      <GlassButton
                        size="sm"
                        variant="subtle"
                        className="shrink-0"
                        style={{ boxShadow: "none" }}
                        onClick={dismiss}
                      >
                        <X size={13} />
                        关闭
                      </GlassButton>
                    )}
                    <button
                      type="button"
                      aria-label="折叠复制进度"
                      title="折叠通知条"
                      onClick={() => setCollapsed(true)}
                      className="focus-visible:focus-ring text-text-3 hover:text-text-1 hover:bg-surface-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors"
                    >
                      <CaretRight size={13} />
                    </button>
                  </div>
                </div>
              </div>
              {!collapsed && (
                <div className="pointer-events-none absolute inset-x-6 bottom-1.5">
                  <SpectrumBar
                    percent={run.total > 0 ? (run.done / run.total) * 100 : 0}
                    label="书库迁移进度"
                    tone="accent"
                    className="h-0.5"
                  />
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </OverlayPortal>
  );
}
