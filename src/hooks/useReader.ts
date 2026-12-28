import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { ipc } from "@/lib/ipc";
import { DEMO_PDF_ID, demoBooks, demoChapter, demoEnabled, demoPdfToc, demoToc } from "@/lib/demo";
import { readPdfOutline, type PdfOutlineItem } from "@/lib/pdf";
import type { BookImage, BookSummary, ChapterMeta } from "@/types/ipc";
import { showToast } from "@/stores/toasts";

/** A single book for the reader header. */
export function useBook(id: string | null) {
  return useQuery({
    queryKey: ["book", id],
    queryFn: () => {
      if (!id) return Promise.resolve(null);
      if (demoEnabled()) {
        return Promise.resolve(demoBooks.find((book) => book.id === id) ?? null);
      }
      return ipc.bookGet(id);
    },
    enabled: id !== null,
    staleTime: 30_000,
  });
}

/** Chapter metadata (no bodies) for a book. */
export function useReaderToc(bookId: string | null) {
  return useQuery({
    queryKey: ["reader", "toc", bookId],
    queryFn: () => {
      if (!bookId) return Promise.resolve<ChapterMeta[]>([]);
      if (demoEnabled()) return Promise.resolve(bookId === DEMO_PDF_ID ? demoPdfToc : demoToc);
      return ipc.readerToc(bookId);
    },
    enabled: bookId !== null,
    staleTime: 60_000,
  });
}

/**
 * Rebuilds the chapter index from the book's outline.
 *
 * Books imported before the EPUB parser followed the outline kept spine
 * sections — covers, CIP pages — that the reader's own table of contents never
 * lists. The source file is untouched; summaries are keyed by chapter index
 * and are dropped by the backend because their indices would now name
 * different chapters. Every list derived from chapters is refreshed here.
 */
export function useReaderReindex(bookId: string, onReindexed?: (count: number) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => ipc.readerReindex(bookId),
    onSuccess: (chapters) => {
      void queryClient.invalidateQueries({ queryKey: ["reader", "toc", bookId] });
      void queryClient.invalidateQueries({ queryKey: ["summary", "list", bookId] });
      void queryClient.invalidateQueries({ queryKey: ["book", bookId] });
      showToast("success", `已按目录重建 ${chapters.length} 章`);
      onReindexed?.(chapters.length);
    },
  });
}

/** The body of one chapter, shared with callers that need to ensure a page's
 *  text is cached before acting on it (PDF 「朗读此处」 on another sheet). */
export function chapterQueryOptions(bookId: string | null, idx: number | null) {
  return {
    queryKey: ["reader", "chapter", bookId, idx],
    queryFn: () => {
      if (!bookId || idx === null) return Promise.resolve(null);
      if (demoEnabled()) return Promise.resolve(demoChapter(idx));
      return ipc.readerChapter(bookId, idx);
    },
    staleTime: 60_000,
  };
}

/** The body of one chapter. */
export function useChapter(bookId: string | null, idx: number | null) {
  return useQuery({
    ...chapterQueryOptions(bookId, idx),
    enabled: bookId !== null && idx !== null,
  });
}

/** Every image in the book, in reading order, for the lightbox browser. */
export function useBookImages(bookId: string | null) {
  return useQuery({
    queryKey: ["reader", "images", bookId],
    queryFn: () => {
      if (!bookId) return Promise.resolve<BookImage[]>([]);
      return ipc.bookImages(bookId);
    },
    enabled: bookId !== null,
    staleTime: 60_000,
  });
}

/** The PDF's bookmark outline, empty when the document has none. Read by
    pdf.js (the same source readest uses), which resolves named destinations
    and encoded titles that a hand-rolled walker misses. Only queried for PDF
    books (`enabled`), where chapters are pages, not headings. */
export function usePdfOutline(bookId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ["reader", "pdf-outline", bookId],
    queryFn: () => {
      if (!bookId) return Promise.resolve<PdfOutlineItem[]>([]);
      return readPdfOutline(bookId);
    },
    enabled: bookId !== null && enabled,
    staleTime: 60_000,
  });
}

/**
 * Records a reading position. `location` is an opaque CFI for foliate books;
 * leaving it out keeps whatever anchor is already stored.
 *
 * The shelf is unmounted while reading and its list query no longer refetches
 * on every return (see `useBooks`), so the row reading just changed is patched
 * into every cached list here. `repository::set_progress` writes exactly these
 * four columns — patching them keeps the progress bar, the 最近 sort and the
 * next open's resume point honest without sending 3000 rows over IPC again.
 */
export function useSetProgress(bookId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ progress, location }: { progress: number; location?: string }) => {
      if (!bookId) return Promise.resolve();
      return ipc.readerSetProgress(bookId, progress, location ?? null);
    },
    onSuccess: (_result, { progress, location }) => {
      if (!bookId) return;
      const at = Math.floor(Date.now() / 1000);
      queryClient.setQueriesData<BookSummary[]>({ queryKey: ["books", "list"] }, (rows) => {
        if (!rows?.some((row) => row.id === bookId)) return rows;
        return rows.map((row) =>
          row.id === bookId
            ? {
                ...row,
                progress,
                lastReadAt: at,
                location: location ?? row.location,
              }
            : row,
        );
      });
    },
  });
}
