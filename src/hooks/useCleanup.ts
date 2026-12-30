import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { ipc, isDesktopRuntime } from "@/lib/ipc";
import type {
  CleanupApply,
  CleanupSuggestion,
  ImprintSuggestion,
  PlaceholderFix,
} from "@/types/ipc";

/** Books whose author list still carries a placeholder. Read-only, desktop only. */
export function usePlaceholderAuthors(open: boolean) {
  return useQuery<PlaceholderFix[]>({
    queryKey: ["books", "placeholderAuthors"],
    queryFn: () => ipc.bookPlaceholderAuthors(),
    enabled: open && isDesktopRuntime,
  });
}

/** Drops the placeholders in one transaction; the log entry makes it undoable. */
export function useCleanPlaceholderAuthors() {
  const queryClient = useQueryClient();
  return useMutation<number, Error, void>({
    mutationFn: () => ipc.bookCleanPlaceholderAuthors(),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["books"] });
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
    },
  });
}

/** 单本识别（编辑信息对话框里用）：拆书名、副标题、作者，只返回建议，不写库。 */
export function useCleanupOne() {
  return useMutation<CleanupSuggestion, Error, string>({
    mutationFn: (id) => ipc.aiCleanBook(id),
  });
}

/** 单本提取版权页：读书的前几页，抽出出版社、出版年、ISBN 与简介，只返回建议，不写库。 */
export function useImprintOne() {
  return useMutation<ImprintSuggestion, Error, string>({
    mutationFn: (id) => ipc.aiImprintBook(id),
  });
}

/** Writes the rows the reader kept. One transaction on the Rust side. */
export function useApplyCleanup() {
  const queryClient = useQueryClient();
  return useMutation<number, Error, CleanupApply[]>({
    mutationFn: (items) => ipc.aiCleanApply(items),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["books"] });
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
    },
  });
}
