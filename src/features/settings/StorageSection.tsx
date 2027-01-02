import { ArrowsClockwise, CaretDown, CaretRight, HardDrives, Trash } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { GlassButton } from "@/components/glass/button";
import { GlassDialog } from "@/components/glass/overlay";
import { QueryError } from "@/components/common/QueryError";
import { formatBytes } from "@/features/library/format";
import { useStorage } from "@/hooks/useLibrary";
import { ipc, isDesktopRuntime } from "@/lib/ipc";
import { showToast } from "@/stores/toasts";
import { useLibraryCleanup } from "@/stores/libraryCleanup";
import { useSettings } from "@/stores/settings";
import { displayTitle } from "@/lib/title";
import { SettingsGroup } from "@/features/settings/section";
import type { StorageFormat, StorageSummary, StorageTopBook } from "@/types/ipc";

/**
 * Whole-library footprint, as a settings section: how much disk the shelf
 * actually uses, and what it is made of. One total up top, three contributing
 * parts beneath it, then the format split and the few books taking the most
 * room.
 *
 * It lives here rather than on the stats page because it answers a different
 * question: stats are about reading behaviour, this is library state plus the
 * maintenance actions that follow from it (cover cleanup, chapter strip,
 * rebuild) — the same cluster as backup and export.
 *
 * The three parts are measured independently (source files, cover images, the
 * SQLite database) and the total is their sum — so the numbers always agree.
 * The database is one file for the *whole* library; it is never apportioned to
 * individual books, which is why it only appears in this library-wide view.
 */

const FORMAT_LABELS: Record<string, string> = {
  epub: "EPUB",
  pdf: "PDF",
  mobi: "MOBI",
  azw: "AZW",
  azw3: "AZW3",
  prc: "PRC",
  fb2: "FB2",
  cbz: "CBZ",
  markdown: "MD",
  txt: "TXT",
};

function formatLabel(format: string): string {
  return FORMAT_LABELS[format] ?? format.toUpperCase();
}

/** One of the three contributing parts, as a labelled share of the whole.
 *  A part may carry a click action (补充封面 opens the cover manager). */
function Part({
  label,
  bytes,
  total,
  color,
  hint,
  onClick,
}: {
  label: string;
  bytes: number;
  total: number;
  color: string;
  hint?: string;
  onClick?: () => void;
}) {
  const percent = total > 0 ? Math.round((bytes / total) * 100) : 0;
  const inner = (
    <>
      <div className="flex items-center gap-1.5">
        <span className="h-2 w-2 shrink-0 rounded-[2px]" style={{ background: color }} />
        <span className="text-text-3 text-[11px]">{label}</span>
      </div>
      <p className="text-text-1 mt-1 text-sm font-medium tabular-nums">{formatBytes(bytes)}</p>
      <p className="text-text-3 mt-0.5 text-[11px] tabular-nums">{percent}%</p>
      {hint && <p className="text-accent mt-0.5 text-[10px]">{hint}</p>}
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title="打开封面管理"
        className="focus-visible:focus-ring hover:bg-text-1/8 glass group -mx-0.5 min-w-0 cursor-pointer rounded-lg px-3 py-2.5 text-left transition-colors"
      >
        {inner}
      </button>
    );
  }
  return <div className="glass min-w-0 rounded-lg px-3 py-2.5">{inner}</div>;
}

function FormatRow({
  row,
  max,
  onFilter,
}: {
  row: StorageFormat;
  max: number;
  onFilter: (format: string) => void;
}) {
  const width = max > 0 ? Math.max(2, Math.round((row.bytes / max) * 100)) : 0;
  return (
    <button
      type="button"
      onClick={() => onFilter(row.format)}
      title={`在书架上只看 ${formatLabel(row.format)}`}
      className="focus-visible:focus-ring hover:bg-text-1/8 group -mx-1.5 flex w-[calc(100%+0.75rem)] items-center gap-2.5 rounded-lg px-1.5 py-0.5 text-left transition-colors"
    >
      <div className="text-text-3 w-11 shrink-0">
        <p className="text-[11px]">{formatLabel(row.format)}</p>
        <p className="text-text-3/70 mt-0.5 text-[10px] tabular-nums">{row.count} 本</p>
      </div>
      <div className="bg-surface-2 h-1.5 min-w-0 flex-1 overflow-hidden rounded-full">
        <div className="bg-accent h-full rounded-full" style={{ width: `${width}%` }} />
      </div>
      <span className="text-text-2 w-16 shrink-0 text-right text-[11px] tabular-nums">
        {formatBytes(row.bytes)}
      </span>
      <CaretRight
        size={11}
        weight="bold"
        className="text-text-3/60 group-hover:text-text-1 shrink-0 transition-colors"
      />
    </button>
  );
}

export function StorageSection() {
  const navigate = useNavigate();
  const setShelfView = useSettings((s) => s.setShelfView);
  // The two measurements below walk the whole library (the footprint report
  // reads gigabytes of chapter text), so hold both until the entrance
  // animation has settled — the skeleton holds the layout in the meantime.
  const [measure, setMeasure] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setMeasure(true);
      if (isDesktopRuntime) void useLibraryCleanup.getState().inspect();
    }, 600);
    return () => window.clearTimeout(timer);
  }, []);
  const { data, error, refetch } = useStorage(measure);

  /** From the footprint card, find the book on the shelf rather than open it.
   *  The shelf's own search is the locator: hand it the full stored title (not
   *  the truncated label) and clear any tag narrowing that would hide the book.
   *  That reuses the existing query path and leaves the reader's other shelf
   *  preferences alone. */
  const locateBook = (title: string) => {
    setShelfView("all", { search: title, tag: null });
    navigate("/");
  };

  /** 从占用卡片点「最占空间」：到书架按文件大小降序看全部书，而不是只把
   *  Top N 摊在这里。清掉 search / tag，免得上一次的定位或标签筛选把书藏了。 */
  const sortBySize = () => {
    setShelfView("all", { sort: "sizeDesc", descending: true, search: "", tag: null });
    navigate("/");
  };

  /** 点某个格式：书架按该格式筛选。格式是「当下这一眼」的筛选而非偏好，
   *  走一次性 location.state，不写进持久化的 shelfViews（那是搜索/排序的家）。
   *  但要清掉视图里残留的 search/tag —— 那是 locateBook 留下的，叠加成
   *  「搜这个书名又只看这个格式」会把人领到一片空白。排序则保留读者的偏好。 */
  const filterByFormat = (format: string) => {
    setShelfView("all", { search: "", tag: null });
    navigate("/", { state: { shelfFormat: format } });
  };

  /** 从「补充封面」进独立的封面管理页。 */
  const openCovers = () => navigate("/covers");

  return (
    <SettingsGroup
      id="storage"
      icon={HardDrives}
      title="书架占用"
      description="书籍文件、补充封面与数据库占用的磁盘空间。数据库为全库共用，不分摊到单本。"
    >
      {error ? (
        <QueryError
          error={error}
          onRetry={() => void refetch()}
          icon={<HardDrives size={24} />}
          title="占用统计读不出来"
          description="这次没有量出书架占用，重试一次就好。"
        />
      ) : data ? (
        <StorageBody
          data={data}
          onLocateBook={locateBook}
          onSortBySize={sortBySize}
          onFilterByFormat={filterByFormat}
          onOpenCovers={openCovers}
        />
      ) : (
        // First load: the measurement walks every file on disk, so show
        // a skeleton instead of a zeroed report that reads as real data.
        <div className="space-y-3.5 px-5 py-4" aria-hidden>
          <div className="skeleton h-9 w-32 rounded-lg" />
          <div className="flex gap-1.5">
            <div className="skeleton h-2 flex-1 rounded-full" />
            <div className="skeleton h-2 flex-1 rounded-full" />
            <div className="skeleton h-2 flex-1 rounded-full" />
          </div>
          <div className="grid grid-cols-3 gap-2.5">
            <div className="skeleton h-[72px] rounded-lg" />
            <div className="skeleton h-[72px] rounded-lg" />
            <div className="skeleton h-[72px] rounded-lg" />
          </div>
          <p className="text-text-3 text-[11px]">正在逐个测量书库文件，大库要等一会儿…</p>
        </div>
      )}
    </SettingsGroup>
  );
}

function StorageBody({
  data,
  onLocateBook,
  onSortBySize,
  onFilterByFormat,
  onOpenCovers,
}: {
  data: StorageSummary;
  onLocateBook: (title: string) => void;
  onSortBySize: () => void;
  onFilterByFormat: (format: string) => void;
  onOpenCovers: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [stripOpen, setStripOpen] = useState(false);
  const [stripping, setStripping] = useState(false);
  const [rebuilding, setRebuilding] = useState<{
    done: number;
    total: number;
    failed: number;
  } | null>(null);
  const cancelRef = useRef(false);
  const queryClient = useQueryClient();
  const cleanupPreview = useLibraryCleanup((s) => s.preview);
  const openCleanup = useLibraryCleanup((s) => s.openConfirm);
  const derivedBytes = (data?.chapterBytes ?? 0) + (data?.ngramBytes ?? 0);

  const startStrip = async () => {
    setStripping(true);
    try {
      await ipc.systemStripChapters();
      await queryClient.invalidateQueries({ queryKey: ["books", "storage"] });
      setStripOpen(false);
      showToast("success", `已精简数据库，释放约 ${formatBytes(derivedBytes)}`);
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setStripping(false);
    }
  };

  const startRebuild = async () => {
    try {
      const ids = await ipc.systemStrippedBooks();
      if (ids.length === 0) {
        await queryClient.invalidateQueries({ queryKey: ["books", "storage"] });
        return;
      }
      cancelRef.current = false;
      let done = 0;
      let failed = 0;
      setRebuilding({ done: 0, total: ids.length, failed: 0 });
      // Sequential on purpose: one full decode at a time, and 停止 takes effect
      // between books instead of leaving a thousand in-flight extracts.
      await ids.reduce(async (previous, id) => {
        await previous;
        if (cancelRef.current) return;
        try {
          await ipc.systemRebuildChapter(id);
        } catch {
          failed += 1;
        }
        done += 1;
        setRebuilding({ done, total: ids.length, failed });
      }, Promise.resolve());
      await queryClient.invalidateQueries({ queryKey: ["books", "storage"] });
      const stopped = cancelRef.current;
      showToast(
        failed > 0 || stopped ? "error" : "success",
        `${stopped ? "已停止" : "已重建"} ${done} / ${ids.length} 本${
          failed > 0 ? `，${failed} 本原文件缺失或无法解析` : ""
        }`,
      );
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setRebuilding(null);
    }
  };
  const total = data?.totalBytes ?? 0;
  const orphans = data?.orphanCoversCount ?? 0;
  const parts: {
    label: string;
    bytes: number;
    color: string;
    hint?: string;
    onClick?: () => void;
  }[] = [
    { label: "书籍文件", bytes: data?.booksBytes ?? 0, color: "var(--color-accent)" },
    {
      label: "补充封面",
      bytes: data?.coversBytes ?? 0,
      color: "#1D9E75",
      hint: orphans > 0 ? `发现 ${orphans} 张无主封面 ›` : undefined,
      onClick: onOpenCovers,
    },
    { label: "数据库", bytes: data?.databaseBytes ?? 0, color: "#BA7517" },
  ];
  const byFormat = data?.byFormat ?? [];
  const maxFormat = byFormat.reduce((max, row) => Math.max(max, row.bytes), 0);
  const topBooks = data?.topBooks ?? [];

  // Blocks, not a nested panel: the group card provides the frame and its
  // `divide-y` the rhythm, so each segment is one padded child.
  return (
    <>
      <div className="px-5 py-4">
        <p className="text-text-1 text-3xl font-medium tabular-nums">{formatBytes(total)}</p>

        <div className="mb-4 flex gap-1.5">
          {parts.map((part) => (
            <div
              key={part.label}
              className="h-2 overflow-hidden rounded-full"
              style={{ flex: total > 0 ? part.bytes : 1, background: "var(--color-surface-2)" }}
              title={`${part.label} ${formatBytes(part.bytes)}`}
            >
              <div className="h-full w-full rounded-full" style={{ background: part.color }} />
            </div>
          ))}
        </div>

        <div className="grid grid-cols-3 gap-2.5">
          {parts.map((part) => (
            <Part key={part.label} {...part} total={total} />
          ))}
        </div>

        {isDesktopRuntime && derivedBytes > 0 && (
          <p className="text-text-3 mt-3 text-[11px] leading-relaxed">
            数据库明细：章节正文 {formatBytes(data?.chapterBytes ?? 0)} · 搜索索引{" "}
            {formatBytes(data?.ngramBytes ?? 0)} · 其余{" "}
            {formatBytes(
              Math.max(
                0,
                (data?.databaseBytes ?? 0) - (data?.chapterBytes ?? 0) - (data?.ngramBytes ?? 0),
              ),
            )}
          </p>
        )}
      </div>

      {byFormat.length > 0 && (
        <div className="px-5 py-4">
          <h3 className="text-text-1 mb-2.5 text-xs font-medium">按格式</h3>
          <div className="space-y-2">
            {byFormat.map((row) => (
              <FormatRow key={row.format} row={row} max={maxFormat} onFilter={onFilterByFormat} />
            ))}
          </div>
        </div>
      )}

      {topBooks.length > 0 && (
        <div className="px-5 py-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={onSortBySize}
              title="在书架上按文件大小查看全部书籍"
              className="focus-visible:focus-ring hover:bg-text-1/8 group -mx-1 flex min-w-0 items-center gap-1 rounded px-1 text-left transition-colors"
            >
              <span className="text-text-1 text-xs font-medium">最占空间</span>
              <CaretRight
                size={12}
                weight="bold"
                className="text-text-3 group-hover:text-text-1 transition-colors"
              />
            </button>
            {topBooks.length > 5 && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
                aria-label={expanded ? "收起" : "展开前 10 名"}
                title={expanded ? "收起" : "展开前 10 名"}
                className="text-text-3 hover:text-text-1 focus-visible:focus-ring -mr-1 shrink-0 rounded p-1 transition-colors"
              >
                <motion.span
                  className="flex"
                  animate={{ rotate: expanded ? 180 : 0 }}
                  transition={{ duration: 0.2 }}
                >
                  <CaretDown size={13} weight="bold" />
                </motion.span>
              </button>
            )}
          </div>
          <ul className="flex flex-col gap-1.5">
            {topBooks.slice(0, 5).map((book, index) => (
              <li key={book.id}>
                <TopBookRow book={book} index={index} onLocate={onLocateBook} />
              </li>
            ))}
            <AnimatePresence initial={false}>
              {expanded &&
                topBooks.slice(5).map((book, index) => (
                  <motion.li
                    key={book.id}
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: "auto", opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.2 }}
                    className="overflow-hidden"
                  >
                    <TopBookRow book={book} index={index + 5} onLocate={onLocateBook} />
                  </motion.li>
                ))}
            </AnimatePresence>
          </ul>
        </div>
      )}
      {isDesktopRuntime && (cleanupPreview?.cleanable ?? 0) > 0 && (
        <div className="flex items-center justify-between gap-3 px-5 py-3.5">
          <p className="text-text-3 text-[11px] leading-snug">
            原地读的书仍保留书库副本，校验外置文件后可清理。
          </p>
          <GlassButton size="sm" variant="subtle" onClick={openCleanup}>
            <Trash size={12} />
            清理书库副本（{cleanupPreview!.cleanable}）
          </GlassButton>
        </div>
      )}
      {isDesktopRuntime && (
        <div className="flex items-center justify-between gap-3 px-5 py-3.5">
          {rebuilding ? (
            <>
              <p className="text-text-3 text-[11px] leading-snug">
                正在重建正文索引：{rebuilding.done} / {rebuilding.total} 本
                {rebuilding.failed > 0 && `（${rebuilding.failed} 本失败）`}
              </p>
              <GlassButton size="sm" variant="subtle" onClick={() => (cancelRef.current = true)}>
                停止
              </GlassButton>
            </>
          ) : (data?.strippedBooks ?? 0) > 0 ? (
            <>
              <p className="text-text-3 text-[11px] leading-snug">
                已精简 {data!.strippedBooks} 本的正文索引；打开单本会自动重建，全书检索需先重建。
              </p>
              <GlassButton size="sm" variant="subtle" onClick={() => void startRebuild()}>
                <ArrowsClockwise size={12} />
                重建正文索引
              </GlassButton>
            </>
          ) : derivedBytes > 0 ? (
            <>
              <p className="text-text-3 text-[11px] leading-snug">
                章节正文与搜索索引可随时清除，释放内置盘空间；书目、笔记与进度不动。
              </p>
              <GlassButton size="sm" variant="subtle" onClick={() => setStripOpen(true)}>
                <Trash size={12} />
                精简数据库
              </GlassButton>
            </>
          ) : null}
        </div>
      )}

      <GlassDialog
        open={stripOpen}
        onOpenChange={(open) => {
          if (!open && !stripping) setStripOpen(false);
        }}
        title="精简数据库？"
        description={`将清空约 ${formatBytes(derivedBytes)} 的章节正文与全文检索索引并回收数据库空间；书目、封面、标注、笔记与阅读进度都会保留。`}
        widthClass="w-[min(92vw,440px)]"
      >
        <div className="text-text-2 space-y-2 text-xs leading-relaxed">
          <p>
            此后打开单本书、单本检索、朗读或 AI
            功能会自动从原文件重建该本；全书检索需先点「重建正文索引」。
          </p>
          <p>原地读的书若外置盘未挂载，则暂时无法重建，请先接上磁盘。</p>
        </div>
        <div className="flex justify-end gap-2 pt-4">
          <GlassButton variant="subtle" onClick={() => setStripOpen(false)} disabled={stripping}>
            取消
          </GlassButton>
          <GlassButton
            variant="ghost"
            className="text-danger"
            onClick={() => void startStrip()}
            disabled={stripping}
          >
            {stripping ? "正在精简…" : "精简并释放空间"}
          </GlassButton>
        </div>
      </GlassDialog>
    </>
  );
}

/** One ranked book in the 最占空间 list — shared by the fixed five and the
 *  animated extra five so their rows stay identical. */
function TopBookRow({
  book,
  index,
  onLocate,
}: {
  book: StorageTopBook;
  index: number;
  onLocate: (title: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onLocate(book.title)}
      title={`在书架上找到《${book.title}》`}
      className="text-text-2 hover:bg-text-1/8 hover:text-text-1 focus-visible:focus-ring group -mx-1 flex w-[calc(100%+0.5rem)] items-center gap-2 rounded px-1 text-left text-[11px] transition-colors"
    >
      <span className="text-text-3 w-4 shrink-0 tabular-nums">{index + 1}</span>
      <span className="min-w-0 flex-1 truncate">{displayTitle(book.title)}</span>
      <span className="shrink-0 tabular-nums">{formatBytes(book.fileSize)}</span>
      <CaretRight
        size={11}
        weight="bold"
        className="text-text-3/60 group-hover:text-text-1 shrink-0 transition-colors"
      />
    </button>
  );
}
