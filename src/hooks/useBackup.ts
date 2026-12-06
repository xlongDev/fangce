import { useMutation } from "@tanstack/react-query";

import { formatFileSize } from "@/features/library/format";
import { ipc } from "@/lib/ipc";
import { useBackupRun } from "@/stores/backupRun";
import { showToast } from "@/stores/toasts";

/**
 * Whole-library backup and restore.
 *
 * Both name their result in a global toast: the settings section can be left
 * while Rust is still packing, so a line at the bottom of that section would
 * tell nobody. The progress pill is driven by the same mutation lifecycle —
 * `start` clears the previous badge, `finish` turns the last event into a
 * dismissible result, and `clear` on settle keeps a late event from reviving it.
 */
export function useExportBackup() {
  return useMutation({
    // A path from the desktop's save panel, or `null` in the browser, whose
    // archive is its own and goes straight to a download.
    mutationFn: (target: string | null) =>
      target === null ? ipc.backupSave() : ipc.backupExport(target),
    onMutate: () => useBackupRun.getState().start(),
    onSuccess: (summary) => {
      const detail = `已备份 ${summary.files} 个文件 · ${formatFileSize(summary.bytes)}。`;
      useBackupRun.getState().finish({ tone: "success", title: "备份完成", detail });
      showToast("success", detail);
    },
    onError: (error) => {
      const detail = `备份失败：${String(error)}`;
      useBackupRun.getState().finish({ tone: "error", title: "备份失败", detail });
      showToast("error", detail);
    },
    onSettled: () => useBackupRun.getState().clear(),
    meta: { silent: true },
  });
}

/** The database plus cover images, without the book files. Desktop only: the
 *  browser has no database file to copy out, and its backup already packs
 *  everything it owns. */
export function useExportDatabaseBackup() {
  return useMutation({
    mutationFn: (path: string) => ipc.backupExportDatabase(path),
    onMutate: () => useBackupRun.getState().start(),
    onSuccess: (summary) => {
      const detail = `已备份数据库与封面 · ${formatFileSize(summary.bytes)}。`;
      useBackupRun.getState().finish({ tone: "success", title: "备份完成", detail });
      showToast("success", detail);
    },
    onError: (error) => {
      const detail = `数据库与封面备份失败：${String(error)}`;
      useBackupRun.getState().finish({ tone: "error", title: "备份失败", detail });
      showToast("error", detail);
    },
    onSettled: () => useBackupRun.getState().clear(),
    meta: { silent: true },
  });
}

/** Unpacks the archive; on the desktop the library is only swapped in on the
 *  next start, while the browser's own stores are written back at once. */
export function useStageBackup() {
  return useMutation({
    mutationFn: (target: string | File) =>
      typeof target === "string" ? ipc.backupStage(target) : ipc.backupLoad(target),
    onMutate: () => useBackupRun.getState().start(),
    onSuccess: (summary) => {
      const detail = `已恢复 ${summary.files} 个文件；桌面端重启后生效。`;
      useBackupRun.getState().finish({ tone: "success", title: "恢复完成", detail });
      showToast("success", detail);
    },
    onError: (error) => {
      const detail = `恢复失败：${String(error)}`;
      useBackupRun.getState().finish({ tone: "error", title: "恢复失败", detail });
      showToast("error", detail);
    },
    onSettled: () => useBackupRun.getState().clear(),
    meta: { silent: true },
  });
}
