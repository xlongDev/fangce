import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useTauriEvent } from "@/hooks/useTauriEvent";
import { desktopQuery, ipc, onSummaryProgress } from "@/lib/ipc";
import { showToast } from "@/stores/toasts";
import type { ChapterSummary, SummaryProgress } from "@/types/ipc";

/**
 * Every chapter in the book, with whatever summaries exist.
 *
 * No `upto` in the key: the outline does not change as the reader turns pages,
 * so a page turn must not refetch the list. Recap and brief still take the
 * reader's position separately — only the chapter list is a whole-book view.
 */
export function useChapterSummaries(bookId: string) {
  return useQuery({
    queryKey: ["summary", "list", bookId],
    queryFn: desktopQuery<ChapterSummary[]>([], () => ipc.chapterSummaries(bookId)),
    staleTime: 10_000,
  });
}

/** Summarises every chapter that has none, tracking progress. */
export function useSummaryBuild(bookId: string) {
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<SummaryProgress | null>(null);

  useTauriEvent(onSummaryProgress, setProgress);

  const build = useMutation({
    mutationFn: () => ipc.chapterSummaryBuild(bookId),
    onSuccess: (report) => {
      // A chapter the model could not summarise is skipped rather than failing
      // the run, so the panel can be thinner than the book. Silence would leave
      // the reader wondering why one chapter stays blank.
      if (report.skipped > 0) {
        showToast(
          "error",
          `${report.total} 章里有 ${report.skipped} 章没能写出来，可以再点一次补齐。`,
        );
      }
    },
    onSettled: () => {
      setProgress(null);
      queryClient.invalidateQueries({ queryKey: ["summary"] });
    },
  });

  return { build, progress };
}
