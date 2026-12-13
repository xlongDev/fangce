import { create, type StateCreator } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import type { SkippedUtterance } from "@/lib/bindings";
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
 * A batch is a queue of these same single-book runs, never a second synthesis
 * path. `run` is still the one live request; `batch` only decides which book
 * is handed to it once the current command has settled.
 *
 * The unfinished queue alone is persisted locally. `manifest.json` and the
 * sentence cache stay the source of truth for completed chapters, so a
 * restarted queue resumes as 暂停 and skips whatever is already on disk.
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
  /** A cooperative stop requested as 暂停 rather than 停止: the queue is kept
   *  and 「继续」 resumes from this book. Still `cancelled` to Rust. */
  paused: boolean;
}

/** Just enough to tell a reader where their last book went, without turning
 *  this into a history system. `manifest.json` in the folder is the real
 *  record; this only saves them from hunting Downloads again. */
export interface AudiobookLastExport extends AudiobookRunRequest {
  chapters: number;
  /** Chapter MP3 bytes on disk, summed by Rust from the manifest. */
  bytes: number;
  /** Sentences the voice returned no audio for; the MP3 has a gap there. */
  skippedSentences: SkippedUtterance[];
  /** Sentences read by an automatically chosen voice for a foreign-language book. */
  voiceSwitches: number;
}

export type AudiobookBatchPhase =
  "pending" | "running" | "paused" | "succeeded" | "failed" | "cancelled";

export interface AudiobookBatchItem extends AudiobookRunRequest {
  phase: AudiobookBatchPhase;
  /** Set when this item is handed to Rust. Late events settle by this id, so
   *  a single run promoted to a batch after it started still finds its slot. */
  requestId?: string;
  reason?: string;
  chapters?: number;
  bytes?: number;
}

export interface AudiobookBatch {
  items: AudiobookBatchItem[];
  /** Number of items already handed to a run. The current one is `next - 1`. */
  next: number;
  /** `paused` keeps the tail for 「继续队列」; `done` ends the batch. */
  status: "running" | "stopping" | "paused" | "done";
}

interface AudiobookRunState {
  run: AudiobookRun | null;
  /** Session-only memory of the last completed export, read by the dialog on
   *  reopen. Not persisted: the manifest on disk outlives any app session. */
  lastExport: AudiobookLastExport | null;
  /** Queue of whole-book exports. `null` means the ordinary single-book run. */
  batch: AudiobookBatch | null;
  /** True only for a queue restored from the previous session, until the
   *  reader resumes or discards it. Drives the one-line recovery hint. */
  recovered: boolean;
  /** The batch detail sheet is mounted on the shelf, so its open flag lives
   *  here just like the reader dialog's `foregroundOpen`. */
  batchSheetOpen: boolean;
  /** 只有点了对话框的「后台运行」才置真：前台导出时进度留在对话框里。
   *  与 `tagRun.background` / `fillRun.background` 同一套约定。 */
  background: boolean;
  setBackground: (background: boolean) => void;
  /** 前台对话框（阅读页）是否打开。胶囊的「返回界面」置真。 */
  foregroundOpen: boolean;
  /** 打开前台对话框；带 bookId 打开别书时，正在导出的书仍留在后台胶囊。 */
  openForeground: (forBook?: string) => void;
  closeForeground: () => void;
  collapsed: boolean;
  setCollapsed: (collapsed: boolean) => void;
  openBatchSheet: () => void;
  closeBatchSheet: () => void;
  /** Starts one run. Ignored (with a toast) while another is live. */
  start: (request: AudiobookRunRequest) => void;
  /** Queues whole-book exports in the given order; appends when one is live. */
  enqueueBatch: (requests: readonly AudiobookRunRequest[]) => void;
  /** Adds books to the live queue (promoting a single run if needed). Each
   *  request keeps its own voice; the directory still comes from the live
   *  queue. Never starts a second command. */
  enqueueMore: (requests: readonly AudiobookRunRequest[]) => void;
  /** Drops one queued book. The running book cannot be removed, and removing
   *  an already-settled item shifts `next` so no pending book is skipped. */
  removeFromBatch: (index: number) => void;
  /** Swaps a book with its neighbour inside the not-yet-started tail. The
   *  running book's slot is fixed, so `next` never changes. */
  moveInBatch: (index: number, direction: -1 | 1) => void;
  /** Stops the current book and drops everything not yet started. */
  cancelBatch: () => void;
  /** Cooperative stop that keeps the pending tail for 「继续队列」. */
  pauseBatch: () => void;
  /** Resumes a paused/stopped run or queue with its original voice and path. */
  resume: () => void;
  /** Resumes a paused/finished queue from its first unfinished book. */
  resumeBatch: () => void;
  /** Requeues failed books with their original voice and path. With an index,
   *  only that book is retried; without one, all failed books are. A still
   *  running queue keeps the retry in its pending tail, so synthesis stays
   *  serial and the book in flight is never interrupted. */
  retryFailed: (index?: number) => void;
  /** Asks Rust to stop before its next sentence; marks the UI immediately. */
  cancel: () => void;
  /** Same cooperative stop, but remembered as 暂停 so the queue survives. */
  pause: () => void;
  /** Hides a finished/failed pill without clearing the run's error detail. */
  dismiss: () => void;
}

/** The run whose progress events still matter. Late events from an older or
 *  cancelled request are dropped rather than moving the current bar. */
let activeId: string | null = null;
let runToken = 0;
/** A queue generation. Incrementing it invalidates callbacks from a batch
 *  that was cancelled and replaced before its last command settled. */
let batchToken = 0;
/** Why the in-flight command was asked to stop. Rust sees the same cooperative
 *  flag either way; only the renderer distinguishes 暂停 from 停止. Reset at
 *  `beginRun` so a late settle from an old request cannot inherit it. */
let stopAsPause = false;

/** A failed run is terminal too: nothing is synthesising, so another book may
 *  start and 「返回界面」 must not refuse to open it. */
function isLive(run: AudiobookRun | null): run is AudiobookRun {
  return run !== null && (run.status === "running" || run.status === "stopping");
}

function requestOf(item: AudiobookBatchItem): AudiobookRunRequest {
  return { bookId: item.bookId, title: item.title, voice: item.voice, path: item.path };
}

function patchItem(batchId: number, index: number, patch: Partial<AudiobookBatchItem>): void {
  useAudiobookRun.setState((state) => {
    if (!state.batch || batchId !== batchToken) return {};
    return {
      batch: {
        ...state.batch,
        items: state.batch.items.map((item, i) => (i === index ? { ...item, ...patch } : item)),
      },
    };
  });
}

/** Settle the live queue's item by request id rather than by the context the
 *  command was started with: a single export can become a batch while it is
 *  already synthesising. Returns false for a plain single run. */
function settleBatchItem(
  requestId: string,
  patch: Partial<AudiobookBatchItem>,
  paused = false,
): boolean {
  const batch = useAudiobookRun.getState().batch;
  if (!batch || (batch.status !== "running" && batch.status !== "stopping")) return false;
  const index = batch.items.findIndex((item) => item.requestId === requestId);
  if (index < 0) return false;
  patchItem(batchToken, index, patch);
  // A pause is a terminal state for the command but not for the queue: leave
  // the tail untouched and stop the FIFO here, so 「继续队列」 can pick up the
  // paused book and then carry on with the books that never started.
  if (paused) {
    const current = useAudiobookRun.getState().batch;
    if (current) useAudiobookRun.setState({ batch: { ...current, status: "paused" } });
    return true;
  }
  advanceBatch(batchToken);
  return true;
}

function finishBatch(batchId: number): void {
  const batch = useAudiobookRun.getState().batch;
  if (!batch || batchId !== batchToken || batch.status === "done") return;

  const succeeded = batch.items.filter((item) => item.phase === "succeeded").length;
  const failed = batch.items.filter((item) => item.phase === "failed").length;
  const cancelled = batch.items.filter((item) => item.phase === "cancelled").length;
  useAudiobookRun.setState({ batch: { ...batch, status: "done" } });

  const parts = [`批量导出结束：${succeeded} 本成功`];
  if (failed > 0) parts.push(`${failed} 本失败`);
  if (cancelled > 0) parts.push(`${cancelled} 本已停止`);
  showToast(failed > 0 ? "error" : "success", parts.join("，"));
}

/**
 * A failed book has already settled, so it sits before `next`. Requeueing it
 * moves it to the pending tail and shifts the cursor back by one; the book in
 * flight keeps its request id and stays at `next - 1`. Nothing here starts a
 * command — a live batch picks the tail up when its current run settles.
 */
function requeueFailedItems(
  batch: AudiobookBatch,
  indices: readonly number[],
): AudiobookBatch | null {
  const unique = [...new Set(indices)].toSorted((a, b) => a - b);
  const retried = unique.flatMap((index) => {
    const item = batch.items[index];
    return item?.phase === "failed"
      ? [
          {
            ...item,
            phase: "pending" as const,
            requestId: undefined,
            reason: undefined,
            chapters: undefined,
          },
        ]
      : [];
  });
  if (retried.length === 0) return null;
  const stale = new Set(unique);
  const kept = batch.items.filter((_, index) => !stale.has(index));
  const beforeCursor = unique.filter(
    (index) => index < batch.next && batch.items[index]?.phase === "failed",
  ).length;
  return {
    ...batch,
    items: [...kept, ...retried],
    next: Math.max(0, batch.next - beforeCursor),
  };
}

interface RunContext {
  batchId: number | null;
  index: number | null;
}

function setRun(run: AudiobookRun, background: boolean): void {
  useAudiobookRun.setState({
    // 新任务从前态起跑：上一轮留在 background 的胶囊不能跟到这一轮。
    // foregroundOpen 不能动 —— 对话框正靠它挂载，选完目录就置 false 会
    // 把前台合成界面自己关掉（和用户点「后台运行」是两回事）。
    background,
    collapsed: false,
    run,
  });
}

function setRunDone(
  label: string,
  cancelled: boolean,
  failed: string | null,
  paused = false,
): void {
  useAudiobookRun.setState((state) =>
    state.run
      ? {
          run: {
            ...state.run,
            done: failed === null && !cancelled ? state.run.total : state.run.done,
            status: failed === null ? "done" : "failed",
            label,
            failed,
            cancelled,
            paused,
          },
        }
      : {},
  );
}

/** The only place that calls `ttsExportBook`. Single and batch runs differ in
 *  where their progress is shown and who announces the terminal state; the
 *  synthesis call, token and request-id guards are shared. */
function beginRun(request: AudiobookRunRequest, ctx: RunContext): void {
  if (isLive(useAudiobookRun.getState().run)) {
    showToast("error", "有声书正在导出，等它结束再开始。");
    return;
  }
  // A single book must not inherit the previous batch's pill: the summary and
  // the 「查看详情」 entrance belong to a queue that is no longer running.
  // Bump the generation so late callbacks from that batch are ignored.
  if (ctx.batchId === null && useAudiobookRun.getState().batch !== null) {
    ++batchToken;
    useAudiobookRun.setState({ batch: null, batchSheetOpen: false });
  }
  // Every new command starts with a fresh stop intent.
  stopAsPause = false;
  const requestId = crypto.randomUUID();
  const token = ++runToken;
  const keepBackground = ctx.batchId !== null && useAudiobookRun.getState().background;
  if (ctx.batchId !== null && ctx.index !== null) {
    patchItem(ctx.batchId, ctx.index, { requestId });
  }
  activeId = requestId;
  setRun(
    {
      ...request,
      requestId,
      done: 0,
      total: 0,
      chapterTitle: "",
      label: "准备导出",
      status: "running",
      failed: null,
      cancelled: false,
      paused: false,
    },
    keepBackground,
  );

  void ipc
    .ttsExportBook(request.bookId, request.voice, request.path, requestId)
    .then((summary) => {
      if (token !== runToken) return;
      activeId = null;
      // Rust reports one `cancelled` flag for both gestures. The renderer's
      // intent decides which terminal label and which queue fate the book gets.
      const paused = summary.cancelled && stopAsPause;
      setRunDone(
        summary.cancelled ? (paused ? "已暂停" : "已停止") : "导出完成",
        summary.cancelled,
        null,
        paused,
      );
      if (!summary.cancelled) {
        useAudiobookRun.setState({
          lastExport: {
            ...request,
            chapters: summary.chapters,
            bytes: summary.bytes,
            skippedSentences: summary.skippedSentences,
            voiceSwitches: summary.voiceSwitches,
          },
        });
      }
      if (
        settleBatchItem(
          requestId,
          {
            phase: summary.cancelled ? (paused ? "paused" : "cancelled") : "succeeded",
            chapters: summary.cancelled ? undefined : summary.chapters,
            bytes: summary.bytes,
          },
          paused,
        )
      ) {
        return;
      }
      const skippedNote =
        summary.skippedSentences.length > 0
          ? `，跳过 ${summary.skippedSentences.length} 句无法朗读`
          : "";
      const voiceNote =
        summary.voiceSwitches > 0 ? `，${summary.voiceSwitches} 句已自动切换音色` : "";
      showToast(
        "success",
        summary.cancelled
          ? paused
            ? `已暂停，已完成 ${summary.chapters} 章，继续会跳过`
            : `已停止，已完成 ${summary.chapters} 章，下次继续会跳过`
          : `导出完成：${summary.chapters} 章${voiceNote}${skippedNote}`,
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
      setRunDone("导出失败", false, message);
      if (settleBatchItem(requestId, { phase: "failed", reason: message })) return;
      showToast("error", `有声书导出失败：${message}`);
    });
}

/** Called only from a terminal callback. Nothing starts the next book while
 *  the current command is still pending. */
function advanceBatch(batchId: number): void {
  const batch = useAudiobookRun.getState().batch;
  if (!batch || batchId !== batchToken || batch.status === "done") return;
  if (batch.status !== "running" || batch.next >= batch.items.length) {
    finishBatch(batchId);
    return;
  }

  const index = batch.next;
  const nextItem = batch.items[index];
  if (!nextItem) return;
  useAudiobookRun.setState((state) =>
    state.batch
      ? {
          batch: {
            ...state.batch,
            next: index + 1,
            items: state.batch.items.map((entry, i) =>
              i === index ? { ...entry, phase: "running" as const } : entry,
            ),
          },
        }
      : {},
  );
  beginRun(requestOf(nextItem), { batchId, index });
}

/** Cooperative, sentence-boundary stop. Rust cannot abort an in-flight HTTP
 *  request without changing the shared synthesis functions, so the UI shows
 *  「正在停止」 until the command settles. */
function stopActiveRequest(pause: boolean): void {
  stopAsPause = pause;
  const requestId = activeId;
  if (requestId === null) return;
  void ipc.ttsExportCancel(requestId).catch(() => {});
  useAudiobookRun.setState((state) =>
    state.run?.status === "running"
      ? { run: { ...state.run, status: "stopping", label: pause ? "正在暂停" : "正在停止" } }
      : {},
  );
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

/** Only the queue intent crosses a restart. Progress, request ids and tokens
 *  are process-local; the disk manifest decides which chapters are skipped.
 *  `single` carries the same intent for a one-book export: without its path a
 *  resumed run would write to a fresh directory and re-synthesise everything. */
type PersistedAudiobookRun = {
  batch: AudiobookBatch | null;
  single: AudiobookRunRequest | null;
};

function isRunRequest(value: unknown): value is AudiobookRunRequest {
  if (typeof value !== "object" || value === null) return false;
  const req = value as Record<string, unknown>;
  return (
    typeof req.bookId === "string" &&
    req.bookId.length > 0 &&
    typeof req.title === "string" &&
    typeof req.voice === "string" &&
    req.voice.length > 0 &&
    typeof req.path === "string" &&
    req.path.length > 0
  );
}

function hasUnfinishedBatch(batch: AudiobookBatch | null): batch is AudiobookBatch {
  if (!batch || !Array.isArray(batch.items)) return false;
  if (batch.status !== "done") return true;
  return batch.items.some(
    (item) =>
      item.phase === "pending" ||
      item.phase === "failed" ||
      item.phase === "paused" ||
      item.phase === "cancelled",
  );
}

function persistableBatch(batch: AudiobookBatch | null): AudiobookBatch | null {
  if (!hasUnfinishedBatch(batch)) return null;
  return {
    status: batch.status,
    next: batch.next,
    items: batch.items.map((item) => ({
      bookId: item.bookId,
      title: item.title,
      voice: item.voice,
      path: item.path,
      phase: item.phase,
      reason: item.reason,
      chapters: item.chapters,
      bytes: item.bytes,
    })),
  };
}

function restoredStatus(batch: AudiobookBatch): AudiobookBatch["status"] {
  if (batch.status === "running") return "paused";
  // 停止整批 already pushed `next` past the tail. A crash before its
  // cooperative settle must not revive books the reader deliberately stopped;
  // 暂停整批 leaves a pending tail and is just another interrupted batch, so it
  // must come back as paused with 「继续队列」 still available.
  if (batch.status === "stopping") {
    return batch.next >= batch.items.length ? "done" : "paused";
  }
  return batch.status;
}

function restoreBatch(batch: AudiobookBatch): AudiobookBatch {
  const status = restoredStatus(batch);
  return {
    status,
    next: batch.next,
    items: batch.items.map((item) => ({
      bookId: item.bookId,
      title: item.title,
      voice: item.voice,
      path: item.path,
      // The command died with the process; its book goes back to the head of
      // the queue unless the reader had pressed 停止整批.
      phase:
        item.phase === "running"
          ? status === "done"
            ? ("cancelled" as const)
            : ("paused" as const)
          : item.phase,
      reason: item.reason,
      chapters: item.chapters,
      bytes: item.bytes,
    })),
  };
}

function firstRestoredItem(batch: AudiobookBatch): AudiobookBatchItem | undefined {
  return (
    batch.items.find(
      (item) => item.phase === "paused" || item.phase === "pending" || item.phase === "cancelled",
    ) ?? batch.items.find((item) => item.phase === "failed")
  );
}

/** A live or deliberately paused single run needs cross-restart intent: its
 *  directory is the thing that makes a resume skip what is already on disk.
 *  A success has its manifest, a stop was final, and a failed run keeps its
 *  error in the session it happened in. A batch owns its head run, so `single`
 *  stays null there. The restored placeholder is `paused` too, so it survives
 *  another restart if the reader never got around to clicking 继续. */
function persistableSingle(
  run: AudiobookRun | null,
  batch: AudiobookBatch | null,
): AudiobookRunRequest | null {
  if (batch !== null || run === null) return null;
  const unfinished =
    run.status === "running" || run.status === "stopping" || (run.status === "done" && run.paused);
  if (!unfinished) return null;
  return { bookId: run.bookId, title: run.title, voice: run.voice, path: run.path };
}

/** The dialog's `resume()` and the pill's `继续` both need a terminal run to
 *  hold the original request; no command is issued until the reader clicks. */
function restoredRun(request: AudiobookRunRequest): AudiobookRun {
  return {
    ...request,
    requestId: "restored",
    done: 0,
    total: 0,
    chapterTitle: "",
    label: "等待继续",
    status: "done",
    failed: null,
    cancelled: true,
    paused: true,
  };
}

const createAudiobookRun: StateCreator<AudiobookRunState> = (set, get) => ({
  run: null,
  lastExport: null,
  batch: null,
  recovered: false,
  batchSheetOpen: false,
  background: false,
  foregroundOpen: false,
  setBackground: (background) => set({ background }),
  // 生成/补全/标签的同一条规则：回对话框就有完整进度界面，右下角让位。
  // 但打开「另一本书」的追加对话框时，正在导出的书要留在胶囊里，不能被
  // background=false 顺手藏掉。
  openForeground: (forBook) => {
    const current = get().run;
    const sameRun = forBook === undefined || current?.bookId === forBook;
    set({
      foregroundOpen: true,
      background: isLive(current) && !sameRun ? get().background : false,
    });
  },
  /**
   * Closes the dialog — and hands a live run to the pill.
   *
   * Closing is not cancelling: the run lives in this store and keeps
   * synthesising. This used to leave `background` false, so a reader who
   * dismissed the dialog with a click outside (or Escape) was left with a job
   * still running and nothing on screen saying so — no progress, no 停止. The
   * pill only ever appeared after pressing 后台运行, which is the same hand-off
   * spelled out. A finished run leaves nothing behind: the dialog was the
   * result view, and closing it dismisses the result.
   */
  closeForeground: () => {
    const current = get().run;
    set({
      foregroundOpen: false,
      background: current !== null && current.status !== "done",
    });
  },
  collapsed: false,
  setCollapsed: (collapsed) => set({ collapsed }),
  openBatchSheet: () => set({ batchSheetOpen: true }),
  closeBatchSheet: () => set({ batchSheetOpen: false }),

  start: (request) => {
    set({ recovered: false });
    beginRun(request, { batchId: null, index: null });
  },

  enqueueBatch: (requests) => {
    if (requests.length === 0) return;
    set({ recovered: false });
    if (isLive(get().run)) {
      get().enqueueMore(requests);
      return;
    }
    const batchId = ++batchToken;
    set({
      batch: {
        items: requests.map((request) => ({ ...request, phase: "pending" })),
        next: 0,
        status: "running",
      },
      background: true,
      collapsed: false,
    });
    advanceBatch(batchId);
  },

  enqueueMore: (requests) => {
    if (requests.length === 0) return;
    set({ recovered: false });
    const current = get().run;
    if (!isLive(current)) {
      get().enqueueBatch(requests);
      return;
    }
    if (current.status === "stopping") {
      showToast("error", "导出正在停止，等它结束再追加。");
      return;
    }
    const batch = get().batch;
    if (batch) {
      if (batch.status !== "running") {
        showToast("error", "队列已结束，请重新选择要导出的书。");
        return;
      }
      const path = batch.items[0]?.path ?? current.path;
      set({
        batch: {
          ...batch,
          items: [
            ...batch.items,
            ...requests.map((request) => ({
              bookId: request.bookId,
              title: request.title,
              // Each book keeps its own voice; only the directory is shared.
              voice: request.voice,
              path,
              phase: "pending" as const,
            })),
          ],
        },
      });
      showToast("success", `已加入 ${requests.length} 本到当前队列`);
      return;
    }

    // A single export is a queue of one until someone adds to it. Promote it
    // in place: the running command keeps its requestId and simply finds its
    // slot in the new batch when it settles.
    ++batchToken;
    set({
      batch: {
        items: [
          {
            bookId: current.bookId,
            title: current.title,
            voice: current.voice,
            path: current.path,
            phase: "running",
            requestId: current.requestId,
          },
          ...requests.map((request) => ({
            bookId: request.bookId,
            title: request.title,
            voice: request.voice,
            path: current.path,
            phase: "pending" as const,
          })),
        ],
        next: 1,
        status: "running",
      },
    });
    showToast("success", `已加入 ${requests.length} 本到当前队列`);
  },

  removeFromBatch: (index) => {
    const batch = get().batch;
    if (!batch || batch.status !== "running") return;
    const item = batch.items[index];
    // The live book has a command in flight; removing its slot would orphan
    // the settle callback. Only settled and not-yet-started books may go.
    if (!item || item.phase === "running") return;
    const items = batch.items.filter((_, i) => i !== index);
    // `next` counts everything already handed to Rust. Removing a settled
    // item from before the cursor shrinks that count; removing one after it
    // leaves the cursor pointing at the same book.
    const next = index < batch.next ? batch.next - 1 : batch.next;
    set({ batch: { ...batch, items, next } });
    showToast("success", `已从队列移除《${item.title}》`);
  },

  moveInBatch: (index, direction) => {
    const batch = get().batch;
    if (!batch || batch.status !== "running") return;
    const target = index + direction;
    // Only the pending tail may be reordered: it starts at `next`, and the
    // book at `next - 1` is the one Rust is synthesising right now.
    if (index < batch.next || target < batch.next) return;
    if (index >= batch.items.length || target >= batch.items.length) return;
    const items = [...batch.items];
    const current = items[index];
    if (current?.phase !== "pending") return;
    const other = items[target];
    if (other?.phase !== "pending") return;
    items[index] = other;
    items[target] = current;
    set({ batch: { ...batch, items } });
  },

  cancelBatch: () => {
    const batch = get().batch;
    if (!batch || batch.status !== "running") return;
    set({
      recovered: false,
      batch: {
        ...batch,
        status: "stopping",
        next: batch.items.length,
        items: batch.items.map((entry) =>
          entry.phase === "pending"
            ? Object.assign({}, entry, { phase: "cancelled" as const })
            : entry,
        ),
      },
    });
    stopActiveRequest(false);
  },

  pauseBatch: () => {
    const batch = get().batch;
    if (!batch || batch.status !== "running") return;
    // Unlike 停止整批, the tail stays `pending` and `next` stays put: the
    // paused book keeps its slot at `next - 1` for the settle callback.
    set({ recovered: false, batch: { ...batch, status: "stopping" } });
    stopActiveRequest(true);
  },

  resumeBatch: () => {
    const batch = get().batch;
    if (!batch || (batch.status !== "paused" && batch.status !== "done")) return;
    if (isLive(get().run)) return;
    // First unfinished book wins. Failed items are left for 「重试失败项」 —
    // resuming a batch is not an implicit retry of an already-failed chapter.
    const index = batch.items.findIndex(
      (item) => item.phase === "paused" || item.phase === "pending" || item.phase === "cancelled",
    );
    if (index < 0) return;
    const items = batch.items.map((item, i) =>
      i === index
        ? { ...item, phase: "pending" as const, requestId: undefined, reason: undefined }
        : item,
    );
    set({
      recovered: false,
      batch: { ...batch, items, next: index, status: "running" },
      background: true,
      collapsed: false,
    });
    advanceBatch(batchToken);
  },

  resume: () => {
    const batch = get().batch;
    if (batch && (batch.status === "paused" || batch.status === "done")) {
      get().resumeBatch();
      return;
    }
    const current = get().run;
    // A completed success has nothing to resume; failures already have 重试.
    if (!current) return;
    if (current.status === "running" || current.status === "stopping") return;
    if (!current.cancelled && !current.paused && current.status !== "failed") return;
    get().start({
      bookId: current.bookId,
      title: current.title,
      // The voice the book was stopped with is the default. A stopped run may
      // have been the head of a batch that has since been cleared; `start`
      // then rebuilds a single run carrying exactly that voice and path.
      voice: current.voice,
      path: current.path,
    });
  },

  retryFailed: (index) => {
    const batch = get().batch;
    if (!batch || batch.status === "stopping") return;
    const indices = batch.items.flatMap((item, i) =>
      (index === undefined ? item.phase === "failed" : i === index && item.phase === "failed")
        ? [i]
        : [],
    );
    if (indices.length === 0) return;
    const requeued = requeueFailedItems(batch, indices);
    if (!requeued) return;

    if (batch.status === "running" || batch.status === "paused") {
      set({ recovered: false, batch: requeued });
      showToast(
        "success",
        batch.status === "paused"
          ? `已把 ${indices.length} 本失败的书重新排队，点「继续队列」开始`
          : `已把 ${indices.length} 本失败的书排到队尾，当前导出结束后继续`,
      );
      return;
    }

    // A finished batch has no in-flight command; starting the retry here is
    // the same terminal-callback-only path the FIFO uses for every other book.
    set({ recovered: false, batch: { ...requeued, status: "running" } });
    advanceBatch(batchToken);
    showToast("success", `已重新导出 ${indices.length} 本失败的书`);
  },

  dismiss: () => set({ background: false }),

  cancel: () => {
    const batch = get().batch;
    if (batch?.status === "running") {
      get().cancelBatch();
      return;
    }
    stopActiveRequest(false);
  },

  pause: () => {
    const batch = get().batch;
    if (batch?.status === "running") {
      get().pauseBatch();
      return;
    }
    stopActiveRequest(true);
  },
});

export const useAudiobookRun = create<AudiobookRunState>()(
  persist(createAudiobookRun, {
    name: "fangce.audiobook-run",
    version: 1,
    storage: createJSONStorage(() => ({
      getItem: (name) => localStorage.getItem(name),
      setItem: (name, value) => {
        // 进度事件每次 setState 都会走到 persist；队列没变就不重复写盘。
        if (localStorage.getItem(name) !== value) localStorage.setItem(name, value);
      },
      removeItem: (name) => localStorage.removeItem(name),
    })),
    partialize: (state): PersistedAudiobookRun => ({
      batch: persistableBatch(state.batch),
      single: persistableSingle(state.run, state.batch),
    }),
    merge: (persisted, current) => {
      const stored = (persisted ?? {}) as Partial<PersistedAudiobookRun>;
      const storedBatch = stored.batch ?? null;
      if (hasUnfinishedBatch(storedBatch)) {
        const batch = restoreBatch(storedBatch);
        const first = firstRestoredItem(batch);
        return {
          ...current,
          batch,
          // 胶囊固定读 `run` 拿标题和本数；这里只放占位，不会发任何请求。
          run: first ? restoredRun(first) : null,
          background: true,
          recovered: true,
        };
      }
      // 单本导出与队列互斥：活着的单本 run 不会同时有 batch。恢复成暂停占位，
      // 让对话框的「继续导出」和胶囊的「继续」都拿到原目录与原音色。
      if (!isRunRequest(stored.single)) return current;
      return {
        ...current,
        run: restoredRun(stored.single),
        background: true,
        recovered: true,
      };
    },
  }),
);
