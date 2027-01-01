import { useState } from "react";
import { BookOpen, MagnifyingGlass, X } from "@phosphor-icons/react";

import { GlassButton } from "@/components/glass/button";
import { GlassInput } from "@/components/glass/input";
import { GlassDialog } from "@/components/glass/overlay";
import { authorLine } from "@/features/library/format";
import { matchesPinyinSearch } from "@/features/library/pinyin";
import { buildBookQuery } from "@/features/library/shelfQuery";
import { useBooks } from "@/hooks/useLibrary";
import { cn } from "@/lib/cn";
import { displayTitle } from "@/lib/title";
import type { BookSummary } from "@/types/ipc";

/**
 * Picks the companion book for 对照阅读.
 *
 * The shelf is already loaded and cached by the time a reader opens this, so
 * the search runs over those rows on every keystroke instead of round-tripping
 * to the backend — no debounce, no query key, no spinner.
 */
export function PairPicker({
  open,
  currentId,
  partnerId,
  onPick,
  onClose,
  onExitPair,
}: {
  open: boolean;
  /** The book being read; never offered as its own companion. */
  currentId: string | null;
  /** The book already paired, if any; offered again would be a no-op. */
  partnerId: string | null;
  onPick: (bookId: string) => void;
  onClose: () => void;
  /** Leaves the pair. Shown while a pair is open — the seam's ✕ is the other
   *  way out, and it is invisible until the pointer finds the middle of the
   *  seam, which is a fine affordance once known and a bad one to depend on. */
  onExitPair?: () => void;
}) {
  const booksQuery = useBooks(buildBookQuery("all", "recentlyRead", "", null));
  const books = (booksQuery.data ?? []).filter(
    (book) => book.id !== currentId && book.id !== partnerId,
  );

  return (
    <GlassDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="对照阅读"
      description="选一本书，与当前这本并排阅读。两本书各自记住阅读位置，互不打扰。"
      widthClass="w-[min(92vw,520px)]"
    >
      {/* Mounted inside the dialog, so closing it drops the query — reopening
          always starts from the full list. */}
      <PairPickerBody books={books} onPick={onPick} onExitPair={onExitPair} />
    </GlassDialog>
  );
}

/** One candidate row: the 44px cover plus `py-2` above and below. */
const ROW_PX = 60;
const ROW_GAP_PX = 4;
/** One line of the empty-state copy with its `py-8`. */
const EMPTY_PX = 84;

function PairPickerBody({
  books,
  onPick,
  onExitPair,
}: {
  books: BookSummary[];
  onPick: (bookId: string) => void;
  onExitPair?: () => void;
}) {
  const [query, setQuery] = useState("");
  /** An IME is mid-composition; an empty result then is not "not found" yet. */
  const [composing, setComposing] = useState(false);
  const needle = query.trim().toLowerCase();
  const visible = needle ? books.filter((book) => matches(book, needle)) : books;
  // Height comes from the full candidate list, not the filtered one, so typing
  // never resizes the dialog; a short shelf still gets a compact box.
  const listHeight = Math.max(EMPTY_PX, books.length * (ROW_PX + ROW_GAP_PX) - ROW_GAP_PX);

  return (
    <>
      {books.length > 0 && (
        <div className="relative mb-2">
          <MagnifyingGlass
            size={14}
            className="text-text-3 pointer-events-none absolute top-1/2 left-3 -translate-y-1/2"
          />
          <GlassInput
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索书名或作者"
            aria-label="搜索书名或作者"
            autoComplete="off"
            className="pr-8 pl-8"
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              // An IME uses Enter to commit its candidate; only a real Enter
              // opens the first match.
              if (event.nativeEvent.isComposing) return;
              const first = visible[0];
              if (!first) return;
              event.preventDefault();
              onPick(first.id);
            }}
          />
          {query && (
            <button
              type="button"
              aria-label="清除搜索"
              onClick={() => setQuery("")}
              className="text-text-3 hover:text-text-1 focus-visible:focus-ring absolute top-1/2 right-2 -translate-y-1/2 rounded"
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}
      <div className="-mx-1 overflow-y-auto px-1" style={{ height: listHeight, maxHeight: "50vh" }}>
        {books.length === 0 ? (
          <p className="text-text-3 flex h-full items-center justify-center px-2 text-center text-sm">
            书库里还没有别的书
          </p>
        ) : visible.length === 0 ? (
          // While the IME is composing, a miss is provisional — wait for the
          // committed text instead of flashing 没有找到.
          composing ? null : (
            <p className="text-text-3 flex h-full items-center justify-center px-2 text-center text-sm">
              没有找到「{query.trim()}」
            </p>
          )
        ) : (
          <ul className="flex flex-col gap-1">
            {visible.map((book) => (
              <li key={book.id}>
                <PairRow book={book} onPick={() => onPick(book.id)} />
              </li>
            ))}
          </ul>
        )}
      </div>
      {onExitPair && (
        <div className="border-hairline mt-3 flex items-center justify-between gap-3 border-t pt-3">
          <p className="text-text-3 text-xs">现在两本书并排阅读</p>
          <GlassButton variant="subtle" size="sm" onClick={onExitPair}>
            <X size={13} /> 退出对照阅读
          </GlassButton>
        </div>
      )}
    </>
  );
}

/** Full title and authors — the row shows `displayTitle`, but the part it
 *  trimmed is still worth matching. Same pinyin rule as the shelf's search. */
function matches(book: BookSummary, needle: string): boolean {
  return (
    matchesPinyinSearch(book.title, needle) ||
    book.authors.some((author) => matchesPinyinSearch(author, needle))
  );
}

/** One candidate book: cover, title, and how far into it the reader is. */
function PairRow({ book, onPick }: { book: BookSummary; onPick: () => void }) {
  const progress = book.progress ?? 0;
  return (
    <button
      type="button"
      onClick={onPick}
      className={cn(
        "focus-visible:focus-ring flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left",
        "hover:bg-surface-1 transition-colors",
      )}
    >
      <span className="glass flex h-11 w-8 shrink-0 items-center justify-center overflow-hidden rounded">
        {book.coverUrl ? (
          <img src={book.coverUrl} alt="" loading="lazy" className="h-full w-full object-cover" />
        ) : (
          <BookOpen size={16} weight="duotone" className="text-text-3" />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-text-1 block truncate text-sm font-medium">
          {displayTitle(book.title)}
        </span>
        <span className="text-text-3 mt-0.5 block truncate text-xs">
          {authorLine(book) || "未知作者"}
          {` · ${book.format.toUpperCase()}`}
          {progress > 0 && ` · 已读 ${Math.round(progress * 100)}%`}
        </span>
      </span>
    </button>
  );
}
