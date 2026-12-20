import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { motion, type Transition } from "motion/react";
import { BookOpen, ClockCounterClockwise, MagnifyingGlass, Trash, X } from "@phosphor-icons/react";

import { GlassIconButton } from "@/components/glass/button";
import { GlassInput } from "@/components/glass/input";
import { QueryError } from "@/components/common/QueryError";
import { TagPicker } from "@/features/search/TagPicker";
import { hitLocation, parseSnippet } from "@/features/search/snippet";
import { useLandingBox } from "@/hooks/useLandingBox";
import { useSemanticSearch } from "@/hooks/useRag";
import { useBooks } from "@/hooks/useLibrary";
import { useTags } from "@/hooks/useTags";
import { useSearch } from "@/hooks/useSearch";
import { cn } from "@/lib/cn";
import { useMotion } from "@/lib/motion";
import { boxOf, useBookHandoff } from "@/stores/book-handoff";
import type { RagHit, SearchHit } from "@/types/ipc";

type SearchMode = "fulltext" | "semantic";

/** Which part of the shelf a full-text query scans. */
export type SearchScope = "all" | "favorites" | "recent";

const SCOPES: { value: SearchScope; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "favorites", label: "收藏" },
  { value: "recent", label: "最近" },
];

/** Both switchers share one geometry: the two groups sit on the same row, so
 *  a different padding here reads as two different control sizes. `press`
 *  already carries the colour transition — adding `transition-colors` beside
 *  it would replace its transition-property and kill the press scale. */
const SEGMENT_CLASS =
  "press focus-visible:focus-ring relative rounded-full px-2.5 py-1 text-[11.5px]";

/** Stable empty controlled value, so a null prop does not churn the scope memo. */
const NO_TAGS: string[] = [];

/** The list's scroll offset, kept across the trip into a book so the flight
 *  home lands where the cover actually took off. */
let searchScroll = 0;

interface Row {
  hit: SearchHit | RagHit;
  at: number;
  key: string;
  location: string;
  parts: { text: string; matched: boolean; key: string }[];
}

/**
 * One result. Its cover is the same shared element the reader's header and the
 * shelf use: it registers a landing box for the flight home and takes off from
 * here when this hit is picked. A component rather than inline markup because
 * both behaviours are hooks, which cannot be called inside the list's map.
 */
function SearchResultRow({
  row,
  active,
  coverUrl,
  fulltext,
  onPick,
  onHover,
  layout,
}: {
  row: Row;
  active: boolean;
  coverUrl: string | null;
  fulltext: boolean;
  onPick: (hit: SearchHit | RagHit) => void;
  onHover: (at: number) => void;
  layout: Transition;
}) {
  const coverRef = useRef<HTMLSpanElement>(null);
  const flying = useBookHandoff((s) => s.id === row.hit.bookId);
  const beginHandoff = useBookHandoff((s) => s.begin);
  useLandingBox(row.hit.bookId, coverRef, "shelf");

  const pick = () => {
    const cover = coverRef.current;
    if (cover) {
      beginHandoff({
        id: row.hit.bookId,
        coverUrl,
        from: boxOf(cover),
        side: "shelf",
      });
    }
    onPick(row.hit);
  };

  return (
    <li className="relative">
      {active && (
        <motion.span
          layoutId="search-cursor"
          className="bg-surface-2 absolute inset-0 rounded-lg"
          transition={layout}
        />
      )}
      <button
        type="button"
        data-active={active || undefined}
        onMouseEnter={() => onHover(row.at)}
        onClick={pick}
        className={cn(
          "press focus-visible:focus-ring relative flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left",
          !active && "hover:bg-surface-1",
        )}
      >
        <span
          ref={coverRef}
          data-search-cover={row.hit.bookId}
          className={cn(
            "border-hairline bg-surface-1 text-text-3 flex h-9 w-[27px] shrink-0 items-center justify-center overflow-hidden rounded-[3px]",
            flying && "opacity-0",
          )}
        >
          {coverUrl ? (
            <img src={coverUrl} alt="" className="h-full w-full object-cover" draggable={false} />
          ) : (
            <BookOpen size={13} />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="text-text-2 flex items-baseline justify-between gap-2 text-[11px]">
            <span className="truncate">{row.location}</span>
            {!fulltext && "score" in row.hit && (
              <span className="shrink-0 tabular-nums opacity-70">
                {row.hit.score?.toFixed(2) ?? "—"}
              </span>
            )}
          </span>
          <span className="text-text-1 mt-1 line-clamp-2 block text-[13px] leading-relaxed">
            {row.parts.map((part) =>
              part.matched ? (
                <mark key={part.key} className="search-hit">
                  {part.text}
                </mark>
              ) : (
                <span key={part.key}>{part.text}</span>
              ),
            )}
          </span>
        </span>
      </button>
    </li>
  );
}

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
  /** 阅读器里已有结果时，「清除标记」只收掉正文的框，不改查询。 */
  marksHidden?: boolean;
  onClearMarks?: () => void;
  /** Optional controlled range. The search page keeps it in the URL so a trip
   *  into a book and back does not silently widen the search. */
  scope?: SearchScope;
  onScopeChange?: (scope: SearchScope) => void;
  /** Controlled tag ids; an empty array means 全部标签 (OR within this set). */
  selectedTagIds?: string[] | null;
  onTagsChange?: (ids: string[]) => void;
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
  marksHidden = false,
  onClearMarks,
  scope: scopeProp,
  onScopeChange,
  selectedTagIds: tagIdsProp,
  onTagsChange,
}: SearchPanelProps) {
  const [needle, setNeedle] = useState(initialQuery);
  const [history, setHistory] = useState<string[]>(readHistory);
  /** Cursor over the flat hit list, shared by ↑/↓ and the mouse. */
  const [active, setActive] = useState(selectFirst ? 0 : -1);
  /** Semantic mode submits on Enter — one embedding round-trip, not one per key. */
  const [mode, setMode] = useState<SearchMode>("fulltext");
  const [submitted, setSubmitted] = useState("");
  const [localScope, setLocalScope] = useState<SearchScope>("all");
  const [localTagIds, setLocalTagIds] = useState<string[]>([]);
  // `undefined` means uncontrolled; `[]` is a real, controlled value. Using
  // `??` here would turn 「全部标签」 back into the last local selection.
  const scope = scopeProp !== undefined ? scopeProp : localScope;
  const tagIds = tagIdsProp !== undefined ? (tagIdsProp ?? NO_TAGS) : localTagIds;
  const m = useMotion();
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const fulltext = mode === "fulltext";
  // The shelf is already a shared cache entry; narrowing it here costs one
  // filter pass, not another read. Scoping only makes sense on the library-wide
  // page — the reader's own panel is already inside one book.
  const books = useBooks({ filter: "all" });
  const tags = useTags();
  const selectedTags = useMemo(
    () => tags.data?.filter((tag) => tagIds.includes(tag.id)) ?? [],
    [tags.data, tagIds],
  );
  const chooseScope = (next: SearchScope) => {
    if (scopeProp === undefined) setLocalScope(next);
    onScopeChange?.(next);
    setActive(-1);
  };
  const chooseTags = (next: string[]) => {
    if (tagIdsProp === undefined) setLocalTagIds(next);
    onTagsChange?.(next);
    setActive(-1);
  };
  const scopeIds = useMemo(() => {
    if (bookId !== null || !books.data) return null;
    const wanted = new Set(selectedTags.map((tag) => tag.name.toLocaleLowerCase()));
    const ids = books.data
      .filter((book) => {
        if (scope === "favorites" && !book.favorite) return false;
        if (scope === "recent" && book.lastReadAt == null) return false;
        return wanted.size === 0 || book.tags.some((name) => wanted.has(name.toLocaleLowerCase()));
      })
      .map((book) => book.id);
    // An unfiltered library keeps the `null` fast path. A narrowed range with
    // no books must stay empty — falling back to the whole library would be
    // the opposite of what the reader asked for.
    if (scope === "all" && wanted.size === 0) return null;
    return ids;
  }, [bookId, scope, books.data, selectedTags]);
  const noScopedBooks = scopeIds !== null && scopeIds.length === 0;
  // A narrowing chosen before the shelf arrives must not run one whole-library
  // scan in the meantime: that is the very thing the narrowing is there to
  // avoid.
  const waitingForScope = bookId === null && (scope !== "all" || tagIds.length > 0) && !books.data;
  // Covers for the result rows, from the same shelf cache the scope uses — no
  // extra read. A book without a cover gets the placeholder the shelf uses.
  const covers = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const book of books.data ?? []) map.set(book.id, book.coverUrl ?? null);
    return map;
  }, [books.data]);
  const query = useSearch(needle, bookId, scopeIds, fulltext && !noScopedBooks && !waitingForScope);
  const semantic = useSemanticSearch(
    submitted,
    bookId,
    maxChapter ?? null,
    scopeIds,
    !fulltext && !noScopedBooks && !waitingForScope,
  );
  const trimmed = needle.trim();
  const scopeLabel =
    scope === "all" ? "全部" : (SCOPES.find((item) => item.value === scope)?.label ?? "全部");
  const firstName = selectedTags[0]?.name ?? "";
  const tagLabel =
    selectedTags.length === 0
      ? ""
      : selectedTags.length === 1
        ? firstName
        : `${firstName} 等 ${selectedTags.length} 个`;
  const searchScopeLabel = tagLabel ? `${scopeLabel} · ${tagLabel}` : scopeLabel;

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

  // A cover flying home needs its result row where the reader was left from.
  // Restore the scroll before paint (the child registers its landing box in a
  // microtask after the commit), then make sure the book's cover is actually
  // on screen — a write while reading can reorder the cached results.
  const handoffId = useBookHandoff((s) => s.id);
  const restoredFor = useRef<string | null>(null);
  const rememberScroll = useCallback(() => {
    const scroller = listRef.current;
    if (scroller) searchScroll = scroller.scrollTop;
  }, []);
  useLayoutEffect(() => {
    if (handoffId === null) return;
    const handoff = useBookHandoff.getState();
    if (handoff.side !== "reader" || restoredFor.current === handoffId) return;
    const scroller = listRef.current;
    if (!scroller || rows.length === 0) return;
    restoredFor.current = handoffId;
    scroller.scrollTop = searchScroll;
    const target = [...scroller.querySelectorAll<HTMLElement>("[data-search-cover]")].find(
      (element) => element.dataset.searchCover === handoffId,
    );
    if (!target) return;
    const pane = scroller.getBoundingClientRect();
    const cover = target.getBoundingClientRect();
    if (cover.top >= pane.top && cover.bottom <= pane.bottom) return;
    scroller.scrollTop += cover.top + cover.height / 2 - (pane.top + pane.height / 2);
  }, [handoffId, rows]);

  const pick = (hit: SearchHit | RagHit) => {
    rememberScroll();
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
          {/* The track is the neutral lit pane; the chosen segment keeps its
              liquid-accent material. One pill travels between the segments via
              layoutId — the same device the covers tabs and notes filters use.
              The label is a sibling of the travelling pane, so it mirrors the
              material's ink switch through `.segment-ink`. */}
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
                className={cn(SEGMENT_CLASS, mode !== value && "text-text-3 hover:text-text-2")}
              >
                {mode === value && (
                  <motion.span
                    layoutId="search-mode-pill"
                    aria-hidden
                    data-segment-pill
                    className="glass-accent-liquid absolute inset-0 rounded-full"
                    transition={m.reduce ? { duration: 0 } : m.layout}
                  />
                )}
                <span className={cn("relative", mode === value && "segment-ink")}>
                  {value === "fulltext" ? "全文" : "语义"}
                </span>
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
          {bookId === null && (
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              <fieldset
                className="glass m-0 flex gap-0.5 rounded-full border-0 p-0.5"
                aria-label="检索范围"
              >
                {SCOPES.map(({ value, label }) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={scope === value}
                    onClick={() => chooseScope(value)}
                    className={cn(
                      SEGMENT_CLASS,
                      scope !== value && "text-text-3 hover:text-text-2",
                    )}
                  >
                    {scope === value && (
                      <motion.span
                        layoutId="search-scope-pill"
                        aria-hidden
                        data-segment-pill
                        className="glass-accent-liquid absolute inset-0 rounded-full"
                        transition={m.reduce ? { duration: 0 } : m.layout}
                      />
                    )}
                    <span className={cn("relative", scope === value && "segment-ink")}>
                      {label}
                    </span>
                  </button>
                ))}
              </fieldset>
              <TagPicker tags={tags.data ?? []} values={tagIds} onChange={chooseTags} />
            </div>
          )}
          {onClearMarks && rows.length > 0 && (
            <button
              type="button"
              aria-label="清除标记"
              onClick={onClearMarks}
              disabled={marksHidden}
              className={cn(
                "press focus-visible:focus-ring text-text-3 ml-auto shrink-0 rounded-full px-2 py-1 text-[11.5px]",
                marksHidden && "opacity-50",
              )}
            >
              清除标记
            </button>
          )}
        </div>
      </div>

      <div
        ref={listRef}
        onScroll={rememberScroll}
        className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-4"
      >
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
        ) : noScopedBooks ? (
          <p className="text-text-3 text-[13px] leading-relaxed">
            当前范围（{searchScopeLabel}）里没有书籍，换一个标签或范围试试。
          </p>
        ) : !fulltext && submitted.trim() === "" ? (
          <p className="text-text-3 text-[13px] leading-relaxed">按回车开始语义检索。</p>
        ) : (fulltext ? query : semantic).isPending ? (
          // Same shape as a hit, so the list does not jump when it lands.
          // A library-wide scan can take seconds on a large shelf — say what
          // is being searched so the skeleton reads as work, not a hang.
          <div className="space-y-3">
            {fulltext && (
              <p className="text-text-3 text-[12px]">
                {`正在检索${searchScopeLabel}范围内的书籍，书多时可能需要几秒…`}
              </p>
            )}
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
          <div className="space-y-5">
            {groups.map((group) => (
              <section key={group.id}>
                {group.title && (
                  <p className="text-text-2 mb-2 flex items-baseline gap-2 text-[13px] font-medium">
                    <span className="truncate">{group.title}</span>
                    <span className="text-text-3 shrink-0 tabular-nums">{group.rows.length}</span>
                  </p>
                )}
                <ul className="space-y-1.5">
                  {group.rows.map((row) => (
                    <SearchResultRow
                      key={row.key}
                      row={row}
                      active={row.at === active}
                      coverUrl={covers.get(row.hit.bookId) ?? null}
                      fulltext={fulltext}
                      onPick={pick}
                      onHover={setActive}
                      layout={m.layout}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
