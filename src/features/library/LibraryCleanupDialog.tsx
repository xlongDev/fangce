import { AnimatePresence, motion } from "motion/react";
import { CaretRight, CheckCircle, Trash, X } from "@phosphor-icons/react";

import { SpectrumBar } from "@/components/common/SpectrumBar";
import { GlassButton } from "@/components/glass/button";
import { GlassDialog, OverlayPortal } from "@/components/glass/overlay";
import { formatBytes } from "@/features/library/format";
import { cn } from "@/lib/cn";
import {
  runPillBottom,
  RUN_PILL_MAX_WIDTH,
  useRunPillMotion,
  useRunPillPeek,
  useRunPillSlot,
} from "@/features/library/runPillSlots";
import { useLibraryCleanup } from "@/stores/libraryCleanup";

/**
 * 清理书库副本的确认页、前台进度和后台胶囊。
 *
 * 确认页展示预检结果（可清理本数/字节、跳过原因），只有预检通过的书才进入
 * 删除；Rust 删除前还会逐本核对 SHA-256。和迁移一样，前台默认、点「后台运行」
 * 才交给右下角胶囊，胶囊「返回前台」可叫回对话框。
 */
export function LibraryCleanupDialog() {
  const preview = useLibraryCleanup((s) => s.preview);
  const inspecting = useLibraryCleanup((s) => s.inspecting);
  const confirmOpen = useLibraryCleanup((s) => s.confirmOpen);
  const closeConfirm = useLibraryCleanup((s) => s.closeConfirm);
  const foregroundOpen = useLibraryCleanup((s) => s.foregroundOpen);
  const closeForeground = useLibraryCleanup((s) => s.closeForeground);
  const setBackground = useLibraryCleanup((s) => s.setBackground);
  const dismiss = useLibraryCleanup((s) => s.dismiss);
  const start = useLibraryCleanup((s) => s.start);
  const run = useLibraryCleanup((s) => s.run);

  const running = run?.status === "running";
  const cleanable = preview?.cleanable ?? 0;

  return (
    <>
      <GlassDialog
        open={confirmOpen && run === null}
        onOpenChange={(next) => {
          if (!next) closeConfirm();
        }}
        title="清理书库副本"
        description="只删除外置文件校验通过的书库副本，数据库、封面与原地读文件都不会动。"
        widthClass="w-[min(92vw,460px)]"
      >
        <div className="space-y-3">
          {inspecting && preview === null ? (
            <p className="text-text-2 text-[12.5px]">正在检查哪些副本可以安全清理…</p>
          ) : (
            <>
              <p className="text-text-1 text-[13px] leading-relaxed">
                可清理 <span className="font-medium tabular-nums">{cleanable}</span> 本，约可释放{" "}
                <span className="font-medium tabular-nums">{formatBytes(preview?.bytes ?? 0)}</span>
                。
              </p>
              {preview && preview.skipped > 0 && (
                <div className="text-text-3 space-y-1 text-[11.5px] leading-relaxed">
                  <p>
                    {preview.skipped} 本外置文件缺失或大小不符，已自动跳过，不会删除其书库副本：
                  </p>
                  <ul className="max-h-24 space-y-0.5 overflow-y-auto">
                    {preview.reasons.map((reason) => (
                      <li key={reason} className="truncate">
                        {reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <p className="text-text-3 text-[11.5px] leading-relaxed">
                清理后这些书仍可从原地读位置打开；以后若要「复制进书库」或从备份恢复单本，需要外置盘或全库备份。
              </p>
            </>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <GlassButton variant="subtle" onClick={closeConfirm}>
              取消
            </GlassButton>
            <GlassButton variant="primary" disabled={cleanable === 0} onClick={() => void start()}>
              <Trash size={13} />
              清理 {cleanable} 本
            </GlassButton>
          </div>
        </div>
      </GlassDialog>

      <GlassDialog
        open={foregroundOpen && run !== null}
        onOpenChange={(next) => {
          if (!next) closeForeground();
        }}
        title={running ? "正在清理书库副本" : "清理完成"}
        description="逐本校验外置文件哈希后才删除对应的书库副本。"
        widthClass="w-[min(92vw,440px)]"
      >
        {run && (
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-text-2 truncate text-[12.5px]">
                  {running ? run.title || "正在准备…" : `已释放 ${formatBytes(run.bytes)}`}
                </span>
                <span className="text-text-2 shrink-0 text-[12px] tabular-nums">
                  {run.done} / {run.total}
                </span>
              </div>
              <SpectrumBar
                percent={run.total > 0 ? (run.done / run.total) * 100 : 0}
                label="书库副本清理进度"
                tone="accent"
                className="h-1"
              />
              {!running && run.outcome && run.outcome.failed.length > 0 && (
                <ul className="text-danger max-h-28 space-y-0.5 overflow-y-auto text-[11.5px] leading-relaxed">
                  {run.outcome.failed.map((reason) => (
                    <li key={reason} className="break-all">
                      {reason}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="flex items-center justify-end gap-2">
              {running ? (
                <GlassButton
                  variant="subtle"
                  onClick={() => {
                    setBackground(true);
                    closeForeground();
                  }}
                >
                  后台运行
                </GlassButton>
              ) : (
                <GlassButton variant="primary" onClick={dismiss}>
                  <CheckCircle size={13} />
                  关闭
                </GlassButton>
              )}
            </div>
          </div>
        )}
      </GlassDialog>
    </>
  );
}

export function LibraryCleanupPill() {
  const { fold, surface, entrance } = useRunPillMotion();
  const run = useLibraryCleanup((s) => s.run);
  const background = useLibraryCleanup((s) => s.background);
  const collapsed = useLibraryCleanup((s) => s.collapsed);
  const setCollapsed = useLibraryCleanup((s) => s.setCollapsed);
  const openForeground = useLibraryCleanup((s) => s.openForeground);
  const dismiss = useLibraryCleanup((s) => s.dismiss);
  const { countHidden, peekHandlers } = useRunPillPeek(collapsed);

  const running = run?.status === "running";
  const finished = run !== null && !running;
  const visible = run !== null && background;
  const slot = useRunPillSlot("cleanup", visible);

  return (
    <OverlayPortal>
      <AnimatePresence>
        {visible && run && (
          <motion.div
            {...entrance}
            data-library-cleanup-pill
            className={cn("fixed right-6 z-40 flex flex-col items-end", RUN_PILL_MAX_WIDTH)}
            style={{ bottom: runPillBottom(slot) }}
          >
            {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions */}
            <div
              data-library-cleanup-surface
              role={collapsed ? "button" : undefined}
              tabIndex={collapsed ? 0 : undefined}
              aria-label={collapsed ? "展开清理进度" : undefined}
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
              title={collapsed ? "展开清理进度" : undefined}
              className={cn(
                "glass-legible text-text-1 relative overflow-hidden",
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
                <Trash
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
                    <p className="truncate text-[12.5px] leading-snug">
                      {running ? "正在清理书库副本" : "已清理书库副本"}
                    </p>
                  </div>
                </div>
                <div
                  data-library-cleanup-count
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
                      aria-label="折叠清理进度"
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
                    label="书库副本清理进度"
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
