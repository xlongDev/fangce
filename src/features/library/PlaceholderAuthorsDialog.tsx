import { GlassButton } from "@/components/glass/button";
import { GlassDialog } from "@/components/glass/overlay";
import { useCleanPlaceholderAuthors, usePlaceholderAuthors } from "@/hooks/useCleanup";
import { isDesktopRuntime } from "@/lib/ipc";

/**
 * 「清理占位作者」：把导入时落成作者行的 Unknown / 未知 / 未知作者 / 绘 以及多
 * 作者列表里的 等 去掉。只清确定是占位的东西；确认前列出受影响的书与改前改后，
 * 一次写入、逐本记操作记录、可撤销。
 */
export function PlaceholderAuthorsDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const report = usePlaceholderAuthors(open);
  const clean = useCleanPlaceholderAuthors();
  const fixes = report.data ?? [];
  const done = clean.data;

  return (
    <GlassDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="清理占位作者"
      description="只去掉确定的占位写法：Unknown、未知、未知作者、绘，以及多作者列表里的「等」。「佚名」与单独一个「等」保留。清理后可撤销。"
      widthClass="w-[min(92vw,560px)]"
      animateSize
    >
      {!isDesktopRuntime ? (
        <p className="text-text-2 py-4 text-[13px] leading-relaxed">
          占位作者清理只在桌面版可用；浏览器版的书存在 IndexedDB 里，没有这张 SQL 表。
        </p>
      ) : report.isPending ? (
        <p className="text-text-2 py-4 text-[13px]">正在扫描书库…</p>
      ) : report.isError ? (
        <p className="text-danger py-4 text-[13px] leading-relaxed">{report.error.message}</p>
      ) : done !== undefined ? (
        <p className="text-text-2 py-4 text-[13px] leading-relaxed">
          已清理 {done} 本。书架已刷新，可在 设置 › 操作记录 里撤销。
        </p>
      ) : fixes.length === 0 ? (
        <p className="text-text-2 py-4 text-[13px] leading-relaxed">没有找到占位作者。</p>
      ) : (
        <>
          <p className="text-text-3 mb-2 text-xs">共 {fixes.length} 本，确认后一次写入。</p>
          <ul className="max-h-[55vh] space-y-2 overflow-y-auto pr-1">
            {fixes.map((fix) => (
              <li key={fix.bookId} className="glass rounded-md px-3 py-2">
                <p className="text-text-1 truncate text-[13px] font-medium" title={fix.title}>
                  {fix.title}
                </p>
                <p className="text-text-3 mt-1 text-xs leading-relaxed break-words">
                  <span className="line-through opacity-70">{fix.before.join(" / ")}</span>
                  <span className="mx-1.5">→</span>
                  <span className="text-text-2">
                    {fix.after.length > 0 ? fix.after.join(" / ") : "（无作者）"}
                  </span>
                </p>
              </li>
            ))}
          </ul>
          {clean.isError && (
            <p className="text-danger mt-3 text-xs leading-relaxed">{clean.error.message}</p>
          )}
        </>
      )}

      <div className="mt-4 flex justify-end gap-2">
        {fixes.length > 0 && done === undefined && (
          <GlassButton
            variant="primary"
            disabled={clean.isPending || report.isPending}
            onClick={() => clean.mutate()}
          >
            {clean.isPending ? "清理中…" : `清理 ${fixes.length} 本`}
          </GlassButton>
        )}
        <GlassButton variant="subtle" onClick={onClose}>
          {done !== undefined ? "完成" : "取消"}
        </GlassButton>
      </div>
    </GlassDialog>
  );
}
