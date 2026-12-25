import { useEffect } from "react";
import { Trash, WarningCircle } from "@phosphor-icons/react";

import { SpectrumBar } from "@/components/common/SpectrumBar";
import { GlassButton } from "@/components/glass/button";
import { GlassDialog } from "@/components/glass/overlay";
import { useLibraryCleanup } from "@/stores/libraryCleanup";
import { describeMigrationOutcome, useLibraryMigration } from "@/stores/libraryMigration";

/**
 * 复制进书库 / 转为原地读的前台进度对话框，挂在 shell（AppShell）上。
 *
 * 默认在前台逐本显示进度与当前书名；点「后台运行」才把进度交给右下角胶囊，
 * 胶囊的「返回前台」再打开这个对话框。失败明细也在这里，前台和后台都能查看。
 */
export function LibraryMigrationDialog() {
  const run = useLibraryMigration((s) => s.run);
  const foregroundOpen = useLibraryMigration((s) => s.foregroundOpen);
  const detailsOpen = useLibraryMigration((s) => s.detailsOpen);
  const openDetails = useLibraryMigration((s) => s.openDetails);
  const closeDetails = useLibraryMigration((s) => s.closeDetails);
  const setBackground = useLibraryMigration((s) => s.setBackground);
  const closeForeground = useLibraryMigration((s) => s.closeForeground);
  const dismiss = useLibraryMigration((s) => s.dismiss);
  const cleanupPreview = useLibraryCleanup((s) => s.preview);
  const openCleanup = useLibraryCleanup((s) => s.openConfirm);

  const into = run?.kind === "into";
  const running = run?.status === "running";

  // The cleanup entry is only offered when preflight found verified copies.
  useEffect(() => {
    if (!running && run !== null) void useLibraryCleanup.getState().inspect();
  }, [running, run]);
  const outcome = run?.outcome ?? null;
  const hasFailures = outcome !== null && (outcome.failed.length > 0 || outcome.missing.length > 0);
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

  return (
    <>
      <GlassDialog
        open={foregroundOpen && run !== null}
        onOpenChange={(next) => {
          if (!next) closeForeground();
        }}
        title={headline}
        description={
          running ? "逐本复制中，原文件与已有副本都不会被覆盖。" : "这次复制已结束，下面是结果。"
        }
        widthClass="w-[min(92vw,440px)]"
      >
        {run && (
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-text-2 truncate text-[12.5px]">
                  {running ? run.title || "正在准备文件…" : "已处理"}
                </span>
                <span className="text-text-2 shrink-0 text-[12px] tabular-nums">
                  {run.done} / {run.total}
                </span>
              </div>
              <SpectrumBar
                percent={run.total > 0 ? (run.done / run.total) * 100 : 0}
                label="书库迁移进度"
                tone="accent"
                className="h-1"
              />
              {!running && (
                <p className="text-text-2 text-[12.5px] leading-relaxed break-words">
                  {run.status === "error"
                    ? (run.error ?? "")
                    : outcome
                      ? describeMigrationOutcome(run.kind, outcome).text
                      : ""}
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2">
              {running ? (
                <GlassButton
                  variant="subtle"
                  onClick={() => {
                    // Only this button asks for the background pill; dismissing
                    // the dialog while running hands off to it as well.
                    setBackground(true);
                    closeForeground();
                  }}
                >
                  后台运行
                </GlassButton>
              ) : (
                <>
                  {hasFailures && (
                    <GlassButton variant="subtle" onClick={openDetails}>
                      <WarningCircle size={13} />
                      查看详情
                    </GlassButton>
                  )}
                  {(cleanupPreview?.cleanable ?? 0) > 0 && (
                    <GlassButton variant="subtle" onClick={openCleanup}>
                      <Trash size={13} />
                      清理书库副本
                    </GlassButton>
                  )}
                  <GlassButton variant="primary" onClick={dismiss}>
                    关闭
                  </GlassButton>
                </>
              )}
            </div>
          </div>
        )}
      </GlassDialog>

      <GlassDialog
        open={detailsOpen && outcome !== null}
        onOpenChange={(next) => {
          if (!next) closeDetails();
        }}
        title={into ? "复制进书库失败详情" : "转为原地读失败详情"}
        description="下列书籍没有复制成功，原文件与已有副本均未改动。"
        widthClass="w-[min(92vw,560px)]"
      >
        <div className="text-text-2 max-h-[52vh] space-y-3 overflow-y-auto text-[12.5px] leading-relaxed">
          {outcome?.missing.length ? (
            <section>
              <p className="text-text-3 mb-1 text-[11px]">
                {into ? "原文件已缺失" : "书库副本已缺失"}（{outcome.missing.length} 本）
              </p>
              <ul className="space-y-0.5">
                {outcome.missing.map((name) => (
                  <li key={name} className="break-all">
                    {name}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {outcome?.failed.length ? (
            <section>
              <p className="text-danger mb-1 text-[11px]">复制失败（{outcome.failed.length} 本）</p>
              <ul className="space-y-0.5">
                {outcome.failed.map((reason) => (
                  <li key={reason} className="break-all">
                    {reason}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
        <div className="flex justify-end pt-4">
          <GlassButton variant="subtle" onClick={closeDetails}>
            关闭
          </GlassButton>
        </div>
      </GlassDialog>
    </>
  );
}
