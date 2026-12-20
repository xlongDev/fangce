import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { ipc } from "@/lib/ipc";

/**
 * How long typing settles before a query is sent.
 *
 * The search scans chapter bodies (see `retrieval/search.rs`): ~17 s over a
 * 1.7 GB library, or milliseconds when scoped to a set of books. Far too
 * expensive for one query per keystroke — four characters typed quickly would
 * queue four full scans back to back. 150 ms keeps a burst to one query; a
 * reader who types and stops sees results once, and a slow typer still sees
 * them as they go.
 */
const SETTLE_MS = 150;

/** `value`, once it has stopped changing for `delay`. The first value is
 *  immediate, so a panel that opens with a query already in it does not wait. */
function useSettled(value: string, delay: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setSettled(value), delay);
    return () => window.clearTimeout(id);
  }, [value, delay]);
  return settled;
}

/**
 * Chapters whose text contains `needle`, spread across the books that hold it.
 *
 * The query key is the settled needle plus its scope, so a burst of keystrokes
 * is one cache entry rather than four that are immediately stale — and a
 * scope change never borrows another scope's hits.
 */
export function useSearch(
  needle: string,
  bookId: string | null,
  bookIds: string[] | null = null,
  enabled = true,
) {
  const trimmed = needle.trim();
  const settled = useSettled(trimmed, SETTLE_MS);
  // `null` means no scope. An explicit empty array means "this scope contains
  // no books" and must stay empty: sending it to the backend would read as
  // no scope and silently search the whole library.
  const emptyScope = bookIds !== null && bookIds.length === 0;
  return useQuery({
    queryKey: ["search", settled, bookId, bookIds],
    queryFn: () => {
      return ipc.searchQuery(settled, bookId, bookIds, null);
    },
    enabled: enabled && settled.length > 0 && !emptyScope,
    staleTime: 10_000,
  });
}
