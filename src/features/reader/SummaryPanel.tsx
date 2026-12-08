import { useState } from "react";

import { AiErrorCard } from "@/components/common/AiErrorCard";
import { LiveHalo } from "@/components/glass/button";
import { AiSpeechButton } from "@/components/common/AiSpeechButton";
import { AiSpeechText } from "@/components/common/AiSpeechText";
import { useAiChat } from "@/hooks/useAi";
import { useBook, useReaderReindex } from "@/hooks/useReader";
import { useChapterSummaries, useSummaryBuild } from "@/hooks/useSummary";
import { cn } from "@/lib/cn";
import { isDesktopRuntime } from "@/lib/ipc";

/**
 * The chapter-summary drawer: the whole outline, with a paragraph for each
 * chapter the reader has chosen to summarise.
 *
 * It is deliberately not automatic — every chapter is a model call, so nothing
 * is generated until the reader presses 补齐. All chapters are listed because
 * the outline is already visible in the reader: hiding rows past the current
 * position only made a freshly imported book look empty. The reader position
 * still bounds 前情提要 and 续读简报, which are the two places actual plot is
 * put into words.
 */
export function SummaryPanel({
  bookId,
  currentIdx,
  onJump,
  onReindexed,
}: {
  bookId: string;
  /** The reader's position, inclusive. */
  currentIdx: number;
  onJump: (idx: number) => void;
  /** Reindexing renumbered every chapter: the reader must leave the old index. */
  onReindexed?: (count: number) => void;
}) {
  const list = useChapterSummaries(bookId);
  const { build, progress } = useSummaryBuild(bookId);
  const book = useBook(bookId);
  const reindex = useReaderReindex(bookId, onReindexed);
  // One hook for both manual artifacts: they share a stream, so only the last
  // thing asked for can be on screen — no need for two independent results.
  const ai = useAiChat();
  const [kind, setKind] = useState<"recap" | "brief">("recap");
  const speechId =
    kind === "brief" ? `brief:manual:${bookId}:${currentIdx}` : `recap:${bookId}:${currentIdx}`;

  if (list.isPending) {
    // Every panel roots in its own scroller: the drawer measures the first
    // `.overflow-y-auto` inside it to prove nothing spills sideways, and a bare
    // paragraph has none.
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <p className="text-text-3 text-[13px]">正在加载…</p>
      </div>
    );
  }

  const rows = list.data ?? [];
  const ready = rows.filter((row) => row.summary !== "").length;
  // Three states, not two. A row with a timestamp and no text is a chapter the
  // backend decided has nothing to summarise — a cover, a copyright page — and
  // offering to 补齐 it would be a button that never finishes.
  const textless = rows.filter((row) => row.summary === "" && row.createdAt > 0).length;
  const missing = rows.filter((row) => row.summary === "" && row.createdAt === 0).length;
  const building = build.isPending;

  if (rows.length === 0) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <p className="text-text-3 text-[12.5px] leading-relaxed">
          {isDesktopRuntime
            ? "这本书还没有可摘要的正文。等章节解析完成后再打开这里。"
            : "章节摘要要调用模型逐章生成，只在桌面端可用。"}
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-hairline shrink-0 space-y-2 border-b px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-text-3 text-[11.5px]">
            共 {rows.length} 章 · {ready} 章有摘要
            {textless > 0 && ` · ${textless} 章无正文`}
          </p>
          <button
            type="button"
            disabled={building || missing === 0}
            onClick={() => build.mutate()}
            className={cn(
              "glass-liquid focus-visible:focus-ring shrink-0 rounded-full px-3 py-1 text-[11.5px] font-medium transition-colors hover:opacity-90",
              // 霞: while the model is filling chapters the accent steps back
              // and the rim carries the status. The dim is dropped with it —
              // a running job's progress should not be shown at 45%.
              building ? "ai-live text-text-1" : "text-accent disabled:opacity-45",
            )}
          >
            {building ? <LiveHalo /> : null}
            {building
              ? progress
                ? `${progress.done}/${progress.total} 章`
                : "读取章节…"
              : missing === 0
                ? "已补齐"
                : `补齐 ${missing} 章`}
          </button>
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            disabled={ready === 0 || ai.streaming}
            onClick={() => {
              setKind("recap");
              ai.sendRecap(bookId, currentIdx);
            }}
            className={cn(
              "border-hairline text-text-2 hover:text-text-1 focus-visible:focus-ring flex-1 rounded-lg border px-2 py-1.5 text-[12px] transition-colors disabled:opacity-45",
              // Only the kind actually running lights up: both buttons are
              // disabled during a stream, and two rims would say two jobs.
              kind === "recap" && ai.streaming && "ai-live text-text-1",
            )}
          >
            {kind === "recap" && ai.streaming ? <LiveHalo /> : null}
            {kind === "recap" && ai.streaming
              ? "正在整理前情…"
              : kind === "recap" && ai.text
                ? "重新生成前情提要"
                : "生成前情提要"}
          </button>
          <button
            type="button"
            disabled={ready === 0 || ai.streaming}
            onClick={() => {
              setKind("brief");
              ai.sendBrief(bookId, currentIdx);
            }}
            className={cn(
              "border-hairline text-text-2 hover:text-text-1 focus-visible:focus-ring flex-1 rounded-lg border px-2 py-1.5 text-[12px] transition-colors disabled:opacity-45",
              kind === "brief" && ai.streaming && "ai-live text-text-1",
            )}
          >
            {kind === "brief" && ai.streaming ? <LiveHalo /> : null}
            {kind === "brief" && ai.streaming
              ? "正在生成简报…"
              : kind === "brief" && ai.text
                ? "重新生成续读简报"
                : "生成续读简报"}
          </button>
        </div>

        {book.data?.format === "epub" && (
          // Books imported before the parser followed the outline keep spine
          // sections the reader's own table of contents never shows. Offer the
          // repair here, where the mismatch is visible; say up front that it
          // drops summaries, because their indices name different chapters.
          <button
            type="button"
            disabled={reindex.isPending}
            title="按书籍目录重建章节，会清空已有的章节摘要"
            onClick={() => reindex.mutate()}
            className="border-hairline text-text-3 hover:text-text-2 focus-visible:focus-ring w-full rounded-lg border px-3 py-1 text-[11px] transition-colors disabled:opacity-45"
          >
            {reindex.isPending ? "正在按目录重建…" : "按目录重建章节（清空摘要）"}
          </button>
        )}

        {build.error !== null && <AiErrorCard message={String(build.error)} />}
      </div>

      {(ai.text || ai.error) && (
        <div className="border-hairline shrink-0 border-b px-4 py-3">
          {ai.error ? (
            <AiErrorCard message={ai.error} />
          ) : (
            <div className={cn("flex items-start gap-2", ai.streaming && "relative")}>
              {/* In the panel's own padding gutter, so the paragraph does not
                  move when the stream ends — same rule as the assistant. */}
              {ai.streaming ? <span aria-hidden="true" className="ai-rail -left-2.5" /> : null}
              <div className="min-w-0 flex-1 [&_p]:text-[12.5px] [&_p]:leading-relaxed">
                <AiSpeechText id={speechId} text={ai.text} />
              </div>
              <AiSpeechButton
                id={speechId}
                text={ai.text}
                title={kind === "brief" ? "续读简报" : "前情提要"}
                chapter={`共 ${rows.length} 章`}
                disabled={ai.streaming}
                streaming={ai.streaming}
                label={kind === "brief" ? "朗读续读简报" : "朗读前情提要"}
              />
            </div>
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {rows.map((row) => (
          // The row stays one jump button, and the speaker is its sibling:
          // a button inside a button is not a control the browser can focus.
          // It sits over the row's right edge, with enough padding inside the
          // button that a long chapter title never runs under it.
          <div key={row.idx} className="relative">
            {row.idx === currentIdx && (
              // A marker for the chapter being read, not a rail down the whole
              // summary: on a long paragraph it read as a scrollbar.
              <span
                aria-hidden
                className="bg-accent absolute top-2.5 left-0 h-4 w-0.5 rounded-full"
              />
            )}
            <button
              type="button"
              onClick={() => onJump(row.idx)}
              className={cn(
                "focus-visible:focus-ring hover:bg-surface-2/50 block w-full py-2.5 pl-4 text-left transition-colors",
                row.summary ? "pr-10" : "pr-4",
                row.idx === currentIdx && "bg-surface-2/40",
              )}
            >
              <p className="text-text-1 truncate text-[12.5px] font-medium">
                {row.idx + 1}. {row.title}
              </p>
              {row.summary ? (
                // The wash lives inside the row the reader clicks, so the
                // speaker and the text share one id here too.
                <div className="[&_p]:text-text-2 mt-0.5 [&_p]:text-[12px] [&_p]:leading-relaxed">
                  <AiSpeechText id={`summary:${bookId}:${row.idx}`} text={row.summary} />
                </div>
              ) : (
                <p className="text-text-3 mt-0.5 text-[12px] leading-relaxed">
                  {row.createdAt > 0
                    ? // The count, not a guess about what the page is. 「封面、版权页
                      // 或目录」 was wrong for a dedication page, and a reader who
                      // sees 「只有 10 字」 stops wondering whether extraction broke.
                      `这一章只有 ${row.chars} 字，没有可摘要的正文`
                    : "还没有摘要"}
                </p>
              )}
            </button>
            {row.summary && (
              <AiSpeechButton
                className="absolute top-2 right-2"
                id={`summary:${bookId}:${row.idx}`}
                text={row.summary}
                title={`第 ${row.idx + 1} 章摘要`}
                chapter={row.title}
                label="朗读这章摘要"
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
