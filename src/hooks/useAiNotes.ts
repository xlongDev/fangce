import {
  queryOptions,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { demoEnabled, demoNoteDraftApply, demoNoteDraftOne, demoNoteDrafts } from "@/lib/demo";
import { ipc, isDesktopRuntime } from "@/lib/ipc";
import type { AiNoteDraft, AiNoteRun } from "@/types/ipc";

/** `?demo=1` answers from the sample store; the shipped desktop app never does. */
const demo = !isDesktopRuntime && demoEnabled();

/** Asks the model for drafts. A read: nothing is written until 应用 is pressed. */
export function useSuggestNoteDrafts() {
  return useMutation<AiNoteRun, Error, string[]>({
    mutationFn: (ids) => (demo ? Promise.resolve(demoNoteDrafts(ids)) : ipc.notesDraftSuggest(ids)),
  });
}

/** One draft for the passage under an open note field. The field is filled in;
 *  nothing is written until the reader's own 保存 commits it. */
export function useSuggestNoteDraftOne() {
  return useMutation<string, Error, string>({
    mutationFn: (quote) =>
      demo ? Promise.resolve(demoNoteDraftOne(quote)) : ipc.notesDraftOne(quote),
  });
}

/** Writes what the reader kept, then refetches every book's annotation list. */
export function useApplyNoteDrafts() {
  const query = useQueryClient();
  return useMutation<number, Error, AiNoteDraft[]>({
    mutationFn: (items) =>
      demo ? Promise.resolve(demoNoteDraftApply(items)) : ipc.notesDraftApply(items),
    onSuccess: () => {
      void query.invalidateQueries({ queryKey: ["annotations"] });
    },
  });
}

/** Both saved reads are tiny single-row SELECTs. The slow part of opening the
 *  notes page was never the read — it was that these two queries only started
 *  once the book group mounted, at the tail of books → annotations → groups.
 *
 *  Two things make them instant now, and both live here so the keys and
 *  queryFns cannot drift between the prefetch and the reader:
 *   1. a shared `queryOptions` factory, used by both the hook and the warm-up;
 *   2. a `staleTime`: saves invalidate these keys explicitly, so between saves
 *      the cached copy is authoritative — no need to re-ask on every page visit.
 */
const SAVED_STALE = 5 * 60_000;

export const savedRecapOptions = (bookId: string) =>
  queryOptions<string | null>({
    queryKey: ["ai", "recap", bookId],
    queryFn: () => (isDesktopRuntime ? ipc.notesRecapGet(bookId) : Promise.resolve(null)),
    enabled: isDesktopRuntime && bookId !== "",
    staleTime: SAVED_STALE,
  });

export const savedStructuredOptions = (bookId: string) =>
  queryOptions<string | null>({
    queryKey: ["ai", "structured", bookId],
    queryFn: () => (isDesktopRuntime ? ipc.notesStructuredGet(bookId) : Promise.resolve(null)),
    enabled: isDesktopRuntime && bookId !== "",
    staleTime: SAVED_STALE,
  });

/** The review this reader saved for one book, if any. Desktop only: the
 *  browser build has no settings table and never calls into Tauri. */
export function useSavedRecap(bookId: string) {
  return useQuery(savedRecapOptions(bookId));
}

/** The last complete sectioned notes for one book. Separate from the saved
 *  one-paragraph review: the backend writes this on completion, and the export
 *  switch decides whether it leaves the app. */
export function useSavedStructured(bookId: string) {
  return useQuery(savedStructuredOptions(bookId));
}

/** Fires both saved reads for every visible book the moment the shelf arrives,
 *  alongside the annotation queries — not after them. By the time a BookSection
 *  mounts, the exact same keys are already in flight or cached, so the two AI
 *  cards paint from cache instead of adding a serial round-trip at the end of
 *  the waterfall. Returns nothing: the hooks below read the shared cache. */
export function usePrefetchSavedAi(bookIds: readonly string[]) {
  useQueries({
    queries: bookIds.flatMap((id) => [savedRecapOptions(id), savedStructuredOptions(id)]),
  });
}

/** Saves the preview only when the reader presses 保存 — the model itself
 *  never writes. Invalidates the saved copy so the label switches to 已保存. */
export function useSaveRecap() {
  const query = useQueryClient();
  return useMutation<null, Error, { bookId: string; text: string }>({
    mutationFn: ({ bookId, text }) =>
      isDesktopRuntime ? ipc.notesRecapSave(bookId, text) : Promise.resolve(null),
    onSuccess: (_saved, { bookId }) => {
      void query.invalidateQueries({ queryKey: ["ai", "recap", bookId] });
      void query.invalidateQueries({ queryKey: ["operations"] });
    },
  });
}
