import { ArrowsLeftRight } from "@phosphor-icons/react";

import { GlassButton } from "@/components/glass/button";
import { GlassDialog } from "@/components/glass/overlay";
import { editionSummary, type Edition } from "@/features/library/migrate";
import { useAnnotations } from "@/hooks/useAnnotations";
import { useBookmarks } from "@/hooks/useBookmarks";

/**
 * The question a re-import has to ask before it is allowed to delete anything.
 *
 * Two editions of one book on the shelf is not a state a reader asked for, and
 * merging them is not reversible — so this is a question, never a decision made
 * for them. Skipping drops the edition this import just added and leaves the
 * original untouched; keeping both costs a duplicate tile, migrating and being
 * wrong costs the highlights.
 */
export function MigrateEditionDialog({
  edition,
  busy = false,
  error = null,
  onMigrate,
  onKeepBoth,
  onSkip,
}: {
  edition: Edition | null;
  busy?: boolean;
  error?: string | null;
  onMigrate: (edition: Edition) => void;
  onKeepBoth: (edition: Edition) => void;
  onSkip: (edition: Edition) => void;
}) {
  const oldId = edition?.from.id ?? null;
  const annotations = useAnnotations(oldId);
  const bookmarks = useBookmarks(oldId);
  if (!edition) return null;

  const count = annotations.data?.length ?? 0;
  const pins = bookmarks.data?.length ?? 0;

  return (
    <GlassDialog
      open
      onOpenChange={(next) => {
        if (!next) onKeepBoth(edition);
      }}
      title="书架上存在同名书籍"
      description="新导入的文件与其中一本同名同作者，但内容不同，已作为独立书籍入库。原书的标注、书签与阅读进度保留在旧版本中；若二者为同一作品的不同版本，可迁移至新导入的版本。"
    >
      <div className="mt-1 space-y-4">
        <div className="glass rounded-2xl p-3">
          <p className="text-text-1 text-sm font-medium">{edition.from.title}</p>
          <p className="text-text-3 mt-1 text-xs">{editionSummary(edition, count)}</p>
        </div>
        <div className="flex items-center gap-2">
          <ArrowsLeftRight size={16} className="text-text-3 shrink-0" />
          <p className="text-text-2 text-xs">
            迁移会将{count > 0 ? ` ${count} 条标注` : "标注"}
            {pins > 0 ? ` 与 ${pins} 个书签` : ""}
            按原文重新定位至新版本，随后移除旧书。新版本中已被改动的段落无法匹配原文，迁移完成后会列出这些条目。
          </p>
        </div>
        <p className="text-text-3 text-xs">
          跳过将撤销本次导入并移除新导入的书籍，原有书籍及其标注、阅读进度保持不变。
        </p>
        {error && <p className="text-danger text-xs">{error}</p>}
        <div className="flex justify-end gap-2">
          <GlassButton variant="ghost" disabled={busy} onClick={() => onSkip(edition)}>
            跳过
          </GlassButton>
          <GlassButton variant="ghost" disabled={busy} onClick={() => onKeepBoth(edition)}>
            两本都留
          </GlassButton>
          <GlassButton variant="primary" disabled={busy} onClick={() => onMigrate(edition)}>
            {busy ? "正在处理…" : "迁移并移除旧的"}
          </GlassButton>
        </div>
      </div>
    </GlassDialog>
  );
}
