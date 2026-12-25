import { create } from "zustand";

import type {
  CopyIntoLibraryOutcome,
  CopyOutOfLibraryOutcome,
  LibraryMigrationProgress,
} from "@/lib/bindings";
import { ipc, onLibraryMigrationProgress } from "@/lib/ipc";
import { describeError } from "@/lib/log";
import { showToast } from "@/stores/toasts";

/**
 * 复制进书库 / 转为原地读的批量任务，住在 shell 的 store 里。
 *
 * 几百本书的文件复制要跑几分钟，默认在前台对话框里显示逐本进度；点「后台运行」
 * 才把进度交给 shell 的胶囊，胶囊的「返回前台」又能把对话框叫回来。同一份
 * store 同时驱动两个视图，跟 `audiobookRun.ts` 的 foregroundOpen/background 一致。
 * 没有停止按钮，因为文件一旦开始复制就不能保证半成品回滚，和 Kindle 批量发送一样。
 */
export type MigrationKind = "into" | "out";

export interface LibraryMigrationRun {
  token: number;
  requestId: string;
  kind: MigrationKind;
  total: number;
  done: number;
  /** 刚复制完的书名，只给前台对话框看；后台胶囊不显示书名以免左右跳。 */
  title: string;
  status: "running" | "done" | "error";
  outcome: CopyIntoLibraryOutcome | CopyOutOfLibraryOutcome | null;
  error: string | null;
}

interface LibraryMigrationState {
  run: LibraryMigrationRun | null;
  /** 前台进度对话框是否打开；胶囊的「返回前台」置真。 */
  foregroundOpen: boolean;
  /** 只有点了「后台运行」（或运行中关掉前台对话框）才置真：胶囊据此显示。 */
  background: boolean;
  setBackground: (background: boolean) => void;
  openForeground: () => void;
  closeForeground: () => void;
  collapsed: boolean;
  setCollapsed: (collapsed: boolean) => void;
  /** 失败清单抽屉；与 run 分开，关掉明细不结束任务。 */
  detailsOpen: boolean;
  openDetails: () => void;
  closeDetails: () => void;
  dismiss: () => void;
  start: (kind: MigrationKind, ids: string[], dir?: string) => Promise<void>;
}

let runToken = 0;
/** The submit whose progress events still matter; mirrors kindleSend's activeId. */
let activeId: string | null = null;

void onLibraryMigrationProgress((progress: LibraryMigrationProgress) => {
  if (progress.requestId !== activeId) return;
  useLibraryMigration.setState((state) => {
    const run = state.run;
    if (!run || run.status !== "running" || run.requestId !== progress.requestId) return {};
    return {
      run: { ...run, done: progress.done, total: progress.total, title: progress.title },
    };
  });
});

/** End-of-run toast, keeping the wording the old dialog mutations used. */
export function describeMigrationOutcome(
  kind: MigrationKind,
  outcome: CopyIntoLibraryOutcome | CopyOutOfLibraryOutcome,
): { tone: "success" | "error"; text: string } {
  const parts = [
    kind === "into" ? `已复制 ${outcome.copied} 本进书库` : `已转为原地读 ${outcome.copied} 本`,
  ];
  if (outcome.skipped > 0) {
    parts.push(`跳过 ${outcome.skipped} 本${kind === "into" ? "已入库" : "已在原地读"}`);
  }
  if (outcome.missing.length > 0) {
    parts.push(
      kind === "into"
        ? `${outcome.missing.length} 本原文件已缺失（请先重新定位或重新导入，不勾原地读）`
        : `${outcome.missing.length} 本书库副本已缺失`,
    );
  }
  if (outcome.failed.length > 0)
    parts.push(`${outcome.failed.length} 本失败：${outcome.failed[0]}`);
  const clean = outcome.missing.length === 0 && outcome.failed.length === 0;
  const tail = kind === "into" ? "原文件未删除。" : "书库副本已保留，确认无误后可自行清理。";
  return { tone: clean ? "success" : "error", text: `${parts.join("，")}。${clean ? tail : ""}` };
}

export const useLibraryMigration = create<LibraryMigrationState>((set, get) => ({
  run: null,
  foregroundOpen: false,
  background: false,
  setBackground: (background) => set({ background }),
  openForeground: () => {
    if (get().run !== null) set({ foregroundOpen: true, background: false });
  },
  /** 关前台对话框不是取消：还在跑就交给胶囊，终态则连胶囊一起收起。 */
  closeForeground: () => {
    const run = get().run;
    set({
      foregroundOpen: false,
      background: run !== null && run.status === "running",
    });
  },
  collapsed: false,
  setCollapsed: (collapsed) => set({ collapsed }),
  detailsOpen: false,
  openDetails: () => set({ detailsOpen: true }),
  closeDetails: () => set({ detailsOpen: false }),
  dismiss: () =>
    set({
      run: null,
      foregroundOpen: false,
      background: false,
      collapsed: false,
      detailsOpen: false,
    }),
  start: async (kind, ids, dir) => {
    if (kind === "out" && !dir) return;
    const token = ++runToken;
    const requestId = crypto.randomUUID();
    activeId = requestId;
    set({
      foregroundOpen: true,
      background: false,
      collapsed: false,
      detailsOpen: false,
      run: {
        token,
        requestId,
        kind,
        total: ids.length,
        done: 0,
        title: "",
        status: "running",
        outcome: null,
        error: null,
      },
    });
    try {
      const outcome =
        kind === "into"
          ? await ipc.bookCopyIntoLibrary(ids, requestId)
          : await ipc.bookCopyOutOfLibrary(ids, dir!, requestId);
      if (token !== runToken) return;
      const run = get().run;
      if (!run || run.token !== token) return;
      set({ run: { ...run, status: "done", done: run.total, outcome } });
      const { tone, text } = describeMigrationOutcome(kind, outcome);
      showToast(tone, text);
    } catch (error) {
      if (token !== runToken) return;
      const run = get().run;
      if (!run || run.token !== token) return;
      const message = describeError(error).message;
      set({ run: { ...run, status: "error", error: message } });
      showToast("error", message);
    }
  },
}));
