import { create } from "zustand";

import type { KindleBatchSummary, KindleSendProgress } from "@/lib/bindings";
import { ipc, onKindleSendProgress } from "@/lib/ipc";
import { describeError } from "@/lib/log";
import { showToast } from "@/stores/toasts";

/**
 * 一次批量发送到 Kindle 的任务。发送循环住在 store，不挂在书架上：确认后
 * 对话框即关，读者可以去读别的书，进度胶囊跟着 shell 走。
 *
 * 与 guideBatch 同形，但这里 Rust 一条命令跑完整批，前端只收进度事件和结果，
 * 也没有「停止」——SMTP 投递一旦开始无法逐封撤回。
 */
export interface KindleSendRun {
  /** 代次：旧批次迟到的结算不许改写新一轮。 */
  token: number;
  /** 与 Rust emit 的事件一一对应：旧批次的进度事件按它丢弃。 */
  requestId: string;
  total: number;
  done: number;
  messages: number;
  status: "sending" | "done" | "error";
  summary: KindleBatchSummary | null;
  error: string | null;
}

interface KindleSendState {
  run: KindleSendRun | null;
  collapsed: boolean;
  setCollapsed: (collapsed: boolean) => void;
  start: (ids: string[]) => Promise<void>;
  dismiss: () => void;
}

let runToken = 0;
/** The submit whose progress events still matter; mirrors audiobookRun's activeId. */
let activeId: string | null = null;

void onKindleSendProgress((progress: KindleSendProgress) => {
  if (progress.requestId !== activeId) return;
  useKindleSend.setState((state) => {
    const run = state.run;
    if (!run || run.status !== "sending" || run.requestId !== progress.requestId) return {};
    return {
      run: { ...run, done: progress.done, total: progress.total, messages: progress.messages },
    };
  });
});

export const useKindleSend = create<KindleSendState>((set, get) => ({
  run: null,
  collapsed: false,
  setCollapsed: (collapsed) => set({ collapsed }),
  dismiss: () => set({ run: null, collapsed: false }),
  start: async (ids) => {
    const token = ++runToken;
    const requestId = crypto.randomUUID();
    activeId = requestId;
    set({
      collapsed: false,
      run: {
        token,
        requestId,
        total: ids.length,
        done: 0,
        messages: 0,
        status: "sending",
        summary: null,
        error: null,
      },
    });
    try {
      const summary = await ipc.bookSendToKindleBatch(ids, requestId);
      if (token !== runToken) return;
      const run = get().run;
      if (!run || run.token !== token) return;
      set({
        run: {
          ...run,
          status: "done",
          done: summary.total,
          messages: summary.messages,
          summary,
        },
      });
    } catch (error) {
      if (token !== runToken) return;
      const run = get().run;
      if (!run || run.token !== token) return;
      const message = describeError(error).message;
      set({ run: { ...run, status: "error", error: message } });
      // 命令级失败的 toast 原本由 MutationCache 报；这里没有 mutation 了，自己报。
      showToast("error", message);
    }
  },
}));
