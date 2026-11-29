import { create } from "zustand";

import { ipc, onAudiobookExportProgress } from "@/lib/ipc";
import { showToast } from "@/stores/toasts";

/**
 * The whole-book export, owned above every component.
 *
 * Synthesis is minutes long and lives in Rust, so closing the dialog or
 * changing page never stops it — but a progress bar inside the dialog did
 * disappear with it, leaving a run nobody could watch or stop. The event
 * subscription and the request id therefore live here, module-level, exactly
 * as `guideBatch.ts` does for AI guides. The shell's pill reads the same store,
 * so progress and 停止 follow the reader across the app.
 *
 * Nothing is persisted across restarts: `manifest.json` and the sentence cache
 * are the resume state, and re-running the export skips what is already there.
 */
export interface AudiobookRunRequest {
  bookId: string;
  title: string;
  /** Edge voice id or `custom`. */
  voice: string;
  /** Parent directory the reader picked; Rust creates the book's subfolder. */
  path: string;
}

export interface AudiobookRun extends AudiobookRunRequest {
  requestId: string;
  done: number;
  total: number;
  chapterTitle: string;
  label: string;
  status: "running" | "stopping" | "done" | "failed";
  /** Command rejection. Rust has no terminal event, so this is the only
   *  signal that a run died before writing its manifest. */
  failed: string | null;
  /** A stopped run is terminal but has no finished folder to reveal. Kept as
   *  data rather than read off `label`, so the pill can stay on success only. */
  cancelled: boolean;
}

/** Just enough to tell a reader where their last book went, without turning
 *  this into a history system. `manifest.json` in the folder is the real
 *  record; this only saves them from hunting Downloads again. */
export interface AudiobookLastExport extends AudiobookRunRequest {
  chapters: number;
}

interface AudiobookRunState {
  run: AudiobookRun | null;
  /** Session-only memory of the last completed export, read by the dialog on
   *  reopen. Not persisted: the manifest on disk outlives any app session. */
  lastExport: AudiobookLastExport | null;
  /** 只有点了对话框的「后台运行」才置真：前台导出时进度留在对话框里。
   *  与 `tagRun.background` / `fillRun.background` 同一套约定。 */
  background: boolean;
  setBackground: (background: boolean) => void;
  /** 前台对话框（阅读页）是否打开。胶囊的「返回界面」置真。 */
  foregroundOpen: boolean;
  /** 打开前台对话框；带 bookId 时不会抢走另一本书的后台胶囊。 */
  openForeground: (forBook?: string) => void;
  closeForeground: () => void;
  collapsed: boolean;
  setCollapsed: (collapsed: boolean) => void;
  /** Starts one run. Ignored (with a toast) while another is live. */
  start: (request: AudiobookRunRequest) => void;
  /** Asks Rust to stop before its next sentence; marks the UI immediately. */
  cancel: () => void;
  /** Hides a finished/failed pill without clearing the run's error detail. */
  dismiss: () => void;
}

/** The run whose progress events still matter. Late events from an older or
 *  cancelled request are dropped rather than moving the current bar. */
let activeId: string | null = null;
let runToken = 0;

/** A failed run is terminal too: nothing is synthesising, so another book may
 *  start and 「返回界面」 must not refuse to open it. */
function isLive(run: AudiobookRun | null): run is AudiobookRun {
  return run !== null && (run.status === "running" || run.status === "stopping");
}

void onAudiobookExportProgress((event) => {
  if (event.requestId !== activeId) return;
  useAudiobookRun.setState((state) => {
    if (!state.run || state.run.requestId !== event.requestId) return {};
    return {
      run: {
        ...state.run,
        done: event.done,
        total: event.total,
        chapterTitle: event.chapterTitle,
        label: event.label,
      },
    };
  });
});

export const useAudiobookRun = create<AudiobookRunState>()((set, get) => ({
  run: null,
  lastExport: null,
  background: false,
  foregroundOpen: false,
  setBackground: (background) => set({ background }),
  // 生成/补全/标签的同一条规则：回对话框就有完整进度界面，右下角让位。
  openForeground: (forBook) => {
    const current = get().run;
    if (forBook && isLive(current) && current.bookId !== forBook) {
      showToast("error", "另一本书的导出正在进行，等它结束再开始。");
      return;
    }
    set({ foregroundOpen: true, background: false });
  },
  closeForeground: () => set({ foregroundOpen: false }),
  collapsed: false,
  setCollapsed: (collapsed) => set({ collapsed }),

  start: (request) => {
    const current = get().run;
    if (isLive(current)) {
      showToast("error", "有声书正在导出，等它结束再开始。");
      return;
    }
    const requestId = crypto.randomUUID();
    const token = ++runToken;
    activeId = requestId;
    set({
      // 新任务从前态起跑：上一轮留在 background 的胶囊不能跟到这一轮。
      // foregroundOpen 不能动 —— 对话框正靠它挂载，选完目录就置 false 会
      // 把前台合成界面自己关掉（和用户点「后台运行」是两回事）。
      background: false,
      collapsed: false,
      run: {
        ...request,
        requestId,
        done: 0,
        total: 0,
        chapterTitle: "",
        label: "准备导出",
        status: "running",
        failed: null,
        cancelled: false,
      },
    });

    void ipc
      .ttsExportBook(request.bookId, request.voice, request.path, requestId)
      .then((summary) => {
        if (token !== runToken) return;
        activeId = null;
        set((state) =>
          state.run
            ? {
                run: {
                  ...state.run,
                  done: summary.cancelled ? state.run.done : state.run.total,
                  status: "done",
                  label: summary.cancelled ? "已停止" : "导出完成",
                  failed: null,
                  cancelled: summary.cancelled,
                },
              }
            : {},
        );
        if (!summary.cancelled) {
          set({ lastExport: { ...request, chapters: summary.chapters } });
        }
        showToast(
          "success",
          summary.cancelled
            ? `已停止，已完成 ${summary.chapters} 章，下次继续会跳过`
            : `导出完成：${summary.chapters} 章`,
        );
      })
      .catch((err: unknown) => {
        if (token !== runToken) return;
        activeId = null;
        const message = String(err);
        // A terminal failure is not 完成: keep `failed` distinct so the pill
        // stays up with the reason and a 重试 affordance instead of quietly
        // disappearing behind a toast nobody saw. DeepRead keeps the same
        // distinction with `TtsExportPhase::Error`.
        set((state) =>
          state.run
            ? { run: { ...state.run, status: "failed", label: "导出失败", failed: message } }
            : {},
        );
        showToast("error", `有声书导出失败：${message}`);
      });
  },

  dismiss: () => set({ background: false }),

  cancel: () => {
    const requestId = activeId;
    if (requestId === null) return;
    // `cancel` is a cooperative flag checked between sentences; show the stop
    // immediately and let the command's summary settle the final state.
    void ipc.ttsExportCancel(requestId).catch(() => {});
    set((state) =>
      state.run?.status === "running"
        ? { run: { ...state.run, status: "stopping", label: "正在停止" } }
        : {},
    );
  },
}));
