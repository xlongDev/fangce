import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  demoEnabled,
  demoGlossary,
  demoGlossaryApply,
  demoGlossaryDelete,
  demoGlossarySet,
  demoGlossarySuggest,
} from "@/lib/demo";
import { ipc, isDesktopRuntime } from "@/lib/ipc";
import type { GlossaryTerm } from "@/types/ipc";

/** `?demo=1` answers from canned terms; the shipped app always asks Rust. */
const demo = !isDesktopRuntime && demoEnabled();

/** One book's preferred renderings. Shared with the translation popup so a
 *  saved term invalidates both the panel and an open translation. */
export function useGlossary(bookId: string) {
  return useQuery<GlossaryTerm[]>({
    queryKey: ["glossary", bookId],
    queryFn: () => (demo ? Promise.resolve(demoGlossary()) : ipc.glossaryList(bookId)),
    staleTime: 30_000,
  });
}

/** Read-only: the model only proposes pairs. */
export function useSuggestGlossary(bookId: string) {
  return useMutation<GlossaryTerm[], Error, void>({
    mutationFn: () => (demo ? Promise.resolve(demoGlossarySuggest()) : ipc.glossarySuggest(bookId)),
    // The error sits under the button that caused it and names the settings
    // group to fix, so a global toast would be a second, vaguer copy.
    meta: { silent: true },
  });
}

/** The reader's 应用 is the only write path for AI suggestions. */
export function useApplyGlossary(bookId: string) {
  const query = useQueryClient();
  return useMutation<number, Error, GlossaryTerm[]>({
    mutationFn: (terms) =>
      demo ? Promise.resolve(demoGlossaryApply(terms)) : ipc.glossaryApply(bookId, terms),
    onSuccess: () => {
      void query.invalidateQueries({ queryKey: ["glossary", bookId] });
      void query.invalidateQueries({ queryKey: ["operations"] });
    },
  });
}

export function useSetGlossaryTerm(bookId: string) {
  const query = useQueryClient();
  return useMutation<GlossaryTerm[], Error, { source: string; target: string }>({
    mutationFn: ({ source, target }) =>
      demo
        ? Promise.resolve(demoGlossarySet(source, target))
        : ipc.glossarySet(bookId, source, target),
    onSuccess: () => {
      void query.invalidateQueries({ queryKey: ["glossary", bookId] });
      void query.invalidateQueries({ queryKey: ["operations"] });
    },
  });
}

export function useDeleteGlossaryTerm(bookId: string) {
  const query = useQueryClient();
  return useMutation<GlossaryTerm[], Error, string>({
    mutationFn: (source) =>
      demo ? Promise.resolve(demoGlossaryDelete(source)) : ipc.glossaryDelete(bookId, source),
    onSuccess: () => {
      void query.invalidateQueries({ queryKey: ["glossary", bookId] });
      void query.invalidateQueries({ queryKey: ["operations"] });
    },
  });
}
