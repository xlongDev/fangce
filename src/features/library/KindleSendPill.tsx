import { AnimatePresence, motion } from "motion/react";
import { CaretRight, PaperPlaneTilt, X } from "@phosphor-icons/react";

import { SpectrumBar } from "@/components/common/SpectrumBar";
import { GlassButton } from "@/components/glass/button";
import { OverlayPortal } from "@/components/glass/overlay";
import { cn } from "@/lib/cn";
import { summarizeKindleBatch } from "@/features/library/format";
import {
  runPillBottom,
  RUN_PILL_MAX_WIDTH,
  useRunPillMotion,
  useRunPillPeek,
  useRunPillSlot,
} from "@/features/library/runPillSlots";
import { useKindleSend } from "@/stores/kindleSend";

/**
 * 批量发 Kindle 的进度胶囊，跟导读/补全/有声书共用一套折叠骨架和栈位。
 *
 * 发送住在 `stores/kindleSend`、胶囊挂在 shell：确认对话框关掉、读者翻到别的
 * 页面，进度和终态都还在。折叠只是呈现，`dismiss` 之外的任务状态不受影响。
 */
export function KindleSendPill() {
  const { fold, surface, entrance } = useRunPillMotion();
  const run = useKindleSend((s) => s.run);
  const collapsed = useKindleSend((s) => s.collapsed);
  const setCollapsed = useKindleSend((s) => s.setCollapsed);
  const dismiss = useKindleSend((s) => s.dismiss);
  const { countHidden, peekHandlers } = useRunPillPeek(collapsed);

  const sending = run?.status === "sending";
  const finished = run !== null && (run.status === "done" || run.status === "error");
  const visible = run !== null;
  const slot = useRunPillSlot("kindle", visible);

  return (
    <OverlayPortal>
      <AnimatePresence>
        {visible && run && (
          <motion.div
            {...entrance}
            data-kindle-send-pill
            data-kindle-send-done={finished || undefined}
            className={cn("fixed right-6 z-40 flex flex-col items-end", RUN_PILL_MAX_WIDTH)}
            style={{ bottom: runPillBottom(slot) }}
          >
            {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions */}
            <div
              data-kindle-send-surface
              role={collapsed ? "button" : undefined}
              tabIndex={collapsed ? 0 : undefined}
              aria-label={collapsed ? "展开发送进度" : undefined}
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
              title={collapsed ? "展开发送进度" : undefined}
              className={cn(
                "glass-2 shadow-panel text-text-1 relative overflow-hidden",
                collapsed ? "rounded-full" : "rounded-2xl",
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
                <PaperPlaneTilt
                  size={collapsed ? 11 : 14}
                  weight="duotone"
                  className={cn("shrink-0", collapsed ? "text-accent" : "text-text-2")}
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
                    <p className="flex items-baseline gap-1.5 text-[12.5px] leading-snug">
                      {run.status !== "done" && (
                        <span className="text-text-3 shrink-0">
                          {run.status === "error" ? "发送失败" : "正在发送到 Kindle"}
                        </span>
                      )}
                      <span className="truncate">
                        {run.status === "done" && run.summary
                          ? summarizeKindleBatch(run.summary)
                          : ""}
                      </span>
                    </p>
                    {(sending ||
                      run.status === "error" ||
                      (run.status === "done" && run.summary?.configError)) && (
                      <div
                        className="grid overflow-hidden"
                        style={{
                          gridTemplateRows: !collapsed ? "1fr" : "0fr",
                          transition: fold,
                        }}
                      >
                        <p
                          className={cn(
                            "min-h-0 overflow-hidden text-[11px] leading-snug",
                            run.status === "error" ? "text-danger" : "text-text-3",
                          )}
                        >
                          {sending && `已发 ${run.messages} 封`}
                          {run.status === "error" && (run.error ?? "")}
                          {run.status === "done" && (run.summary?.configError ?? "")}
                        </p>
                      </div>
                    )}
                  </div>
                </div>

                <div
                  data-kindle-send-count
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
                      aria-label="折叠发送进度"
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
                    label="批量发送 Kindle 进度"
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
