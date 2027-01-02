import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { desktopQuery, ipc, isDesktopRuntime, onDeleteProgress, onImportProgress } from "@/lib/ipc";
import { demoBooks, demoEnabled, demoFacets, demoLibraryStats } from "@/lib/demo";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { renderFirstPagePng } from "@/lib/pdf";
import { useBackupRun } from "@/stores/backupRun";
import { showToast } from "@/stores/toasts";
import type {
  BookInfoSummary,
  CleanupResult,
  CoverManagerData,
  CoverOpResult,
  BookMetadataPatch,
  BookQuery,
  BookSummary,
  DeleteProgress,
  ImportProgress,
  LibraryFacets,
  Operation,
  StorageSummary,
} from "@/types/ipc";

/** A pre-delete snapshot borrows the backup pill; drop it when the delete settles. */
function settleDelete(invalidate: () => void) {
  useBackupRun.getState().clear();
  invalidate();
}

/**
 * 最近 and 收藏 are subsets of the shelf, not separate reads. Fetching them
 * under their own keys made every tab switch ship the same 3450 rows again;
 * the shared query below is cached once and narrowed here instead.
 */
const SHELF_SELECT: Record<
  NonNullable<BookQuery["filter"]>,
  (rows: BookSummary[]) => BookSummary[]
> = {
  all: (rows) => rows,
  recent: (rows) => rows.filter((book) => book.lastReadAt != null),
  favorites: (rows) => rows.filter((book) => book.favorite),
};

/** Shelf contents for one filter/sort/search combination. */
export function useBooks(query: BookQuery) {
  // Only the two shelf subsets share a fetch. Search, labels, filters and the
  // bin keep their own query keys, so they never borrow the wrong rows.
  const fetchQuery = useMemo<BookQuery>(
    () =>
      query.filter === "recent" || query.filter === "favorites"
        ? { ...query, filter: "all" }
        : query,
    [query],
  );
  return useQuery<BookSummary[]>({
    // Keyed on the fetch, not the tab: narrowing a cached shelf costs one
    // filter pass here instead of another IPC round trip.
    queryKey: ["books", "list", fetchQuery],
    queryFn: () => {
      // `?demo=1` is the sample shelf, and an explicit one: without it the web
      // build reads the books the reader imported here (IndexedDB), the same
      // way the desktop reads its own.
      //
      // The bin answers empty: the fixture is a shelf, and a demo that showed
      // the whole library under 回收站 would be showing something the real one
      // never would.
      if (demoEnabled()) return Promise.resolve(fetchQuery.trash ? [] : demoBooks);
      return ipc.bookList(fetchQuery);
    },
    select: query.filter === undefined ? undefined : SHELF_SELECT[query.filter],
    // Switching filters changes the subset. Without a placeholder the shelf
    // shows a six-tile skeleton for a frame, which collapses the list's height
    // and clamps the scroller's scrollTop to the top.
    placeholderData: keepPreviousData,
    // The shelf unmounts for the whole time a book is open, and a reading
    // session is longer than the old 10s window. So every 返回 refetched the
    // entire shelf — on a 3000-book library that is 3000 rows over IPC, in the
    // same commit that is already rebuilding the grid. Writes from the shelf
    // (import/edit/delete/tag/cover) invalidate explicitly, and `useSetProgress`
    // patches the one row reading changed, so there is no freshness to buy by
    // refetching on every return. Invalidation still overrides `Infinity`:
    // an explicitly invalidated query is stale and refetches on remount.
    staleTime: Infinity,
  });
}

/**
 * The counts behind the shelf's 筛选 panel, for the query on screen.
 *
 * Takes the same `BookQuery` the shelf is showing rather than the shelf's
 * unfiltered state: a facet is only honest next to the filters it is counted
 * against. Shares the `["books"]` prefix, so every existing invalidation —
 * import, edit, delete, tag change — refreshes it too.
 */
export function useBookFacets(query: BookQuery) {
  return useQuery<LibraryFacets>({
    queryKey: ["books", "facets", query],
    queryFn: () => {
      if (demoEnabled()) return Promise.resolve(demoFacets);
      return ipc.bookFacets(query);
    },
    // Same reason as `useBooks`: this is another whole-library pass, and the
    // dimensions it counts only change through a write that invalidates.
    staleTime: Infinity,
  });
}

/** Aggregate counts for the shelf header. */
export function useLibraryStats() {
  return useQuery({
    queryKey: ["books", "stats"],
    queryFn: () => {
      if (demoEnabled()) return Promise.resolve(demoLibraryStats);
      return ipc.bookStats();
    },
    // Another whole-library aggregate. Reading changes reading time, which the
    // 统计 page asks its own query for — the shelf header need not re-aggregate
    // 3000 books just because a reader came back.
    staleTime: Infinity,
  });
}

/** Per-book footprint facts for the info sheet. Only the desktop reports real
    counts (they come from SQLite); the browser build has no such aggregation,
    so it gets a zeroed shape rather than a broken query. Keyed by id, and kept
    under the shared `["books"]` prefix so any shelf change refreshes it. */
export function useBookInfo(id: string | null) {
  return useQuery<BookInfoSummary | null>({
    queryKey: ["books", "info", id],
    queryFn: desktopQuery<BookInfoSummary | null>(null, () => ipc.bookInfo(id ?? "")),
    enabled: id !== null,
    staleTime: 10_000,
  });
}

/** Whole-library storage breakdown for the stats page. Directory walks are a
    desktop-only concern; the browser build shows the offline (zeroed) report.
    Same rationale as `useFacets`: a whole-library pass measured on disk, and
    bytes only change through a write that invalidates the `["books"]` prefix.
    `enabled` lets the caller wait out the page entrance — the measurement
    reads gigabytes and should not compete with the arrival animation. */
export function useStorage(enabled = true) {
  return useQuery<StorageSummary>({
    queryKey: ["books", "storage"],
    queryFn: desktopQuery<StorageSummary>(EMPTY_STORAGE, () => ipc.bookStorage()),
    staleTime: Infinity,
    enabled,
  });
}

const EMPTY_STORAGE: StorageSummary = {
  booksBytes: 0,
  coversBytes: 0,
  databaseBytes: 0,
  totalBytes: 0,
  byFormat: [],
  topBooks: [],
  orphanCoversBytes: 0,
  orphanCoversCount: 0,
  chapterBytes: 0,
  ngramBytes: 0,
  strippedBooks: 0,
};

const EMPTY_COVERS: CoverManagerData = {
  active: [],
  retired: [],
  activeBytes: 0,
  retiredBytes: 0,
  history: [],
  orphans: [],
  orphanBytes: 0,
  duplicateGroups: [],
  duplicateBytes: 0,
};

/** Everything the 设置 › 封面管理 section shows. Desktop-only: the browser
    has no covers directory to walk, so it gets an empty manager rather than a
    query it cannot answer (see `desktopQuery`). */
export function useCovers() {
  return useQuery<CoverManagerData>({
    queryKey: ["covers", "manager"],
    queryFn: desktopQuery<CoverManagerData>(EMPTY_COVERS, () => ipc.coverList()),
    staleTime: 15_000,
  });
}

/** Retire / restore / purge all change both the covers directory and the book
    rows, so every one refreshes the manager, the shelf and storage together. */
function useCoverMutation(fn: (keys: string[]) => Promise<CoverOpResult>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (result) => {
      const word = result.skipped > 0 ? `，跳过 ${result.skipped} 张` : "";
      showToast("success", `已处理 ${result.done} 张封面${word}`);
      void queryClient.invalidateQueries({ queryKey: ["covers"] });
      void queryClient.invalidateQueries({ queryKey: ["books"] });
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
    },
  });
}

export function useRetireCovers() {
  return useCoverMutation((keys) => ipc.coverRetire(keys));
}

export function useRestoreCovers() {
  return useCoverMutation((keys) => ipc.coverRestore(keys));
}

export function usePurgeCovers() {
  return useCoverMutation((keys) => ipc.coverPurge(keys));
}

/** Cleanup / dedupe change files on disk but, unlike retire/restore, do not
 *  move a book between tabs. Both report reclaimed bytes, so the toast says so.
 *  Every one invalidates the storage card too: orphan cleanup removes bytes the
 *  footprint report counted as 「发现无主封面」. */
function useCoverCleanup<TVars>(fn: (vars: TVars) => Promise<CleanupResult>, success: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (result) => {
      showToast(
        "success",
        result.files > 0
          ? `${success} ${result.files} 张，回收 ${formatBytes(result.bytes)}`
          : "没有需要处理的文件",
      );
      void queryClient.invalidateQueries({ queryKey: ["covers"] });
      void queryClient.invalidateQueries({ queryKey: ["books"] });
      void queryClient.invalidateQueries({ queryKey: ["books", "storage"] });
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
    },
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function useCleanupOrphanCovers() {
  return useCoverCleanup<string[]>((keys) => ipc.coverCleanupOrphans(keys), "已清理");
}

export function useDedupeCovers() {
  return useCoverCleanup<{ keeper: string; keys: string[] }>(
    ({ keeper, keys }) => ipc.coverDedupe(keeper, keys),
    "已合并",
  );
}

/** Exports selected covers to a folder picked in the UI. The shelf is not
 *  touched, so nothing to invalidate. */
export function useExportCovers() {
  return useMutation({
    mutationFn: ({ keys, dest }: { keys: string[]; dest: string }) => ipc.coverExport(keys, dest),
  });
}

/** Exports full-resolution embedded covers extracted on demand from source
 *  books. Nothing is written to the library data directory. */
export function useExportOriginalCovers() {
  return useMutation({
    mutationFn: ({ keys, dest }: { keys: string[]; dest: string }) =>
      ipc.coverExportOriginals(keys, dest),
  });
}

function useInvalidateShelf() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ["books"] });
}

/** Book ids whose cover backfill already ran this session, so a failure or a
    slow render never retries in a loop. */
const coverAttempted = new Set<string>();

/**
 * Longer than the 420ms cover flight. The backfill's trailing invalidation
 * refetches the whole shelf; on a first return it used to overlap the flight.
 */
const COVER_REFRESH_DELAY_MS = 600;

/** A PDF's only cover is its first page, which Rust cannot rasterize — so the
    shelf backfills covers by rendering page 1 with pdf.js and handing the PNG
    to `book.cover_save`. Covers freshly imported PDFs too: they appear in the
    list without one and the invalidated query picks the cover up. */
export function usePdfCovers(books: BookSummary[]) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!isDesktopRuntime) return;
    const pending = books.filter(
      (book) => book.format === "pdf" && !book.coverUrl && !coverAttempted.has(book.id),
    );
    if (pending.length === 0) return;
    /**
     * One at a time, and one invalidation for the whole pass.
     *
     * This used to fire every PDF at once and refresh the shelf once per
     * book: a shelf of thirty PDFs parsed thirty documents concurrently (each
     * one a `getDocument` plus a page render) and refetched the same query
     * thirty times. A cover measured 126 ms on WebKit, so the concurrent
     * version spent seconds of it fighting the shelf's own first paint.
     *
     * `coverAttempted` is still written before the work starts, so a failure
     * never retries in a loop, and the cleanup only stops the trailing
     * invalidation — a pass that is already running is allowed to finish.
     */
    let cancelled = false;
    let timer = 0;
    void (async () => {
      for (const book of pending) {
        coverAttempted.add(book.id);
        try {
          const bytes = await renderFirstPagePng(book.id);
          await ipc.bookCoverSave(book.id, Array.from(new Uint8Array(bytes)));
        } catch {
          // Scanned or damaged PDFs simply keep the placeholder cover.
        }
      }
      if (cancelled) return;
      // The invalidation refetches the *whole* shelf — 3000 rows over IPC on a
      // large library — and re-lays out every card. On a first return this
      // landed inside the 420ms cover flight and froze it halfway, which is
      // why the flight was seen only on the second return. The pass runs at
      // most once per book per session (`coverAttempted`), so showing the new
      // cover half a second later costs nothing: by then the flight is over.
      timer = window.setTimeout(() => {
        if (!cancelled) {
          void queryClient.invalidateQueries({ queryKey: ["books"] });
        }
      }, COVER_REFRESH_DELAY_MS);
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [books, queryClient]);
}

/** Imports files by absolute path and refreshes the shelf when done.
 *
 * `password` is only consumed by encrypted `.ctzx` packs; every other format
 * ignores it, so a mixed batch needs at most one prompt.
 */
export function useImportBooks() {
  const invalidate = useInvalidateShelf();
  return useMutation({
    mutationFn: ({
      paths,
      password,
      inPlace,
    }: {
      paths: string[];
      password?: string;
      inPlace?: boolean;
    }) => ipc.bookImport(paths, password ?? null, inPlace ?? false),
    onSettled: invalidate,
  });
}

/** Imports files the browser picked, and refreshes the shelf when done. Same
 *  outcomes as `useImportBooks`, so the sheet that reports them is shared.
 *
 *  `onProgress` is the browser build's stand-in for the desktop's
 *  `book://import-progress` event: one call per file, so the shelf shows each
 *  book as it lands instead of the whole batch arriving at the end. */
export function useImportFiles() {
  const invalidate = useInvalidateShelf();
  const refetch = useShelfRefetch();
  return useMutation({
    mutationFn: (files: File[]) => ipc.bookImportFiles(files, refetch),
    onSettled: invalidate,
  });
}

/** Saves a book's own file: to the path the save dialog gave (desktop), or to
 *  the downloads folder (browser, which ignores the path). Nothing to
 *  invalidate — the shelf is untouched and the bytes were already stored.
 */
export function useExportBookFile() {
  return useMutation({
    mutationFn: ({ id, path = "" }: { id: string; path?: string }) => ipc.bookExport(id, path),
  });
}

/** Saves an EPUB copy with the shelf's metadata written into its OPF. Desktop
 *  only — the browser has no Rust writer and no path to write to. */
export function useExportBookWithMetadata() {
  return useMutation({
    mutationFn: ({ id, path }: { id: string; path: string }) =>
      ipc.bookExportWithMetadata(id, path),
  });
}

/** Writes one book to a `.ctz` / `.ctzx` pack. Nothing to invalidate: the
 * shelf is untouched, the file lands wherever the save dialog pointed.
 */
export function useExportPack() {
  return useMutation({
    mutationFn: ({
      id,
      path,
      password,
      includeAi,
    }: {
      id: string;
      path: string;
      password?: string;
      includeAi: boolean;
    }) => ipc.packExport(id, path, password ?? null, includeAi),
  });
}

export function useDeleteBook() {
  const invalidate = useInvalidateShelf();
  return useMutation({
    mutationFn: (id: string) => ipc.bookDelete(id),
    onSettled: invalidate,
  });
}

/** Deletes a whole selection in one transaction, for the shelf's batch bar.
 *
 * The per-id version refreshed the book list once per book — twenty books
 * meant twenty IPC round trips and twenty invalidations of the same query.
 * While the batch runs, `book://delete-progress` counts it down — see
 * [`useDeleteProgress`]. */
export function useDeleteBooks() {
  const invalidate = useInvalidateShelf();
  return useMutation({
    mutationFn: (ids: string[]) => ipc.bookDeleteMany(ids),
    onSettled: () => settleDelete(invalidate),
  });
}

/** Takes books back out of the bin. One command for one book and for many:
 *  a restore cannot fail half-way through, so there is nothing to batch. */
export function useRestoreBooks() {
  const invalidate = useInvalidateShelf();
  return useMutation({
    mutationFn: (ids: string[]) => ipc.bookRestore(ids),
    onSettled: invalidate,
  });
}

/** Deletes one book and its files for good — only offered from the bin, or from
 *  the shelf when an in-place book is being removed with `deleteSources`. */
export function usePurgeBook() {
  const invalidate = useInvalidateShelf();
  return useMutation({
    mutationFn: ({ id, deleteSources }: { id: string; deleteSources: boolean }) =>
      ipc.bookPurge(id, deleteSources),
    onSettled: () => settleDelete(invalidate),
  });
}

export function usePurgeBooks() {
  const invalidate = useInvalidateShelf();
  return useMutation({
    mutationFn: ({ ids, deleteSources }: { ids: string[]; deleteSources: boolean }) =>
      ipc.bookPurgeMany(ids, deleteSources),
    onSettled: () => settleDelete(invalidate),
  });
}

/** Empties the bin in one transaction, returning how many books went. */
export function useEmptyTrash() {
  const invalidate = useInvalidateShelf();
  return useMutation({
    mutationFn: () => ipc.bookEmptyTrash(),
    onSettled: () => settleDelete(invalidate),
  });
}

/** The library's own record of what changed — 设置 › 操作记录.
 *
 * Deliberately not part of the `["books"]` key space: a log is not shelf data,
 * and invalidating the shelf should not refetch it (nor the reverse). */
export function useOperations(limit = 50) {
  return useQuery<Operation[]>({
    queryKey: ["operations", limit],
    queryFn: () => ipc.opsList(limit),
    // The browser build has no operations table — its writes go to IndexedDB
    // and nothing records them. Asking would be an error the reader cannot act
    // on, so the section says so instead (see `OperationsSection`).
    enabled: isDesktopRuntime,
    staleTime: 10_000,
  });
}

/// Puts back what one logged call changed.
///
/// Invalidates both sides: the log itself (the call is no longer undoable) and
/// the shelf (the books just changed under it).
export function useUndoOperation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (callId: string) => ipc.opsUndo(callId),
    onSuccess: (outcome) => {
      const skipped = outcome.skipped > 0 ? `，${outcome.skipped} 本已不在书库` : "";
      showToast("success", `已撤销 ${outcome.undone} 本${skipped}`);
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
      void queryClient.invalidateQueries({ queryKey: ["books"] });
    },
  });
}

/** Book rows share the `books` prefix with facets, stats and storage — only
 *  the former are arrays of `BookSummary`. */
const isBookRows = (rows: unknown): rows is BookSummary[] =>
  Array.isArray(rows) && rows.every((row) => row && typeof row === "object" && "favorite" in row);
const isBookRowsQuery = (query: { state: { data: unknown } }) => isBookRows(query.state.data);

export function useSetFavorite() {
  const invalidate = useInvalidateShelf();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, favorite }: { id: string; favorite: boolean }) =>
      ipc.bookSetFavorite(id, favorite),
    // The tap is answered by the cache, not by the IPC round trip: waiting for
    // the refetch let the star's animation finish on the old state. A failed
    // write is corrected by the settle refetch below.
    onMutate: async ({ id, favorite }) => {
      await queryClient.cancelQueries({ queryKey: ["books"] });
      queryClient.setQueriesData<BookSummary[]>(
        { queryKey: ["books"], predicate: isBookRowsQuery },
        (rows) => rows?.map((row) => (row.id === id ? { ...row, favorite } : row)),
      );
    },
    onSettled: invalidate,
  });
}

/** Marks a whole selection, in one transaction. Same reason as
 *  [`useDeleteBooks`]. */
export function useSetFavorites() {
  const invalidate = useInvalidateShelf();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ ids, favorite }: { ids: string[]; favorite: boolean }) =>
      ipc.bookSetFavoriteMany(ids, favorite),
    // The merged batch toggle reads its next action from the selection, so a
    // round trip that leaves the old favourite flags in place would label the
    // second click wrongly. Answer from the cache first and roll back if the
    // write fails.
    onMutate: async ({ ids, favorite }) => {
      await queryClient.cancelQueries({ queryKey: ["books"] });
      const selected = new Set(ids);
      const previous = queryClient.getQueriesData<BookSummary[]>({
        queryKey: ["books"],
        predicate: isBookRowsQuery,
      });
      queryClient.setQueriesData<BookSummary[]>(
        { queryKey: ["books"], predicate: isBookRowsQuery },
        (rows) => rows?.map((row) => (selected.has(row.id) ? { ...row, favorite } : row)),
      );
      return { previous };
    },
    onError: (_error, _variables, context) => {
      for (const [key, rows] of context?.previous ?? []) queryClient.setQueryData(key, rows);
    },
    // `?demo=1` serves a fixed fixture on every refetch, so invalidating here
    // would undo the optimistic answer the toggle just showed.
    onSettled: () => {
      if (!demoEnabled()) invalidate();
    },
  });
}

/** Rewrites a book's metadata (title, authors, description, …).
 *
 * The whole form travels, so a half-filled sheet never clears a field it did
 * not show — see `BookMetaDialog`. `onSuccess` rather than `onSettled`: a
 * rejected edit changed nothing, and refetching then would only re-render the
 * shelf with the values the reader was trying to replace.
 */
export function useUpdateBook() {
  const invalidate = useInvalidateShelf();
  const queryClient = useQueryClient();
  return useMutation({
    // The cover travels with the fields — one command, one transaction, one
    // log entry. `null` leaves the picture alone.
    mutationFn: ({
      id,
      patch,
      coverUrl,
      coverPath,
    }: {
      id: string;
      patch: BookMetadataPatch;
      coverUrl?: string | null;
      coverPath?: string | null;
    }) => ipc.bookUpdate(id, patch, coverUrl ?? null, coverPath ?? null),
    onSuccess: (_saved, vars) => {
      invalidate();
      // A picture changed: the manager caches its scan for 15 s, and the log
      // gained the source row it reads. Force both so a jump straight from
      // this save to 封面管理 shows the new cover, not a stale list.
      if (vars.coverUrl || vars.coverPath) {
        void queryClient.invalidateQueries({ queryKey: ["covers"] });
        void queryClient.invalidateQueries({ queryKey: ["operations"] });
      }
    },
  });
}

/** Live import progress from the backend. Returns `null` between batches so
 * the UI can switch between progress and summary states.
 */
export function useImportProgress(): ImportProgress | null {
  const [progress, setProgress] = useState<ImportProgress | null>(null);

  useTauriEvent(onImportProgress, setProgress);

  return progress;
}

/** Live batch-delete progress from the backend. Same shape of contract as
 * [`useImportProgress`]: `null` between batches, and the last count of a
 * finished batch stays readable until the next one starts — which is why the
 * toast that draws it is gated on the mutation being in flight. */
export function useDeleteProgress(): DeleteProgress | null {
  const [progress, setProgress] = useState<DeleteProgress | null>(null);

  useTauriEvent(onDeleteProgress, setProgress);

  return progress;
}

/** How long a burst of import progress is coalesced into one shelf refetch.
 *
 * A 75-book import emits 75 events; refetching the whole book list 75 times is
 * the cost the batch bar's single invalidation was built to avoid. One refetch
 * per quiet stretch keeps the shelf current — a book that lands shows up on
 * its own — while everything inside the window costs a single fetch. The call
 * trails, so the last book of a batch is never stranded inside the window. */
const SHELF_SYNC_MS = 400;

/** A shelf refetch that coalesces bursts — see [`SHELF_SYNC_MS`]. Stable, and
 *  it drops its pending timer when the caller unmounts. */
function useShelfRefetch(): () => void {
  const queryClient = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  return useCallback(() => {
    if (timer.current !== null) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      void queryClient.invalidateQueries({ queryKey: ["books"] });
    }, SHELF_SYNC_MS);
  }, [queryClient]);
}

/** Keeps the shelf current while an import batch runs, so each book appears as
 *  it lands rather than the whole batch arriving at the end.
 *
 *  The desktop emits one `book://import-progress` per file, *after* that
 *  file's transaction commits — so a refetch at that moment sees the book.
 *  The browser build has no event channel (see `onImportProgress`); its twin
 *  reports through the callback `bookImportFiles` takes instead, wired in
 *  [`useImportFiles`]. */
export function useImportShelfSync(): void {
  const refetch = useShelfRefetch();
  useTauriEvent(onImportProgress, refetch);
}
