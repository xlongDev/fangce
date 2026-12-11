import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import { ClockCounterClockwise, MagnifyingGlass, Trash, X } from "@phosphor-icons/react";

import { GlassIconButton } from "@/components/glass/button";
import { GlassInput } from "@/components/glass/input";
import { QueryError } from "@/components/common/QueryError";
import { hitLocation, parseSnippet } from "@/features/search/snippet";
import { useSemanticSearch } from "@/hooks/useRag";
import { useSearch } from "@/hooks/useSearch";
import { cn } from "@/lib/cn";
import { useMotion } from "@/lib/motion";
import type { RagHit, SearchHit } from "@/types/ipc";

type SearchMode = "fulltext" | "semantic";

interface SearchPanelProps {
  /** `null` searches every book; an id scopes the search to one book. */
  bookId?: string | null;
  /** `needle` is handed back so the reader can highlight what was searched. */
  onPick: (hit: SearchHit, needle: string) => void;
  /** Semantic hits have no snippet to highlight; the owner decides the jump. */
  onPickRag?: (hit: RagHit) => void;
  /** The reader's chapter when a semantic search must stay spoiler-safe.
   *  Absent on library-wide surfaces — there is no position to be safe about. */
  maxChapter?: number | null;
  /** Query the panel opens with (the toolbar's 搜索 action). */
  initialQuery?: string;
  /** The ⌘F dialog: put the caret in the field as the shell finishes opening. */
  focusOnMount?: boolean;
  /** The ⌘F dialog: select the first hit so one Enter is enough to jump. The
   *  reader's drawer stays unselected on purpose — a page turn there must not
   *  be one accidental Enter away. */
  selectFirst?: boolean;
  /** Every needle change (the opening seed included), reported back: the PDF
   *  reader paints its hit markers live off the query, and the panel owns the
   *  field's state — the page would otherwise never see a keystroke. */
  onNeedleChange?: (needle: string) => void;
}

/** Query history, most recent first. Local on purpose: a reading history is
 *  the reader's own business and there is nothing to sync it with. */
const HISTORY_KEY = "fangce.search-history";
const HISTORY_MAX = 5;

function readHistory(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(raw)
      ? raw.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

function rememberQuery(query: string): string[] {
  const next = [query, ...readHistory().filter((entry) => entry !== query)].slice(0, HISTORY_MAX);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // A blocked store costs the history, not the search.
  }
  return next;
}

function clearHistory(): string[] {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    // Same as a failed write: the list in memory still clears, the store does
    // not have to agree for this session to be rid of it.
  }
  return [];
}

/** Input plus hit list. Fills whatever container it is placed in. */
export function SearchPanel({
  bookId = null,
  onPick,
  onPickRag,
  maxChapter,
  initialQuery = "",
  focusOnMount = false,
  selectFirst = false,
  onNeedleChange,
}: SearchPanelProps) {
  const [needle, setNeedle] = useState(initialQuery);
  const [history, setHistory] = useState<string[]>(readHistory);
  /** Cursor over the flat hit list, shared by ↑/↓ and the mouse. */
  const [active, setActive] = useState(selectFirst ? 0 : -1);
  /** Semantic mode submits on Enter — one embedding round-trip, not one per key. */
  const [mode, setMode] = useState<SearchMode>("fulltext");
  const [submitted, setSubmitted] = useState("");
  const m = useMotion();
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const fulltext = mode === "fulltext";
  const query = useSearch(needle, bookId, fulltext);
  const semantic = useSemanticSearch(submitted, bookId, maxChapter ?? null);
  const trimmed = needle.trim();

  // The opening seed is a needle too: a drawer that opens with one must have
  // its markers painted before the first keystroke. Mount-only on purpose —
  // later changes go through `retype`, and the field's state is the panel's.
  const reported = useRef(false);
  useEffect(() => {
    if (reported.current) return;
    reported.current = true;
    onNeedleChange?.(initialQuery);
  });

  // Same 30 ms the command palette waits: Radix mounts the dialog content a
  // beat after the open state lands, and a focus call made before that is lost.
  useEffect(() => {
    if (!focusOnMount) return;
    const id = window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => window.clearTimeout(id);
  }, [focusOnMount]);

  // One row shape for both modes so the list below does not fork. Semantic
  // hits carry no snippet, so their "parts" are one unmatched span — the
  // <mark> branch simply never runs for them.
  interface Row {
    hit: SearchHit | RagHit;
    at: number;
    key: string;
    location: string;
    parts: { text: string; matched: boolean; key: string }[];
  }
  const rows: Row[] = useMemo(() => {
    if (!fulltext) {
      return (semantic.data ?? []).map((hit, index) => ({
        hit,
        at: index,
        key: `${hit.bookId}:${hit.chapterIdx}:${hit.startChar}:${index}`,
        location: `${hit.bookTitle} · 第 ${hit.chapterIdx + 1} 章`,
        parts: [{ text: hit.text, matched: false, key: `${index}:0` }],
      }));
    }
    return (query.data ?? []).map((hit, index) => ({
      hit,
      at: index,
      key: `${hit.bookId}:${hit.chapterIdx}:${hit.offset}:${index}`,
      location: hitLocation(hit, bookId !== null),
      parts: parseSnippet(hit.snippet).map((part, partIndex) => ({
        text: part.text,
        matched: part.matched,
        key: `${index}:${partIndex}`,
      })),
    }));
  }, [fulltext, semantic.data, query.data, bookId]);

  /**
   * Hits grouped by book when the search spans the library.
   *
   * A flat list of twenty snippets drawn from six books is a wall; a per-book
   * heading with its own count is a table of contents, and it is the only
   * thing that tells the reader *where* the noise is coming from. Scoped to
   * one book the heading would just repeat the title, so it is dropped.
   */
  const groups = useMemo(() => {
    if (bookId !== null) return [{ id: "scoped", title: null as string | null, rows }];
    const byBook = new Map<string, { id: string; title: string | null; rows: typeof rows }>();
    for (const row of rows) {
      let group = byBook.get(row.hit.bookId);
      if (!group) {
        group = { id: row.hit.bookId, title: row.hit.bookTitle, rows: [] };
        byBook.set(row.hit.bookId, group);
      }
      group.rows.push(row);
    }
    return [...byBook.values()];
  }, [rows, bookId]);

  // A new query invalidates the cursor, and a shorter list can leave it past
  // the end — either way it starts over at "nothing picked". Reset from the
  // event that changes the query rather than from an effect on it.
  const retype = (next: string) => {
    setNeedle(next);
    setActive(selectFirst ? 0 : -1);
    if (!fulltext) setSubmitted(""); // a stale semantic result is worse than none
    onNeedleChange?.(next);
  };

  useEffect(() => {
    if (active < 0) return;
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const pick = (hit: SearchHit | RagHit) => {
    setHistory(rememberQuery(trimmed));
    if (fulltext) onPick(hit as SearchHit, trimmed);
    else onPickRag?.(hit as RagHit);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      retype("");
      return;
    }
    if (!fulltext && event.key === "Enter" && trimmed.length > 0) {
      // One embedding round-trip per deliberate query, not one per keystroke.
      event.preventDefault();
      setSubmitted(trimmed);
      setActive(selectFirst ? 0 : -1);
      return;
    }
    if (rows.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // The caret must not move: the arrows belong to the list, not the field.
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((prev) => {
        const next = prev + step;
        if (next < 0) return rows.length - 1;
        if (next >= rows.length) return 0;
        return next;
      });
      return;
    }
    if (event.key === "Enter" && active >= 0) {
      event.preventDefault();
      pick(rows[active]!.hit);
    }
  };

  const field = (
    <div className="relative">
      <MagnifyingGlass
        size={14}
        className="text-text-3 pointer-events-none absolute top-1/2 left-3 -translate-y-1/2"
      />
      <GlassInput
        ref={inputRef}
        value={needle}
        onChange={(event) => retype(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder="搜索正文"
        aria-label="搜索正文"
        className="pr-8 pl-8"
      />
      {needle.length > 0 && (
        <button
          type="button"
          aria-label="清除搜索"
          onClick={() => retype("")}
          className="press text-text-3 hover:text-text-1 focus-visible:focus-ring absolute top-1/2 right-2 -translate-y-1/2 rounded-full p-0.5"
        >
          <X size={13} />
        </button>
      )}
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="px-4 pt-3">
        {field}
        <div className="mt-2 flex items-center gap-1.5">
          {/* The track is the neutral lit pane; only the chosen segment is a
              strong accent pane, the same ladder the reader's chips follow. */}
          <div className="glass flex shrink-0 gap-0.5 rounded-full p-0.5">
            {(["fulltext", "semantic"] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={mode === value}
                onClick={() => {
                  setMode(value);
                  setSubmitted("");
                  setActive(-1);
                }}
                className={cn(
                  "press focus-visible:focus-ring rounded-full px-2.5 py-1 text-[11.5px] transition-colors",
                  // `glass-accent-liquid` measures its ink on the composite;
                  // `text-on-accent` here would be the raw-fill ink and fail
                  // contrast on the light pane.
                  mode === value ? "glass-accent-liquid" : "text-text-3 hover:text-text-2",
                )}
              >
                {value === "fulltext" ? "全文" : "语义"}
              </button>
            ))}
          </div>
          {!fulltext && (
            <p className="text-text-3 truncate text-[11.5px]">
              {maxChapter === null || maxChapter === undefined
                ? "全部章节（不防剧透）"
                : `仅到第 ${maxChapter + 1} 章`}
            </p>
          )}
        </div>
      </div>

      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {trimmed.length === 0 ? (
          <div className="space-y-3">
            {/* The scope is the search page's own subtitle (`SearchPage`), so
                repeating it here said nothing — what the empty state has to
                teach is the keyboard, which no other surface mentions. */}
            <p className="text-text-3 text-[13px] leading-relaxed">
              {fulltext
                ? `${bookId === null ? "输入后即刻检索" : "在当前书籍中输入后即刻检索"}，使用 ↑ ↓ 选择结果，按回车跳转至书中对应的命中段落。`
                : "输入问题后按回车检索语义相近的段落。每次检索会请求一次向量模型。"}
            </p>
            {history.length > 0 && (
              <div>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-text-3 flex items-center gap-1.5 text-[11.5px]">
                    <ClockCounterClockwise size={12} /> 最近搜过
                  </p>
                  <GlassIconButton
                    label="清除最近搜过"
                    size="sm"
                    onClick={() => setHistory(clearHistory())}
                    title="清除最近搜过"
                    className="h-6 w-6 rounded-full"
                  >
                    <Trash size={11} />
                  </GlassIconButton>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {history.map((entry) => (
                    <button
                      key={entry}
                      type="button"
                      onClick={() => retype(entry)}
                      className="glass press focus-visible:focus-ring text-text-2 hover:text-text-1 max-w-full truncate rounded-full px-2.5 py-1 text-[12px]"
                    >
                      {entry}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : !fulltext && submitted.trim() === "" ? (
          <p className="text-text-3 text-[13px] leading-relaxed">按回车开始语义检索。</p>
        ) : (fulltext ? query : semantic).isPending ? (
          // Same shape as a hit, so the list does not jump when it lands.
          <div className="space-y-3">
            {Array.from({ length: 3 }, (_, index) => (
              <div key={index}>
                <div className="skeleton h-3 w-24 rounded-full" />
                <div className="skeleton mt-2 h-3.5 w-full rounded-full" />
                <div className="skeleton mt-1.5 h-3.5 w-2/3 rounded-full" />
              </div>
            ))}
          </div>
        ) : (fulltext ? query : semantic).isError ? (
          <QueryError
            error={(fulltext ? query : semantic).error}
            onRetry={() => void (fulltext ? query : semantic).refetch()}
            icon={<MagnifyingGlass size={26} weight="duotone" />}
            title="检索失败"
            description={
              fulltext
                ? "本次检索未返回结果。请重试，或更换关键词后再次检索。"
                : "语义检索失败。请检查向量模型配置，或改用全文检索。"
            }
          />
        ) : rows.length === 0 ? (
          <p className="text-text-3 text-[13px] leading-relaxed">
            {fulltext
              ? `没有找到「${trimmed}」。`
              : "没有语义相近的段落。这本书可能还没建检索索引。"}
          </p>
        ) : (
          <div className="space-y-4">
            {groups.map((group) => (
              <section key={group.id}>
                {group.title && (
                  <p className="text-text-3 mb-1 flex items-baseline gap-2 text-[11.5px] font-medium">
                    <span className="truncate">{group.title}</span>
                    <span className="shrink-0 tabular-nums opacity-70">{group.rows.length}</span>
                  </p>
                )}
                <ul>
                  {group.rows.map(({ hit, at, key, parts, location }) => {
                    const on = at === active;
                    // No entrance animation on these rows, on purpose. A row's
                    // key carries its index, so any reorder remounts it — a
                    // stagger here would re-run on each query and read as
                    // flicker rather than polish. Instant is what fast feels
                    // like.
                    return (
                      <li key={key} className="relative">
                        {/* The cursor is one element that glides between rows,
                            rather than a class toggling on and off — the eye
                            can follow it. */}
                        {on && (
                          <motion.span
                            layoutId="search-cursor"
                            className="bg-surface-2 absolute inset-0 rounded-md"
                            transition={m.layout}
                          />
                        )}
                        <button
                          type="button"
                          data-active={on || undefined}
                          onMouseEnter={() => setActive(at)}
                          onClick={() => pick(hit)}
                          className={cn(
                            // `press` carries the colour transition; adding
                            // `transition-colors` on top would drop the
                            // transform from the list and kill the press.
                            "press focus-visible:focus-ring relative w-full rounded-md px-2 py-1.5 text-left",
                            !on && "hover:bg-surface-1",
                          )}
                        >
                          <p className="text-text-3 flex items-baseline justify-between gap-2 text-xs">
                            <span className="truncate">{location}</span>
                            {!fulltext && "score" in hit && (
                              <span className="shrink-0 tabular-nums opacity-70">
                                {hit.score?.toFixed(2) ?? "—"}
                              </span>
                            )}
                          </p>
                          <p className="text-text-1 mt-1 text-[13px] leading-relaxed">
                            {parts.map((part) =>
                              part.matched ? (
                                <mark key={part.key} className="search-hit">
                                  {part.text}
                                </mark>
                              ) : (
                                <span key={part.key}>{part.text}</span>
                              ),
                            )}
                          </p>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
