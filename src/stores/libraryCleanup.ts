import { create } from "zustand";

import type {
  CleanupCopiesOutcome,
  CleanupCopiesPreview,
  LibraryCleanupProgress,
} from "@/lib/bindings";
import { ipc, isDesktopRuntime, onLibraryCleanupProgress } from "@/lib/ipc";
import { describeError } from "@/lib/log";
import { showToast } from "@/stores/toasts";

/**
 * 清理书库副本：只删外置文件经 SHA-256 校验通过的书库副本。
 *
 * 预检是纯元数据扫描，用于确认页和迁移结果的内嵌入口；真正删除前 Rust 还会
 * 逐本重新校验哈希，所以外置盘缺文件或串版本时绝不会删掉仅剩的副本。
 * 前台对话框 / 后台胶囊的交接沿用 `libraryMigration.ts` 的约定。
 */
export interface LibraryCleanupRun {
  token: number;
  requestId: string;
  total: number;
  done: number;
  title: string;
  bytes: number;
  status: "running" | "done" | "error";
  outcome: CleanupCopiesOutcome | null;
  error: string | null;
}

interface LibraryCleanupState {
  preview: CleanupCopiesPreview | null;
  inspecting: boolean;
  confirmOpen: boolean;
  foregroundOpen: boolean;
  background: boolean;
  collapsed: boolean;
  setCollapsed: (collapsed: boolean) => void;
  run: LibraryCleanupRun | null;
  inspect: (options?: { force?: boolean }) => Promise<void>;
  openConfirm: () => void;
  closeConfirm: () => void;
  setBackground: (background: boolean) => void;
  openForeground: () => void;
  closeForeground: () => void;
  dismiss: () => void;
  start: () => Promise<void>;
}

let runToken = 0;
let activeId: string | null = null;

void onLibraryCleanupProgress((progress: LibraryCleanupProgress) => {
  if (progress.requestId !== activeId) return;
  useLibraryCleanup.setState((state) => {
    const run = state.run;
    if (!run || run.status !== "running" || run.requestId !== progress.requestId) return {};
    return {
      run: {
        ...run,
        done: progress.done,
        total: progress.total,
        title: progress.title,
        bytes: progress.freedBytes,
      },
    };
  });
});

export const useLibraryCleanup = create<LibraryCleanupState>((set, get) => ({
  preview: null,
  inspecting: false,
  confirmOpen: false,
  foregroundOpen: false,
  background: false,
  collapsed: false,
  setCollapsed: (collapsed) => set({ collapsed }),
  run: null,
  inspect: async ({ force = false }: { force?: boolean } = {}) => {
    if (!isDesktopRuntime) return;
    // The preview walk stats every library copy and its external twin, so it
    // is not free: once a result is in, later callers reuse it until something
    // explicitly re-inspects (dialog open, finished run).
    if (!force && (get().inspecting || get().preview !== null)) return;
    set({ inspecting: true });
    try {
      set({ preview: await ipc.bookCleanupCopiesPreview() });
    } catch {
      // A failed preview simply leaves the entry hidden; no destructive action.
    } finally {
      set({ inspecting: false });
    }
  },
  openConfirm: () => {
    set({ confirmOpen: true });
    void get().inspect({ force: true });
  },
  closeConfirm: () => set({ confirmOpen: false }),
  setBackground: (background) => set({ background }),
  openForeground: () => {
    if (get().run !== null) set({ foregroundOpen: true, background: false });
  },
  closeForeground: () => {
    const run = get().run;
    set({ foregroundOpen: false, background: run !== null && run.status === "running" });
  },
  dismiss: () => set({ run: null, foregroundOpen: false, background: false, confirmOpen: false }),
  start: async () => {
    const token = ++runToken;
    const requestId = crypto.randomUUID();
    activeId = requestId;
    set({
      confirmOpen: false,
      foregroundOpen: true,
      background: false,
      run: {
        token,
        requestId,
        total: 0,
        done: 0,
        title: "",
        bytes: 0,
        status: "running",
        outcome: null,
        error: null,
      },
    });
    try {
      const outcome = await ipc.bookCleanupCopies(requestId);
      if (token !== runToken) return;
      const run = get().run;
      if (!run || run.token !== token) return;
      set({ run: { ...run, status: "done", outcome } });
      showToast(
        outcome.failed.length > 0 ? "error" : "success",
        `已清理 ${outcome.deleted} 本书库副本${outcome.skipped > 0 ? `，跳过 ${outcome.skipped} 本` : ""}。`,
      );
    } catch (error) {
      if (token !== runToken) return;
      const run = get().run;
      if (!run || run.token !== token) return;
      const message = describeError(error).message;
      set({ run: { ...run, status: "error", error: message } });
      showToast("error", message);
    }
    void get().inspect({ force: true });
  },
}));
