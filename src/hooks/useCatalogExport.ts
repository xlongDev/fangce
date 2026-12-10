import { useMutation, useQueryClient } from "@tanstack/react-query";

import { ipc } from "@/lib/ipc";
import type { BatchExportKind, BackupProgress } from "@/lib/bindings";
import { useBackupRun } from "@/stores/backupRun";

/**
 * The shelf's inventory as a CSV at a path the save panel chose.
 *
 * Runs through the same shell notification as backup: the command writes the
 * whole shelf off-thread, and the settings row is easy to leave while it runs.
 * There is no Rust progress event for this export, so the hook reports one
 * 「准备中」 phase up front — after that the pill shows the result from the
 * mutation lifecycle (`onSettled` keeps a late event from reviving it).
 *
 * shortcut: 与备份共用同一个 store/slot，两者同时跑时后启动的会盖掉前一个；真需要并发再拆 store 与槽位。
 */
export function useCatalogExport() {
  return useMutation({
    mutationFn: (path: string) => ipc.libraryExportCatalog(path),
    onMutate: () => {
      const progress: BackupProgress = {
        runId: `catalog-${Date.now()}`,
        phase: "prepare",
        done: 0,
        total: 0,
        bytesDone: 0,
        bytesTotal: 0,
        label: "正在导出书单…",
      };
      useBackupRun.getState().start();
      useBackupRun.getState().report(progress);
    },
    onSuccess: (count) => {
      const detail =
        count === 0 ? "书架是空的，已写出一张只有表头的 CSV。" : `已导出 ${count} 本书。`;
      useBackupRun.getState().finish({ tone: "success", title: "书单已导出", detail });
    },
    onError: (error) => {
      useBackupRun.getState().finish({
        tone: "error",
        title: "书单导出失败",
        detail: String(error),
      });
    },
    onSettled: () => useBackupRun.getState().clear(),
    meta: { silent: true },
  });
}

/**
 * One book as one row of the same table. The card's export menu opens the
 * save panel; this hook only owns the write and its failure reporting.
 */
export function useBookCatalogExport() {
  return useMutation({
    mutationFn: ({ id, path }: { id: string; path: string }) =>
      ipc.libraryExportBookCatalog(id, path),
    meta: { silent: true },
  });
}

/**
 * The batch bar's selection as one file: the same four shapes the single-book
 * dialog offers, with the three file shapes wrapped in one ZIP. One
 * destination, one write.
 */
export function useBatchExport() {
  return useMutation({
    mutationFn: ({
      ids,
      path,
      kind,
      password,
      includeAi,
    }: {
      ids: string[];
      path: string;
      kind: BatchExportKind;
      password?: string;
      includeAi: boolean;
    }) => ipc.libraryExportBatch(ids, path, kind, password ?? null, includeAi),
    meta: { silent: true },
  });
}

/**
 * Restores the books named in a catalogue CSV. A restore writes metadata,
 * labels and reading marks, so the shelf, the tag index and the undo list all
 * have to be asked again.
 */
export function useCatalogImport() {
  const query = useQueryClient();
  return useMutation({
    mutationFn: (path: string) => ipc.libraryImportCatalog(path),
    onSuccess: () => {
      void query.invalidateQueries({ queryKey: ["books"] });
      void query.invalidateQueries({ queryKey: ["tags"] });
      void query.invalidateQueries({ queryKey: ["operations"] });
      void query.invalidateQueries({ queryKey: ["reading"] });
    },
    meta: { silent: true },
  });
}
