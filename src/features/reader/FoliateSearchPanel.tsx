import { useEffect, useRef, useState } from "react";
import { MagnifyingGlass, X } from "@phosphor-icons/react";

import { GlassInput } from "@/components/glass/input";
import type { FoliateSearchHit } from "./FoliateBookView";

interface FoliateSearchPanelProps {
  /** Runs the query inside the live book; resolves to its hits. */
  onSearch: (query: string) => Promise<FoliateSearchHit[]>;
  /** Jump to one hit; the engine highlights it in the page already. */
  onPick: (cfi: string) => void;
  /** Query the panel opens with (the toolbar's 搜索 action); runs at once. */
  initialQuery?: string;
  /** 本次搜索的正文框已被一键清掉；换词时父级复位。 */
  marksHidden?: boolean;
  onClearMarks?: () => void;
  /** Every keystroke, reported back: the drawer unmounts on close, so the
   *  query has to live in the page to survive a close-and-reopen. */
  onNeedleChange?: (needle: string) => void;
}

/** Debounce before a keystroke hits the book, in ms. */
const SEARCH_DELAY_MS = 260;

/**
 * In-book full-text search for foliate-rendered books (MOBI/AZW3).
 *
 * The library's SQLite FTS index cannot serve these: it stores the chapters
 * our importer extracted, and foliate's sections are the container's own, so
 * a hit's (chapter, offset) pair points somewhere the reader cannot go. The
 * query therefore runs inside the reading engine, which returns a CFI per hit
 * and paints every match in the page as it goes.
 */
export function FoliateSearchPanel({
  onSearch,
  onPick,
  initialQuery = "",
  marksHidden = false,
  onClearMarks,
  onNeedleChange,
}: FoliateSearchPanelProps) {
  const [needle, setNeedle] = useState(initialQuery);
  // One state, not three: the query rides along with its result, so a stale
  // run is simply "not about this query any more" instead of something the
  // effect has to reset on every keystroke.
  const [outcome, setOutcome] = useState<{
    query: string;
    hits: FoliateSearchHit[];
    error: string | null;
  } | null>(null);
  // Searching is async and every keystroke starts a new run; the token keeps
  // a slow earlier run from overwriting a newer result set.
  const generation = useRef(0);
  const search = useRef(onSearch);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    search.current = onSearch;
  }, [onSearch]);

  // 抽屉一关就卸载，词只活在页面里才撑得过「关掉再打开」。挂载时把初始词
  // 回传给页面（选中文字搜索就是带着词打开的），此后每次输入也回传。
  const needleChange = useRef(onNeedleChange);
  useEffect(() => {
    needleChange.current = onNeedleChange;
  }, [onNeedleChange]);
  useEffect(() => {
    needleChange.current?.(initialQuery);
  }, [initialQuery]);

  // The panel opens straight into typing: the query is this drawer's whole
  // purpose, so the caret belongs in the field from the first frame. The
  // short defer lets the drawer's slide-in start first. `preventScroll` is
  // not cosmetic: the sheet is still translated off-screen at that moment,
  // and a plain focus makes the reading viewport scroll the field into view
  // — the whole panel flashes to the middle and back as it lands.
  useEffect(() => {
    const id = window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 30);
    return () => window.clearTimeout(id);
  }, []);

  const trimmed = needle.trim();
  const settled = outcome !== null && outcome.query === trimmed;
  const pending = trimmed.length > 0 && !settled;
  const failed = settled ? outcome.error : null;
  const hits = settled ? outcome.hits : [];

  useEffect(() => {
    if (trimmed.length === 0) return;
    const token = generation.current + 1;
    generation.current = token;
    const timer = window.setTimeout(() => {
      void search.current(trimmed).then(
        (found) => {
          if (generation.current !== token) return;
          setOutcome({ query: trimmed, hits: found, error: null });
        },
        (cause: unknown) => {
          if (generation.current !== token) return;
          setOutcome({
            query: trimmed,
            hits: [],
            error: cause instanceof Error ? cause.message : String(cause),
          });
        },
      );
    }, SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [trimmed]);

  const rows = hits.map((hit, index) => ({ hit, key: `${hit.cfi}:${index}` }));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* `py-3`, not `pb-3`: the field sits directly under the drawer's hairline,
          and with no top inset its rim ran into the rule. Same on the shelf's
          search page, where the gap only reads as more air under the header. */}
      <div className="px-4 py-3">
        <div className="relative">
          <MagnifyingGlass
            size={14}
            className="text-text-3 pointer-events-none absolute top-1/2 left-3 -translate-y-1/2"
          />
          <GlassInput
            ref={inputRef}
            value={needle}
            onChange={(event) => {
              setNeedle(event.target.value);
              onNeedleChange?.(event.target.value);
            }}
            placeholder="搜索正文"
            aria-label="搜索正文"
            className="pr-8 pl-8"
          />
          {needle.length > 0 && (
            <button
              type="button"
              aria-label="清除搜索"
              onClick={() => {
                setNeedle("");
                onNeedleChange?.("");
              }}
              className="focus-visible:focus-ring text-text-3 hover:text-text-1 absolute top-1/2 right-2 -translate-y-1/2 transition-colors"
            >
              <X size={13} />
            </button>
          )}
        </div>
        {onClearMarks && rows.length > 0 && (
          <div className="mt-2 flex justify-end">
            <button
              type="button"
              aria-label="清除标记"
              onClick={onClearMarks}
              disabled={marksHidden}
              className={`focus-visible:focus-ring text-text-3 press rounded-full px-2 py-1 text-[11.5px] disabled:opacity-50`}
            >
              清除标记
            </button>
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {trimmed.length === 0 ? (
          <p className="text-text-3 text-[13px] leading-relaxed">
            输入关键词检索当前书籍，匹配内容将在正文中高亮显示；点击检索结果可定位至对应位置。
          </p>
        ) : pending ? (
          <p className="text-text-3 text-[13px]">正在检索…</p>
        ) : failed !== null ? (
          <p className="text-danger text-[13px] leading-relaxed">检索失败：{failed}</p>
        ) : rows.length === 0 ? (
          <p className="text-text-3 text-[13px]">没有找到「{trimmed}」。</p>
        ) : (
          <ul className="space-y-3">
            {rows.map(({ hit, key }) => (
              <li key={key} className="border-hairline border-b pb-3 last:border-0 last:pb-0">
                <button
                  type="button"
                  onClick={() => onPick(hit.cfi)}
                  className="focus-visible:focus-ring hover:bg-surface-1 -mx-1 w-full rounded-md px-1 py-0.5 text-left transition-colors"
                >
                  {hit.label !== "" && <p className="text-text-3 text-xs">{hit.label}</p>}
                  <p className="text-text-1 mt-1 text-[13px] leading-relaxed">
                    {hit.pre}
                    <mark className="search-hit">{hit.match}</mark>
                    {hit.post}
                  </p>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
