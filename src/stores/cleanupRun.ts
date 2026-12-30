import { create } from "zustand";

import { ipc } from "@/lib/ipc";
import { showToast } from "@/stores/toasts";
import type { CleanupSuggestion } from "@/types/ipc";

/** 后端一次 ai_clean_suggest 的上限；分块必须和它一致，块间才不会重复建议同一本。 */
const RUN_LIMIT = 60;

/**
 * AI 整理书籍信息的后台任务：模型只出建议，全程不写库。
 *
 * 循环住在 store，所以对话框关掉（或用户去读别的书）照跑；跑完或中途停止
 * 都不清空 `rows` —— token 已经花了，建议要留着审阅。与 `tagRun` 的统一审阅
 * 模式同构，只是没有逐批写入那一支。
 */
export interface CleanupRunState {
  running: boolean;
  cancelled: boolean;
  /** 已拉取的块数。 */
  done: number;
  /** 总块数。 */
  total: number;
  /** 模型没答上来的块数。 */
  failed: number;
  error: string | null;
  /** 这一轮选中的书；重试时用同一份。 */
  ids: string[];
  /** 是否已经点过「开始整理 / 后台运行」。false 且没在跑时对话框停在二次确认屏。 */
  started: boolean;
  /** 已收集的建议（跨块累积，按 bookId 去重）。 */
  rows: CleanupSuggestion[];
  /** 对话框是否打开。 */
  sheetOpen: boolean;
  /** 胶囊是否显示：关窗后仍在跑或已有结果待审阅。 */
  background: boolean;
  collapsed: boolean;
  /** 每次 start 递增，对话框靠它清掉上一轮的勾选。 */
  runId: number;
  setCollapsed: (collapsed: boolean) => void;
  /** 打开二次确认屏：只记下选中的书，不请求模型。 */
  prepare: (ids: string[]) => void;
  /** 确认之后才真正开跑。`background` 为真时关掉对话框、交给右下角通知条。 */
  start: (ids: string[], options?: { background?: boolean }) => void;
  cancel: () => void;
  /** 胶囊上的「返回界面 / 审阅」：重开对话框，收起胶囊。 */
  openSheet: () => void;
  /** 对话框关闭：仍在跑或已有结果就交给胶囊。 */
  closeSheet: () => void;
  /** 整轮丢弃，回到空闲。 */
  dismiss: () => void;
  /** 从建议列表里移除一本（已通过「在线补全」保存）。 */
  drop: (bookId: string) => void;
}

const idle = {
  running: false,
  cancelled: false,
  done: 0,
  total: 0,
  failed: 0,
  error: null as string | null,
  ids: [] as string[],
  started: false,
  rows: [] as CleanupSuggestion[],
  sheetOpen: false,
  background: false,
  collapsed: false,
  runId: 0,
};

let runToken = 0;

export const useCleanupRun = create<CleanupRunState>((set, get) => ({
  ...idle,
  setCollapsed: (collapsed) => set({ collapsed }),
  prepare: (ids) => {
    if (get().running) {
      showToast("error", "正在整理书籍信息，等这轮结束再开始。");
      return;
    }
    if (ids.length === 0) return;
    // 只摆出确认屏（范围、分批、Token 预估），点确认之前一次模型请求都不发。
    set({ ...idle, runId: get().runId + 1, ids, sheetOpen: true });
  },
  start: (ids, options) => {
    if (get().running) {
      showToast("error", "正在整理书籍信息，等这轮结束再开始。");
      return;
    }
    if (ids.length === 0) return;
    const token = ++runToken;
    const parts = chunks(ids, RUN_LIMIT);
    const background = options?.background ?? false;
    set({
      ...idle,
      runId: get().runId + 1,
      running: true,
      started: true,
      ids,
      total: parts.length,
      sheetOpen: !background,
      background,
    });
    void loop(parts, set, get, token);
  },
  cancel: () => {
    if (get().running) set({ cancelled: true });
  },
  openSheet: () => {
    const { rows, running } = get();
    if (running || rows.length > 0) set({ sheetOpen: true, background: false });
  },
  closeSheet: () =>
    set((state) => ({
      sheetOpen: false,
      background: state.running || state.rows.length > 0,
    })),
  dismiss: () => {
    runToken += 1;
    set({ ...idle, runId: get().runId });
  },
  drop: (bookId) => set((state) => ({ rows: state.rows.filter((row) => row.bookId !== bookId) })),
}));

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function loop(
  parts: string[][],
  set: (partial: Partial<CleanupRunState>) => void,
  get: () => CleanupRunState,
  token: number,
) {
  const collected = new Map<string, CleanupSuggestion>();
  let done = 0;
  let failed = 0;
  let error: string | null = null;

  const publish = () => {
    // 代次变了 = 新一轮开始或已 dismiss，旧循环的在飞结果不能写 store。
    if (token !== runToken) return;
    set({ done, failed, error, rows: [...collected.values()] });
  };

  for (let i = 0; i < parts.length; i++) {
    if (token !== runToken) return;
    // 停止只在块与块之间生效：一块是一次模型调用，飞行中掐断就是白花钱。
    if (get().cancelled) break;
    try {
      // oxlint-disable-next-line no-await-in-loop -- 块间要留停止点，结果要按序攒。
      const data = await ipc.aiCleanSuggest(parts[i]!);
      // 飞行中按了停止：这一块的钱已经花了，结果照样收下，循环头下一轮退出。
      failed += data.failedBatches;
      for (const suggestion of data.suggestions) {
        if (!collected.has(suggestion.bookId)) collected.set(suggestion.bookId, suggestion);
      }
      done = i + 1;
      publish();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // 一块全是已有作者的书会被后端拒绝；那是正常跳过，不是整轮失败。
      if (!message.includes("都已经有作者")) {
        failed += 1;
        error ||= message;
      }
      done = i + 1;
      publish();
    }
  }

  if (token !== runToken) return;
  set({ running: false, done, failed, error, rows: [...collected.values()] });
}
