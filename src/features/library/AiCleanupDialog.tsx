import { useState } from "react";

import { SpectrumBar } from "@/components/common/SpectrumBar";
import { GlassButton } from "@/components/glass/button";
import { GlassDialog } from "@/components/glass/overlay";
import { BookMetaDialog } from "@/features/library/BookMetaDialog";
import { useApplyCleanup } from "@/hooks/useCleanup";
import { useUpdateBook } from "@/hooks/useLibrary";
import { useBook } from "@/hooks/useReader";
import { isDesktopRuntime } from "@/lib/ipc";
import { useCleanupRun } from "@/stores/cleanupRun";
import { showToast } from "@/stores/toasts";
import type { CleanupApply, CleanupSuggestion } from "@/types/ipc";

/** 这一行两个字段的勾选态；没记过的行按默认：作者勾、标题不勾。 */
interface Pick {
  title: boolean;
  authors: boolean;
}

/** 每本书进提示词 + 模型回结果的粗略上界（只送 id 与书名，比 AI 标签轻）。
 *  一个上界而不是精确值，实际开销只会更低；用来让读者在确认前心里有数。 */
const TOKENS_PER_BOOK = 120;
/** 与后端 `cleanup::BATCH` / `cleanup::RUN_LIMIT` 一致，只用于确认屏的说明文字。 */
const BATCH = 20;
const RUN_LIMIT = 60;

function tokenEstimate(books: number): string {
  const total = books * TOKENS_PER_BOOK;
  return total >= 1000 ? `${(total / 1000).toFixed(1)}k tokens` : `${total} tokens`;
}

function titleChanged(row: CleanupSuggestion): boolean {
  return row.cleanTitle !== "" && row.cleanTitle !== row.title;
}

function defaultPick(row: CleanupSuggestion): Pick {
  return { title: false, authors: row.authors.length > 0 };
}

/** 表头那种三态勾选：全选 / 全不选 / 部分。 */
function BulkCheck({
  label,
  all,
  some,
  onToggle,
}: {
  label: string;
  all: boolean;
  some: boolean;
  onToggle: () => void;
}) {
  return (
    <label className="text-text-2 flex cursor-pointer items-center gap-1.5 text-xs select-none">
      <input
        type="checkbox"
        className="glass-checkbox h-4 w-4 rounded"
        checked={all}
        ref={(el) => {
          if (el) el.indeterminate = some && !all;
        }}
        onChange={onToggle}
      />
      {label}
    </label>
  );
}

/**
 * AI 整理书籍信息：模型从脏书名里拆出干净书名与作者，读者逐条确认。
 *
 * 只处理还没有作者的书（后端再挡一次）；标题默认不勾选。生成循环住在
 * `stores/cleanupRun`，关掉窗口也照跑，进度与「审阅」入口交给右下角通知条。
 * 写库走 `ai.cleanApply` → `update_metadata` + `ops::record_before`，来源记为
 * `ai`，可撤销。
 */
export function AiCleanupDialog() {
  const open = useCleanupRun((s) => s.sheetOpen);
  const running = useCleanupRun((s) => s.running);
  const cancelled = useCleanupRun((s) => s.cancelled);
  const done = useCleanupRun((s) => s.done);
  const total = useCleanupRun((s) => s.total);
  const failed = useCleanupRun((s) => s.failed);
  const error = useCleanupRun((s) => s.error);
  const rows = useCleanupRun((s) => s.rows);
  const ids = useCleanupRun((s) => s.ids);
  const started = useCleanupRun((s) => s.started);
  const runId = useCleanupRun((s) => s.runId);
  const closeSheet = useCleanupRun((s) => s.closeSheet);
  const start = useCleanupRun((s) => s.start);
  const cancel = useCleanupRun((s) => s.cancel);
  const apply = useApplyCleanup();

  const [picked, setPicked] = useState<Record<string, Pick>>({});
  const [seenRun, setSeenRun] = useState(runId);
  /** 正在用「在线补全」打开编辑信息的那一行。 */
  const [lookup, setLookup] = useState<{ bookId: string; suggestion: CleanupSuggestion } | null>(
    null,
  );
  // 新一轮开始（或重试）时清掉上一轮的勾选。渲染期对齐，effect 里同步 setState 会多一轮。
  if (runId !== seenRun) {
    setSeenRun(runId);
    setPicked({});
  }

  const pickOf = (row: CleanupSuggestion): Pick => picked[row.bookId] ?? defaultPick(row);
  const setPick = (bookId: string, patch: Partial<Pick>) =>
    setPicked((prev) => {
      const row = rows.find((item) => item.bookId === bookId);
      const base = prev[bookId] ?? (row ? defaultPick(row) : { title: false, authors: false });
      return { ...prev, [bookId]: { ...base, ...patch } };
    });

  const titleRows = rows.filter(titleChanged);
  const authorRows = rows.filter((row) => row.authors.length > 0);
  const titleAll = titleRows.length > 0 && titleRows.every((row) => pickOf(row).title);
  const titleSome = titleRows.some((row) => pickOf(row).title);
  const authorsAll = authorRows.length > 0 && authorRows.every((row) => pickOf(row).authors);
  const authorsSome = authorRows.some((row) => pickOf(row).authors);

  /** 一键把某一列的全部可勾行设为同一个值。 */
  const setAll = (field: "title" | "authors", list: CleanupSuggestion[], value: boolean) =>
    setPicked((prev) => {
      const next = { ...prev };
      for (const row of list) {
        const base = prev[row.bookId] ?? defaultPick(row);
        next[row.bookId] = { ...base, [field]: value };
      }
      return next;
    });

  const items: CleanupApply[] = rows.flatMap((row) => {
    const pick = pickOf(row);
    const title = pick.title && titleChanged(row) ? row.cleanTitle : null;
    const authors = pick.authors && row.authors.length > 0 ? row.authors : null;
    if (title === null && authors === null) return [];
    return [{ bookId: row.bookId, title, authors }];
  });

  const submit = () => {
    if (items.length === 0) return;
    void apply.mutateAsync(items).then(
      (count) => {
        // 写进库了，这一轮的建议已经用完：收起对话框与胶囊，结果用 toast 交代。
        useCleanupRun.getState().dismiss();
        showToast("success", `已写入 ${count} 本，可在 设置 › 操作记录 里撤销`);
      },
      () => {},
    );
  };

  const empty = !running && rows.length === 0;
  /** 二次确认屏：选完书刚点进来，一次模型请求都还没发。 */
  const confirm = empty && !started && !error;
  const chunkTotal = Math.max(1, Math.ceil(ids.length / RUN_LIMIT));

  return (
    <>
      <GlassDialog
        open={open}
        onOpenChange={(next) => {
          if (!next) closeSheet();
        }}
        title="AI 整理书籍信息"
        description="从书名里拆出干净书名与作者。只处理还没有作者的书；模型只做拆分，看不出来就留空。写库前逐条确认，结果可在 设置 › 操作记录 里撤销。"
        widthClass="w-[min(94vw,640px)]"
        animateSize
      >
        {!isDesktopRuntime ? (
          <p className="text-text-2 py-4 text-[13px] leading-relaxed">AI 整理只在桌面版可用。</p>
        ) : running ? (
          <div className="py-1">
            <p className="text-text-2 text-[12.5px]">
              正在整理 · 第 {Math.min(done + 1, total)}/{total} 批 · 已收集 {rows.length} 本
            </p>
            <SpectrumBar
              percent={total > 0 ? (done / total) * 100 : 0}
              label="整理信息进度"
              className="mt-2 h-1.5"
            />
            <p className="text-text-3 mt-1.5 text-[11.5px] leading-relaxed">
              全程不写入。中途停止会保留已生成的建议；关掉窗口也会继续在后台整理，进度见右下角。
            </p>
            <div className="mt-2 flex items-center gap-2">
              <GlassButton size="sm" variant="subtle" live disabled={cancelled} onClick={cancel}>
                {cancelled ? "停止中" : "停止"}
              </GlassButton>
            </div>
          </div>
        ) : confirm ? (
          <div className="space-y-3 py-2">
            <dl className="border-hairline divide-hairline divide-y rounded-md border px-3">
              <div className="flex items-baseline justify-between gap-4 py-2">
                <dt className="text-text-3 shrink-0 text-[12px]">处理范围</dt>
                <dd className="text-text-1 text-[13px] tabular-nums">
                  选中 {ids.length} 本 · 仅无作者书籍
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-4 py-2">
                <dt className="text-text-3 shrink-0 text-[12px]">分批策略</dt>
                <dd className="text-text-1 text-right text-[12px] tabular-nums">
                  {chunkTotal} 批 · 每批至多 {RUN_LIMIT} 本 · 每 {BATCH} 本一次请求
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-4 py-2">
                <dt className="text-text-3 shrink-0 text-[12px]">模型开销</dt>
                <dd className="text-text-1 text-[12px] tabular-nums">
                  最多约 {tokenEstimate(ids.length)}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-4 py-2">
                <dt className="text-text-3 shrink-0 text-[12px]">写入方式</dt>
                <dd className="text-text-1 text-right text-[12px]">只出建议，逐条确认后写入</dd>
              </div>
              <div className="flex items-baseline justify-between gap-4 py-2">
                <dt className="text-text-3 shrink-0 text-[12px]">中断</dt>
                <dd className="text-text-1 text-right text-[12px]">可随时停止，已生成建议保留</dd>
              </div>
            </dl>
            <p className="text-text-3 text-[11.5px] leading-relaxed">
              模型只依据书名拆分书名与作者，看不出来就留空；已有作者的书自动跳过，实际开销通常低于上表估计。
              后台运行可关窗继续，进度与「审阅」入口在右下角。
            </p>
          </div>
        ) : empty && error ? (
          <p className="text-danger py-4 text-[13px] leading-relaxed">{error}</p>
        ) : empty ? (
          <p className="text-text-2 py-4 text-[13px] leading-relaxed">
            {started ? "待确认的建议都处理完了。" : "模型没有给出可用的整理建议。"}
          </p>
        ) : (
          <>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <p className="text-text-3 text-xs">
                共 {rows.length} 条建议
                {failed > 0 && `；${failed} 批没有答上来`}。标题默认不改，勾选才会替换。
              </p>
              <div className="flex items-center gap-3">
                {titleRows.length > 0 && (
                  <BulkCheck
                    label="书名"
                    all={titleAll}
                    some={titleSome}
                    onToggle={() => setAll("title", titleRows, !titleAll)}
                  />
                )}
                {authorRows.length > 0 && (
                  <BulkCheck
                    label="作者"
                    all={authorsAll}
                    some={authorsSome}
                    onToggle={() => setAll("authors", authorRows, !authorsAll)}
                  />
                )}
              </div>
            </div>
            <ul className="max-h-[52vh] space-y-2 overflow-y-auto pr-1">
              {rows.map((row) => {
                const pick = pickOf(row);
                return (
                  <li
                    key={row.bookId}
                    className="glass-row-highlight rounded-xl border px-3 py-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="text-text-3 min-w-0 text-xs leading-relaxed break-words">
                        {row.title}
                      </p>
                      {isDesktopRuntime && (
                        <button
                          type="button"
                          onClick={() => setLookup({ bookId: row.bookId, suggestion: row })}
                          title="打开书籍信息，用整理后的书名查豆瓣 / NeoDB，补出版社、简介、封面"
                          className="press focus-visible:focus-ring text-text-2 hover:text-text-1 shrink-0 rounded-md px-1.5 py-0.5 text-[11px]"
                        >
                          在线补全
                        </button>
                      )}
                    </div>
                    <div className="mt-1.5 space-y-1">
                      {titleChanged(row) && (
                        <label className="flex items-start gap-2 text-[13px] leading-relaxed">
                          <input
                            type="checkbox"
                            className="glass-checkbox mt-1 h-4 w-4 shrink-0 rounded"
                            checked={pick.title}
                            onChange={(event) =>
                              setPick(row.bookId, { title: event.target.checked })
                            }
                          />
                          <span className="text-text-2 min-w-0 break-words">
                            <span className="text-text-3">书名 </span>
                            {row.cleanTitle}
                          </span>
                        </label>
                      )}
                      {row.authors.length > 0 && (
                        <label className="flex items-start gap-2 text-[13px] leading-relaxed">
                          <input
                            type="checkbox"
                            className="glass-checkbox mt-1 h-4 w-4 shrink-0 rounded"
                            checked={pick.authors}
                            onChange={(event) =>
                              setPick(row.bookId, { authors: event.target.checked })
                            }
                          />
                          <span className="text-text-2 min-w-0 break-words">
                            <span className="text-text-3">作者 </span>
                            {row.authors.join(" / ")}
                          </span>
                        </label>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {apply.isError && (
              <p className="text-danger mt-3 text-xs leading-relaxed">{apply.error.message}</p>
            )}
          </>
        )}

        <div className="mt-4 flex justify-end gap-2">
          {confirm && isDesktopRuntime && (
            <>
              <GlassButton variant="primary" disabled={ids.length === 0} onClick={() => start(ids)}>
                开始整理
              </GlassButton>
              <GlassButton
                variant="subtle"
                disabled={ids.length === 0}
                onClick={() => start(ids, { background: true })}
              >
                后台运行
              </GlassButton>
            </>
          )}
          {empty && !confirm && error && isDesktopRuntime && (
            <GlassButton variant="primary" disabled={ids.length === 0} onClick={() => start(ids)}>
              重试
            </GlassButton>
          )}
          {!running && rows.length > 0 && (
            <GlassButton
              variant="primary"
              disabled={apply.isPending || items.length === 0}
              onClick={submit}
            >
              {apply.isPending ? "写入中…" : `写入 ${items.length} 本`}
            </GlassButton>
          )}
          <GlassButton variant="subtle" onClick={closeSheet}>
            {!running && started && rows.length === 0 && !error ? "关闭" : "取消"}
          </GlassButton>
        </div>
      </GlassDialog>
      {lookup && <CleanupLookup target={lookup} onClose={() => setLookup(null)} />}
    </>
  );
}

/**
 * 「在线补全」：用整理后的干净书名/作者/副标题预填编辑信息表单，让读者直接点
 * 查豆瓣 / 查 NeoDB 拿目录数据（出版社、简介、封面等）。保存走现有
 * `book_update`（ui 来源、可撤销），成功后把这一行从建议列表里移除。
 */
function CleanupLookup({
  target,
  onClose,
}: {
  target: { bookId: string; suggestion: CleanupSuggestion };
  onClose: () => void;
}) {
  const book = useBook(target.bookId);
  const updateBook = useUpdateBook();
  if (!book.data) return null;
  const current = book.data;
  return (
    <BookMetaDialog
      book={current}
      initial={{
        title: target.suggestion.cleanTitle || undefined,
        subtitle: target.suggestion.subtitle || undefined,
        authors: target.suggestion.authors.length > 0 ? target.suggestion.authors : undefined,
      }}
      busy={updateBook.isPending}
      onCancel={() => {
        updateBook.reset();
        onClose();
      }}
      onSave={(patch, coverUrl, coverPath) =>
        updateBook.mutate(
          { id: current.id, patch, coverUrl, coverPath },
          {
            onSuccess: () => {
              useCleanupRun.getState().drop(target.bookId);
              onClose();
            },
          },
        )
      }
    />
  );
}
