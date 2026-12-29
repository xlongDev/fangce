import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { ipc, isDesktopRuntime } from "@/lib/ipc";
import { demoEnabled, demoProposals } from "@/lib/demo";
import { showToast } from "@/stores/toasts";
import type {
  Candidate,
  CustomSourceDef,
  MetadataFill,
  Proposal,
  TitleProposal,
  TitleRename,
} from "@/types/ipc";

/** A source key: `douban` / `neodb`, or a reader-defined source's row id. */
export type Source = string;

/** Reader-defined catalogues, definitions included for the plugin page. */
export function useMetadataSources() {
  return useQuery({
    queryKey: ["metadata", "sources"],
    queryFn: () => (isDesktopRuntime ? ipc.metadataSourceList() : Promise.resolve([])),
    enabled: isDesktopRuntime,
    staleTime: 5 * 60_000,
  });
}

export function useSaveMetadataSource() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, def }: { id: string | null; def: CustomSourceDef }) =>
      ipc.metadataSourceSave(id, def),
    meta: { silent: true },
    onSuccess: () => client.invalidateQueries({ queryKey: ["metadata", "sources"] }),
  });
}

export function useDeleteMetadataSource() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => ipc.metadataSourceDelete(id),
    meta: { silent: true },
    onSuccess: () => client.invalidateQueries({ queryKey: ["metadata", "sources"] }),
  });
}

/**
 * Asks one catalogue about one book.
 *
 * A mutation rather than a query: it runs when the reader presses a source's
 * button, not when the sheet opens. A query would fire on every book the sheet
 * is opened for — a network round trip per edit, most of them for books whose
 * metadata the reader has no intention of touching.
 *
 * The source is a parameter and not a chain: the two answer differently —
 * Douban has Chinese coverage and no ISBN, NeoDB has both and needs a proxy —
 * and comparing them is the reason there are two buttons.
 */
export function useMetadataSearch() {
  return useMutation<
    Candidate[],
    Error,
    { id: string; source: Source; title?: string | null; authors?: string[] | null }
  >({
    // `title`/`authors` 是表单里当前的字（例如 AI 识别出的干净书名）；不传就按
    // 库里存的查。读者改了书名再点查豆瓣，查的应该是他眼前这行字。
    mutationFn: ({ id, source, title, authors }) =>
      ipc.metadataSearch(id, source, title ?? null, authors ?? null),
  });
}

/**
 * What a fill would add to these books, without writing anything.
 *
 * A query rather than a mutation: the dialog opens on a selection, and the
 * answer is keyed by that selection — reopening the same batch should show what
 * it showed a minute ago instead of asking the catalogue again.
 */
export function useMetadataPropose(ids: string[], enabled: boolean, replaceCovers = false) {
  const demo = demoEnabled();
  return useQuery<Proposal[]>({
    // The switch is part of the question, so it is part of the key: turning it
    // on has to ask the catalogue again, not show the previous answer with a
    // different label.
    queryKey: ["metadata", "propose", demo, replaceCovers, ids],
    queryFn: () => (demo ? demoProposals(ids) : ipc.metadataPropose(ids, replaceCovers)),
    enabled: enabled && ids.length > 0 && (isDesktopRuntime || demo),
    // A batch of thirty is thirty requests to somebody else's server. The
    // answer does not change while the dialog is open, and asking twice for a
    // reader who closed and reopened it is rude.
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/**
 * A catalogue's cover, as a data URL, for showing it before anything is saved.
 *
 * Its own key rather than the proposal's: the same picture is asked for by a
 * candidate row and by an expanded batch row, and it must be fetched once. A
 * cover URL names one picture and that picture does not change, so the cache
 * never goes stale — a reopened dialog shows what it showed a minute ago
 * without asking anybody's server again.
 *
 * `enabled` is the caller's throttle. The single-book list shows three
 * candidates and fetches all three; the batch list can hold forty rows, and a
 * closed row has no reason to cost a request.
 */
export function useCoverPreview(url: string | null | undefined, enabled: boolean) {
  return useQuery<string>({
    queryKey: ["metadata", "cover", url],
    queryFn: () => ipc.metadataCoverPreview(url!),
    enabled: enabled && !!url && isDesktopRuntime,
    staleTime: Infinity,
    // A thumbnail that will not load is not a reason to ask again — the URL
    // names one file, and the answer will be the same. The row keeps its
    // placeholder, and the reader can still apply.
    retry: false,
  });
}

/**
 * A local image the reader picked, as a data URL, for the sheet to show before
 * 保存. A mutation because it runs on a file-pick, not on open — and because a
 * path read is a one-off, not a cacheable question the way a cover URL is.
 */
export function useLocalCoverPreview() {
  return useMutation<string, Error, string>({
    mutationFn: (path) => ipc.coverPreviewFile(path),
  });
}

/** Writes the proposals the reader accepted. One transaction, one log entry. */
export function useMetadataApply() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (items: MetadataFill[]) =>
      demoEnabled() ? Promise.resolve(items.length) : ipc.metadataApply(items),
    onSuccess: (written) => {
      showToast("success", `补全了 ${written} 本`);
      void queryClient.invalidateQueries({ queryKey: ["books"] });
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
      // The proposals were computed against metadata that no longer exists.
      void queryClient.invalidateQueries({ queryKey: ["metadata", "propose"] });
    },
  });
}

/**
 * Title choices for the fill sheet's 改书名 switch. Not `useMetadataPropose`:
 * a fill's answer is "what is missing", a rename's answer is "what this book is
 * called", and the rows that show them make different promises.
 *
 * `enabled` is the switch itself. Turning it on must not reuse an answer cached
 * before the reader asked for renames — the fill and the title lookups are two
 * different catalogues' questions, and only the second one writes a title.
 */
export function useTitleProposals(ids: string[], enabled = true) {
  return useQuery<TitleProposal[]>({
    queryKey: ["metadata", "titles", ids],
    queryFn: () => ipc.metadataProposeTitles(ids),
    enabled: enabled && ids.length > 0 && isDesktopRuntime,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** Writes only the titles the reader ticked. One transaction, one undo. */
export function useTitleApply() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (items: TitleRename[]) => ipc.metadataApplyTitles(items),
    onSuccess: (written) => {
      showToast("success", `改了 ${written} 本书名`);
      void queryClient.invalidateQueries({ queryKey: ["books"] });
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
      void queryClient.invalidateQueries({ queryKey: ["metadata", "titles"] });
    },
  });
}
