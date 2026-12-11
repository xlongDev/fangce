import { useState, type ReactNode } from "react";
import { CaretDown, CaretRight } from "@phosphor-icons/react";

import { LiveHalo } from "@/components/glass/button";
import { useGraphQuery, useGraphStatus } from "@/hooks/useGraph";
import { useChapterSummaries } from "@/hooks/useSummary";
import { useTimeline } from "@/hooks/useTimeline";
import { cn } from "@/lib/cn";
import { isDesktopRuntime } from "@/lib/ipc";
import type { Panel } from "@/features/reader/ReaderChrome";

/**
 * What the reading guide knows that is not in its own prose.
 *
 * The guide is written from the book's openings and stops there; the outline,
 * the cast and the timeline are already in the library, in their own tables,
 * paid for once. This turns the drawer from a dead end into the one place that
 * shows all three, and each card is a doorway rather than a second copy — the
 * chapter summaries and the character wall keep owning their own panels, their
 * own generation and their own progress.
 *
 * The timeline is the one card that costs a model call, so it is the one card
 * that wears 霞 while it runs: the field line on the card, the rim and the halo
 * on the control that owns the job. Nothing here glows at rest.
 */

type OpenPanel = (panel: Exclude<Panel, "none">) => void;

/** How many chapters of the outline are worth previewing before the doorway. */
const OUTLINE_PREVIEW = 3;
/** How many names fit on one line before it stops being a preview. */
const CAST_PREVIEW = 4;
/** Events shown before the list asks whether to show the rest. */
const TIMELINE_PREVIEW = 5;

export function GuideCards({
  bookId,
  maxChapter,
  onOpenPanel,
}: {
  bookId: string;
  /** Inclusive chapter cap when 防剧透 is on; otherwise null. */
  maxChapter: number | null;
  onOpenPanel: OpenPanel;
}) {
  return (
    <div className="border-hairline mt-4 space-y-2.5 border-t pt-3">
      <OutlineCard bookId={bookId} onOpenPanel={onOpenPanel} />
      <TimelineCard bookId={bookId} />
      <CastCard bookId={bookId} maxChapter={maxChapter} onOpenPanel={onOpenPanel} />
    </div>
  );
}

/** The chapter list with its one-line gists: the outline the book already has. */
function OutlineCard({ bookId, onOpenPanel }: { bookId: string; onOpenPanel: OpenPanel }) {
  const list = useChapterSummaries(bookId);
  const rows = list.data ?? [];
  const ready = rows.filter((row) => row.summary !== "").length;

  return (
    <Card
      label="章节大纲"
      count={rows.length > 0 ? `${ready} / ${rows.length} 章` : null}
      footer={
        // With no chapters at all the summary panel repeats this sentence, so
        // the card states it and stops.
        rows.length > 0 ? (
          <CardAction label="打开章节摘要" onClick={() => onOpenPanel("summary")} />
        ) : null
      }
    >
      {list.isPending ? (
        <p className="text-text-3 text-[12px]">正在加载…</p>
      ) : rows.length === 0 ? (
        <p className="text-text-3 text-[12px] leading-relaxed">这本书还没有可摘要的章节。</p>
      ) : ready === 0 ? (
        <p className="text-text-3 text-[12px] leading-relaxed">
          还没有章节摘要，补齐之后这里就是大纲。
        </p>
      ) : (
        <ul className="space-y-1.5">
          {rows.slice(0, OUTLINE_PREVIEW).map((row) => (
            <li key={row.idx} className="min-w-0">
              <p className="text-text-1 truncate text-[12px] font-medium">
                {row.idx + 1}. {row.title}
              </p>
              {/* A chapter with no summary keeps its row: an outline with holes
                  is the truth, and hiding it would make the count above lie. */}
              <p
                className={cn(
                  "truncate text-[11.5px] leading-relaxed",
                  row.summary ? "text-text-2" : "text-text-3",
                )}
              >
                {row.summary || "还没有摘要"}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/**
 * The events, in chapter order.
 *
 * The only card here that calls a model, so it is the only one with states
 * beyond empty: reading (skeletons and the field line), failed (the provider's
 * message, and the same control becomes 重试), and done. Details fold per
 * event — a full description is several lines, and six of them would bury the
 * cards below.
 */
function TimelineCard({ bookId }: { bookId: string }) {
  const { timeline, stale, running, error, generate, cancel } = useTimeline(bookId);
  const [expanded, setExpanded] = useState(false);
  const events = timeline?.events ?? [];
  const shown = expanded ? events : events.slice(0, TIMELINE_PREVIEW);

  return (
    <Card
      label="事件时间线"
      count={events.length > 0 ? `${events.length} 个事件` : null}
      live={running}
      footer={
        <>
          {events.length > TIMELINE_PREVIEW && (
            <button
              type="button"
              onClick={() => setExpanded((value) => !value)}
              className="focus-visible:focus-ring text-text-3 hover:text-text-1 text-[11px] transition-colors"
            >
              {expanded ? "收起" : `展开全部 ${events.length} 个`}
            </button>
          )}
          <button
            type="button"
            disabled={!isDesktopRuntime}
            title={isDesktopRuntime ? undefined : "时间线要调用模型，只在桌面端可用"}
            onClick={() => {
              if (running) {
                cancel();
                return;
              }
              void generate(events.length > 0);
            }}
            className={cn(
              // `rounded-full` + a little padding because 霞's rim inherits the
              // radius: on a bare text button `border-radius: inherit` resolves
              // to 0 and the spectrum draws a rectangle around the word, which
              // reads as a selection box rather than as a lit edge.
              "focus-visible:focus-ring relative flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-colors disabled:opacity-45",
              // 霞: the accent steps back while the model reads and the rim
              // owns the edge. It stays on 停止 — this is the control that owns
              // the running job, and the job is still running.
              running ? "ai-live text-text-1" : "text-text-2 hover:text-accent",
            )}
          >
            {running ? <LiveHalo /> : null}
            {running ? "停止" : events.length > 0 ? "重新生成" : "生成"}
          </button>
        </>
      }
    >
      {running ? (
        <div aria-live="polite" className="space-y-2">
          {[92, 78, 64].map((width) => (
            <div
              key={width}
              className="skeleton h-2.5 rounded-full"
              style={{ width: `${width}%` }}
            />
          ))}
          <p className="text-text-3 text-[11px]">正在读章节开头…</p>
        </div>
      ) : error ? (
        <p className="text-danger text-[11.5px] leading-relaxed">{error}</p>
      ) : events.length === 0 ? (
        <p className="text-text-3 text-[12px] leading-relaxed">
          从各章开头抽事件，按章节顺序排列。书里没写日期就不编日期。
        </p>
      ) : (
        // 8px between events, 2px between an event and its chapter: at 4px the
        // chapter line sat as close to the next title as to its own.
        <ul className="space-y-2">
          {shown.map((event, index) => (
            // An event has no identity of its own and the list never reorders
            // in place, so the index is the only key available.
            // oxlint-disable-next-line react/no-array-index-key
            <li key={`${index}-${event.event}`}>
              <details className="group">
                <summary className="flex cursor-pointer list-none items-start gap-1.5 [&::-webkit-details-marker]:hidden">
                  <CaretDown
                    size={9}
                    className="text-text-3 mt-1 shrink-0 transition-transform group-open:rotate-180"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="text-text-1 block truncate text-[12px] font-medium">
                      {event.event}
                    </span>
                    {/* The chapter is the axis: no invented dates. It gets its
                        own line rather than a chip beside the title — at 320px
                        a 9-character chapter label squeezed the event down to
                        eight characters and an ellipsis. */}
                    <span className="text-text-3 mt-0.5 block truncate text-[11px]">
                      {event.chapterRef}
                    </span>
                  </span>
                </summary>
                {event.descriptions.length > 0 && (
                  <ul className="border-hairline mt-1 ml-1 space-y-0.5 border-l pl-2.5">
                    {event.descriptions.map((detail) => (
                      <li key={detail} className="text-text-2 text-[11.5px] leading-relaxed">
                        {detail}
                      </li>
                    ))}
                  </ul>
                )}
              </details>
            </li>
          ))}
        </ul>
      )}
      {stale && !running && events.length > 0 && (
        <p className="text-text-3 mt-1.5 text-[11px] leading-relaxed">
          这本书的正文或模型换过了，重新生成才跟得上。
        </p>
      )}
    </Card>
  );
}

/** Who the book is about, from the graph the character wall already built. */
function CastCard({
  bookId,
  maxChapter,
  onOpenPanel,
}: {
  bookId: string;
  maxChapter: number | null;
  onOpenPanel: OpenPanel;
}) {
  const status = useGraphStatus(bookId);
  // The whole graph, not a filtered query: it is a few hundred rows from the
  // local store, and the card needs the people to sort by mentions.
  // Same boundary as the character panel: a reader who asked not to be
  // spoiled should not meet a character from chapter 20 here at chapter 3.
  // The cap is in the query key, so moving the reader refetches.
  const view = useGraphQuery(bookId, null, maxChapter);
  const entities = view.data?.entities ?? [];
  const people = entities
    .filter((entity) => entity.kind.trim() === "人物")
    .toSorted((a, b) => b.mentions - a.mentions);
  const built = (status.data?.entities ?? 0) > 0;

  return (
    <Card
      label="人物角色"
      count={built ? `${people.length} 人` : null}
      footer={
        built ? (
          <CardAction label="打开角色卡" onClick={() => onOpenPanel("characters")} />
        ) : (
          <CardAction label="去抽取" onClick={() => onOpenPanel("graph")} />
        )
      }
    >
      {!built ? (
        <p className="text-text-3 text-[12px] leading-relaxed">
          还没有抽取知识图谱，角色卡和人物关系都在那之后。
        </p>
      ) : people.length === 0 ? (
        <p className="text-text-3 text-[12px] leading-relaxed">图谱里还没有人物。</p>
      ) : (
        <p className="text-text-2 truncate text-[12px] leading-relaxed">
          {people
            .slice(0, CAST_PREVIEW)
            .map((person) => person.name)
            .join(" · ")}
        </p>
      )}
    </Card>
  );
}

/**
 * The card shell: a muted label, a count, the body, and one row of actions.
 *
 * Inset (`glass`, no border) rather than a bordered card inside the drawer's own
 * card — two borders 320px apart read as a box drawn around a box. `live` puts
 * 霞's field line on the card's top edge: the carrier for a wide surface, which
 * has no rim a six-hue ring could light without reading as a neon frame.
 */
function Card({
  label,
  count,
  live = false,
  footer,
  children,
}: {
  label: string;
  count: string | null;
  live?: boolean;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className={cn("glass rounded-lg p-2.5", live && "ai-field")}>
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-text-3 text-[11px]">{label}</p>
        {count && <span className="text-text-3 shrink-0 text-[11px] tabular-nums">{count}</span>}
      </div>
      <div className="mt-1.5">{children}</div>
      {footer && <div className="mt-2 flex items-center justify-end gap-3">{footer}</div>}
    </section>
  );
}

/** A doorway: it replaces the panel, it does not stack a second one. */
function CardAction({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="focus-visible:focus-ring text-text-2 hover:text-accent flex items-center gap-0.5 text-[11px] transition-colors"
    >
      {label}
      <CaretRight size={9} />
    </button>
  );
}
