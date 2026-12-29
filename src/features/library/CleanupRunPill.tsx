import { useEffect, useRef } from "react";
import { AnimatePresence, motion } from "motion/react";
import { CaretRight, Sparkle } from "@phosphor-icons/react";

import { SpectrumBar } from "@/components/common/SpectrumBar";
import { GlassButton } from "@/components/glass/button";
import { OverlayPortal } from "@/components/glass/overlay";
import {
  runPillBottom,
  RUN_PILL_MAX_WIDTH,
  useRunPillMotion,
  useRunPillPeek,
  useRunPillSlot,
} from "@/features/library/runPillSlots";
import { cn } from "@/lib/cn";
import { useCleanupRun } from "@/stores/cleanupRun";
import { showToast } from "@/stores/toasts";

/**
 * AI 整理书籍信息的常驻进度。循环住在 `stores/cleanupRun`，对话框关掉也照跑；
 * 结束提示与「审阅」入口也放这里 —— 对话框常被关掉，而「跑完了建议没地方看」
 * 正是关掉之后才会发生的问题。与 `TagRunPill` 同一套折叠与槽位约定。
 */
export function CleanupRunPill() {
  const { fold, surface, entrance } = useRunPillMotion();
  const running = useCleanupRun((s) => s.running);
  const cancelled = useCleanupRun((s) => s.cancelled);
  const done = useCleanupRun((s) => s.done);
  const total = useCleanupRun((s) => s.total);
  const rows = useCleanupRun((s) => s.rows);
  const background = useCleanupRun((s) => s.background);
  const collapsed = useCleanupRun((s) => s.collapsed);
  const setCollapsed = useCleanupRun((s) => s.setCollapsed);
  const cancel = useCleanupRun((s) => s.cancel);
  const openSheet = useCleanupRun((s) => s.openSheet);
  const dismiss = useCleanupRun((s) => s.dismiss);
  const { countHidden, peekHandlers } = useRunPillPeek(collapsed);
  const wasRunning = useRef(false);

  useEffect(() => {
    const was = wasRunning.current;
    wasRunning.current = running;
    if (running || !was || total === 0) return;
    const state = useCleanupRun.getState();
    if (state.rows.length === 0) {
      showToast("error", state.error ?? "整理没有拿到任何建议");
      return;
    }
    showToast(
      state.error || state.failed > 0 ? "error" : "success",
      `已整理出 ${state.rows.length} 本建议${state.failed > 0 ? `，${state.failed} 批没有答上来` : ""}`,
    );
  }, [running, total]);

  const visible = background && (running || rows.length > 0);
  const slot = useRunPillSlot("aiCleanup", visible);
  const label = running
    ? cancelled
      ? "正在停止…"
      : "整理信息中"
    : cancelled
      ? "已停止"
      : "建议已生成";
  const counter = running ? `${done} / ${total} 批` : `${rows.length} 本`;
  const detail = running ? `已收集 ${rows.length} 本` : "待审阅";

  return (
    <OverlayPortal>
      <AnimatePresence>
        {visible && (
          <motion.div
            data-cleanup-run-pill
            {...entrance}
            className={cn("fixed right-6 z-40 flex flex-col items-end", RUN_PILL_MAX_WIDTH)}
            style={{ bottom: runPillBottom(slot) }}
          >
            {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- role/tabIndex/交互事件全部随 collapsed 一起出现 */}
            <div
              data-cleanup-run-surface
              role={collapsed ? "button" : undefined}
              tabIndex={collapsed ? 0 : undefined}
              aria-label={collapsed ? "展开整理进度" : undefined}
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
              title={collapsed ? "展开整理进度" : undefined}
              className={cn(
                "glass-legible text-text-1 relative overflow-hidden",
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
                {/* 霞: 展开态由底边那条光谱说话，图标让位；折叠徽章保留 accent。 */}
                <Sparkle
                  size={collapsed ? 11 : 14}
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
                    <p className="text-text-3 text-[12.5px] leading-snug">{label}</p>
                  </div>
                </div>

                <div
                  data-cleanup-run-count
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
                        collapsed ? "text-[10px] leading-[14px]" : "text-[12.5px]",
                      )}
                    >
                      {counter}
                      {!collapsed && detail && <span className="text-text-3"> · {detail}</span>}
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
                      "flex min-h-0 min-w-0 items-center gap-1 overflow-hidden",
                      collapsed && "pointer-events-none opacity-0",
                    )}
                    style={{ transition: fold }}
                  >
                    {running ? (
                      <>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          style={{ boxShadow: "none" }}
                          onClick={openSheet}
                        >
                          返回界面
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          style={{ boxShadow: "none" }}
                          disabled={cancelled}
                          onClick={cancel}
                        >
                          {cancelled ? "停止中" : "停止"}
                        </GlassButton>
                      </>
                    ) : (
                      <>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          style={{ boxShadow: "none" }}
                          disabled={rows.length === 0}
                          onClick={openSheet}
                        >
                          审阅
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          variant="subtle"
                          style={{ boxShadow: "none" }}
                          onClick={dismiss}
                        >
                          关闭
                        </GlassButton>
                      </>
                    )}
                    <button
                      type="button"
                      aria-label="折叠整理进度"
                      title="折叠通知条"
                      onClick={() => setCollapsed(true)}
                      className="focus-visible:focus-ring text-text-3 hover:text-text-1 hover:bg-surface-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors"
                    >
                      <CaretRight size={13} />
                    </button>
                  </div>
                </div>
              </div>
              {/* 霞: 只在跑的时候画，底边一条；停下就只剩结果文字。 */}
              {!collapsed && running && (
                <div className="pointer-events-none absolute inset-x-6 bottom-1.5">
                  <SpectrumBar
                    percent={total > 0 ? (done / total) * 100 : 0}
                    label="整理信息进度"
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
