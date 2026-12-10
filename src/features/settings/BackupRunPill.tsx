import { AnimatePresence, motion } from "motion/react";
import { Archive, CaretRight, CheckCircle, WarningCircle } from "@phosphor-icons/react";

import { GlassButton } from "@/components/glass/button";
import { OverlayPortal } from "@/components/glass/overlay";
import { formatBytes } from "@/features/library/format";
import {
  runPillBottom,
  RUN_PILL_MAX_WIDTH,
  useRunPillMotion,
  useRunPillPeek,
  useRunPillSlot,
} from "@/features/library/runPillSlots";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { cn } from "@/lib/cn";
import { onBackupProgress } from "@/lib/ipc";
import { useBackupRun } from "@/stores/backupRun";

/**
 * 备份进度跟着 shell，不跟着设置页。
 *
 * 设置页只是一个长滚动容器：进度条放在分组底部时，点了按钮的人还得滚下去
 * 才看得见，离开设置页更是什么都没有。Rust 命令在 `spawn_blocking` 里继续
 * 跑，所以这里和 `GuideBatchPill` 一样挂在 shell，事件落进 store，胶囊随跑随显。
 *
 * 折叠完全照其它通知条：`1fr → 0fr` 的 grid 列/行收起文案与按钮，hover / 键盘
 * 聚焦时计数从折叠徽章里探头。不用 motion layout —— 重采样玻璃模糊会抖。
 * 完成后胶囊不立刻消失，而是变成可关闭的结果条；没有取消按钮，因为后端
 * 没有取消命令。
 */
export function BackupRunPill() {
  const { fold, surface, entrance } = useRunPillMotion();
  const progress = useBackupRun((state) => state.progress);
  const result = useBackupRun((state) => state.result);
  const collapsed = useBackupRun((state) => state.collapsed);
  const setCollapsed = useBackupRun((state) => state.setCollapsed);
  const dismiss = useBackupRun((state) => state.dismiss);
  const { countHidden, peekHandlers } = useRunPillPeek(collapsed);
  const visible = progress !== null || result !== null;
  const slot = useRunPillSlot("backup", visible);

  useTauriEvent(onBackupProgress, (payload) => useBackupRun.getState().report(payload));

  const counted = progress !== null && progress.total > 0;
  const counts = counted && progress ? `${progress.done} / ${progress.total}` : "准备中";
  const bytes =
    progress !== null && progress.bytesTotal > 0
      ? `${formatBytes(progress.bytesDone)} / ${formatBytes(progress.bytesTotal)}`
      : "";
  const title = result?.title ?? progress?.label ?? "";
  const detail = result?.detail ?? bytes;
  const count = result ? (result.tone === "success" ? "完成" : "失败") : counts;
  // 同一个胶囊也接书单导出：按标题换名词，别在导出的通知条上写「备份进度」。
  const subject =
    result?.title.includes("书单") || progress?.label.includes("书单") ? "书单" : "备份";
  const expandLabel = result ? `展开${subject}结果` : `展开${subject}进度`;
  const collapseLabel = result ? `折叠${subject}结果` : `折叠${subject}进度`;
  const Icon = result ? (result.tone === "success" ? CheckCircle : WarningCircle) : Archive;

  return (
    <OverlayPortal>
      <AnimatePresence>
        {visible && (progress !== null || result !== null) && (
          <motion.div
            {...entrance}
            data-backup-run-pill
            data-backup-run-done={result !== null || undefined}
            className={cn("fixed right-6 z-40 flex flex-col items-end", RUN_PILL_MAX_WIDTH)}
            style={{ bottom: runPillBottom(slot) }}
          >
            {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- role/tabIndex/键盘事件随 collapsed 一起出现 */}
            <div
              data-backup-run-surface
              role={collapsed ? "button" : undefined}
              tabIndex={collapsed ? 0 : undefined}
              aria-label={collapsed ? expandLabel : undefined}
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
              title={collapsed ? expandLabel : undefined}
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
                <Icon
                  size={collapsed ? 11 : 14}
                  weight={result ? "duotone" : undefined}
                  className={cn(
                    "shrink-0",
                    result?.tone === "error" ? "text-danger" : "text-accent",
                  )}
                  aria-hidden
                />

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
                    {/* The width lives on this inner box, not on the grid
                        child: a fixed width on the child would give the 0fr
                        track a 188px minimum and leave a long empty badge. */}
                    <div style={{ width: 188 }}>
                      <p className="text-text-3 truncate text-[12.5px] leading-snug" title={title}>
                        {title}
                      </p>
                      <div
                        className="grid overflow-hidden"
                        style={{
                          gridTemplateRows: !collapsed && detail ? "1fr" : "0fr",
                          transition: fold,
                        }}
                      >
                        <p
                          className={cn(
                            "min-h-0 overflow-hidden text-[11px] leading-snug",
                            result?.tone === "error" ? "text-danger" : "text-text-3",
                          )}
                          title={detail || undefined}
                        >
                          {detail}
                        </p>
                      </div>
                      {!result && progress && (
                        <div
                          className="grid overflow-hidden"
                          style={{ gridTemplateRows: collapsed ? "0fr" : "1fr", transition: fold }}
                        >
                          <div className="min-h-0 overflow-hidden">
                            <progress
                              className="progress-round mt-1.5 w-full"
                              max={counted ? progress.total : undefined}
                              value={counted ? progress.done : undefined}
                              aria-label={title}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                <div
                  data-backup-run-count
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
                        // Expanded keeps a fixed column so changing digits do
                        // not resize the pill. The collapsed peek uses its
                        // natural width, or the number sits at the far end of
                        // an invisible 64px box with a big gap after the icon.
                        collapsed
                          ? "w-auto text-left text-[10px] leading-[14px]"
                          : "w-[64px] text-right text-[12px]",
                      )}
                    >
                      {count}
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
                    {result && (
                      <GlassButton
                        size="sm"
                        variant="subtle"
                        className="shrink-0"
                        style={{ boxShadow: "none" }}
                        onClick={dismiss}
                      >
                        关闭
                      </GlassButton>
                    )}
                    <button
                      type="button"
                      aria-label={collapseLabel}
                      title="折叠通知条"
                      onClick={() => setCollapsed(true)}
                      className="focus-visible:focus-ring text-text-3 hover:text-text-1 hover:bg-surface-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors"
                    >
                      <CaretRight size={13} />
                    </button>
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
