import { act, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import type { AudiobookExportProgress, AudiobookExportSummary } from "@/lib/bindings";

/** Captured at module import: the store subscribes at module scope, so the
 *  handler exists without any component being rendered. */
const hook = vi.hoisted(() => ({
  progress: null as ((event: AudiobookExportProgress) => void) | null,
}));

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  ipc: {
    ttsExportBook: vi.fn(),
    ttsExportCancel: vi.fn(async () => undefined),
  },
  onAudiobookExportProgress: vi.fn(async (handler: (event: AudiobookExportProgress) => void) => {
    hook.progress = handler;
    return undefined;
  }),
}));

vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));

import { ipc } from "@/lib/ipc";
import { showToast } from "@/stores/toasts";
import { useAudiobookRun } from "./audiobookRun";

const startExport = vi.mocked(ipc.ttsExportBook);
const cancelExport = vi.mocked(ipc.ttsExportCancel);
const toast = vi.mocked(showToast);
const run = () => useAudiobookRun.getState().run;
const state = () => useAudiobookRun.getState();

const request = {
  bookId: "b1",
  title: "看见",
  voice: "zh-CN-YunjianNeural",
  path: "/tmp/audiobooks",
};

function progress(requestId: string, done: number, total = 12): AudiobookExportProgress {
  return {
    bookId: "b1",
    requestId,
    done,
    total,
    chapter: 2,
    chapterTitle: "第二章",
    label: "正在合成",
    cancelled: false,
  };
}

function summary(bookId: string, cancelled = false): AudiobookExportSummary {
  return {
    bookId,
    path: `/tmp/${bookId}`,
    chapters: cancelled ? 0 : 3,
    bytes: cancelled ? 512_000 : 3_000_000,
    skipped: 0,
    skippedSentences: [],
    voiceSwitches: 0,
    cancelled,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sequentialIds() {
  let n = 0;
  vi.stubGlobal("crypto", { randomUUID: () => `req-${++n}` });
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("crypto", { randomUUID: () => "req-1" });
  startExport.mockReset();
  cancelExport.mockClear();
  toast.mockClear();
  useAudiobookRun.setState({
    run: null,
    batch: null,
    recovered: false,
    batchSheetOpen: false,
    collapsed: false,
    background: false,
    foregroundOpen: false,
  });
});

it("keeps taking progress with no UI mounted and drops other runs' events", async () => {
  startExport.mockImplementation(() => new Promise(() => {}));
  useAudiobookRun.getState().start(request);
  expect(startExport).toHaveBeenCalledWith("b1", request.voice, request.path, "req-1");

  act(() => hook.progress?.(progress("another-run", 11)));
  expect(run()?.done).toBe(0);

  act(() => hook.progress?.(progress("req-1", 3)));
  expect(run()).toMatchObject({
    done: 3,
    total: 12,
    chapterTitle: "第二章",
    status: "running",
  });
});

it("cancels with the live request id and shows the stop before Rust settles", async () => {
  startExport.mockImplementation(() => new Promise(() => {}));
  useAudiobookRun.getState().start(request);
  useAudiobookRun.getState().start(request);
  expect(startExport).toHaveBeenCalledTimes(1);
  expect(toast).toHaveBeenCalledWith("error", expect.stringContaining("正在导出"));

  useAudiobookRun.getState().cancel();
  expect(cancelExport).toHaveBeenCalledWith("req-1");
  expect(run()?.status).toBe("stopping");
});

it("settles a stop without losing the sentences already written", async () => {
  let finish: ((value: AudiobookExportSummary) => void) | null = null;
  startExport.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  useAudiobookRun.getState().start(request);
  act(() => hook.progress?.(progress("req-1", 3)));
  await act(async () => {
    finish?.({
      bookId: "b1",
      path: "/tmp/看见",
      chapters: 1,
      bytes: 512_000,
      skipped: 0,
      skippedSentences: [],
      voiceSwitches: 0,
      cancelled: true,
    });
  });

  expect(run()).toMatchObject({ status: "done", done: 3, label: "已停止", cancelled: true });
  expect(toast).toHaveBeenCalledWith("success", expect.stringContaining("下次继续会跳过"));
  // A cancelled run has no finished folder to point at yet.
  expect(state().lastExport).toBeNull();
});

it("announces completion from the store when nobody is watching", async () => {
  startExport.mockResolvedValue({
    bookId: "b1",
    path: "/tmp/看见",
    chapters: 23,
    bytes: 3_000_000,
    skipped: 4,
    skippedSentences: [],
    voiceSwitches: 0,
    cancelled: false,
  });
  useAudiobookRun.getState().start(request);
  await waitFor(() => expect(run()?.status).toBe("done"));
  expect(run()?.cancelled).toBe(false);
  expect(toast).toHaveBeenCalledWith("success", "导出完成：23 章");
  // Where it went is remembered for the next time the dialog opens.
  expect(state().lastExport).toMatchObject({ ...request, chapters: 23, bytes: 3_000_000 });
});

it("reports skipped sentences in the toast and keeps them for the dialog", async () => {
  const skippedSentences = [
    { chapter: 17, sentence: 194, text: "С.О." },
    { chapter: 35, sentence: 75, text: "[«С предъявленными…" },
  ];
  startExport.mockResolvedValue({
    bookId: "b1",
    path: "/tmp/看见",
    chapters: 23,
    bytes: 3_000_000,
    skipped: 0,
    skippedSentences,
    voiceSwitches: 0,
    cancelled: false,
  });
  useAudiobookRun.getState().start(request);
  await waitFor(() => expect(run()?.status).toBe("done"));
  expect(toast).toHaveBeenCalledWith("success", "导出完成：23 章，跳过 2 句无法朗读");
  expect(state().lastExport?.skippedSentences).toEqual(skippedSentences);
});

it("reports automatic voice switches in the toast and last export", async () => {
  startExport.mockResolvedValue({
    bookId: "b1",
    path: "/tmp/看见",
    chapters: 23,
    bytes: 3_000_000,
    skipped: 0,
    skippedSentences: [],
    voiceSwitches: 5,
    cancelled: false,
  });
  useAudiobookRun.getState().start(request);
  await waitFor(() => expect(run()?.status).toBe("done"));
  expect(toast).toHaveBeenCalledWith("success", "导出完成：23 章，5 句已自动切换音色");
  expect(state().lastExport?.voiceSwitches).toBe(5);
});

it("keeps the pill hidden until the reader hands the run over", async () => {
  startExport.mockImplementation(() => new Promise(() => {}));

  state().start(request);
  expect(state().background).toBe(false);
  expect(state().foregroundOpen).toBe(false);

  state().setBackground(true);
  expect(state().background).toBe(true);
  // 胶囊的「返回界面」回到对话框：前台有完整进度，右下角该让位。
  state().openForeground();
  expect(state()).toMatchObject({ foregroundOpen: true, background: false });
});

it("hands a live run to the pill when the dialog is closed", () => {
  startExport.mockImplementation(() => new Promise(() => {}));

  state().start(request);
  state().openForeground();
  expect(state()).toMatchObject({ foregroundOpen: true, background: false });

  // A click outside the dialog, or Escape, lands here. The run is not
  // cancelled by closing, so the pill has to take it — otherwise it keeps
  // synthesising with nothing on screen saying so, and no way to stop it.
  state().closeForeground();
  expect(state()).toMatchObject({ foregroundOpen: false, background: true });
});

it("leaves no pill behind when the dialog closes on a finished run", async () => {
  startExport.mockResolvedValue({
    bookId: "b1",
    path: "/tmp/看见",
    chapters: 23,
    bytes: 3_000_000,
    skipped: 0,
    skippedSentences: [],
    voiceSwitches: 0,
    cancelled: false,
  });

  state().start(request);
  await waitFor(() => expect(run()?.status).toBe("done"));
  state().openForeground();
  state().closeForeground();

  // The dialog was the result view; closing it dismisses the result rather
  // than parking a "已完成" capsule in the corner.
  expect(state()).toMatchObject({ foregroundOpen: false, background: false });
});

it("leaves the open foreground dialog alone when a run starts", async () => {
  startExport.mockImplementation(() => new Promise(() => {}));
  useAudiobookRun.setState({ foregroundOpen: true });
  useAudiobookRun.getState().start(request);
  expect(useAudiobookRun.getState().foregroundOpen).toBe(true);
  expect(useAudiobookRun.getState().background).toBe(false);
});

it("does not carry the old pill into a later run", async () => {
  startExport.mockResolvedValue({
    bookId: "b1",
    path: "/tmp/看见",
    chapters: 23,
    bytes: 3_000_000,
    skipped: 0,
    skippedSentences: [],
    voiceSwitches: 0,
    cancelled: false,
  });
  useAudiobookRun.getState().start(request);
  useAudiobookRun.getState().setBackground(true);
  await waitFor(() => expect(run()?.status).toBe("done"));

  useAudiobookRun.getState().start({ ...request, bookId: "b2" });
  expect(useAudiobookRun.getState().background).toBe(false);
});

it("opens another book's dialog without hiding the live run's pill", async () => {
  startExport.mockImplementation(() => new Promise(() => {}));
  useAudiobookRun.getState().start(request);
  useAudiobookRun.getState().setBackground(true);

  useAudiobookRun.getState().openForeground("b2");
  expect(useAudiobookRun.getState()).toMatchObject({ foregroundOpen: true, background: true });
  // The add dialog is a normal flow now, not an error toast.
  expect(toast).not.toHaveBeenCalled();
});

it("surfaces a command rejection as a failed terminal state, not a completed run", async () => {
  startExport.mockRejectedValue("Edge 语音请求超时");
  useAudiobookRun.getState().start(request);
  await waitFor(() => expect(run()?.status).toBe("failed"));
  expect(run()?.failed).toBe("Edge 语音请求超时");
  expect(toast).toHaveBeenCalledWith("error", expect.stringContaining("Edge 语音请求超时"));
});

it("lets a new run replace a failed one, keeping the pill out of the way", async () => {
  startExport.mockRejectedValueOnce("Edge 语音请求超时");
  useAudiobookRun.getState().start(request);
  await waitFor(() => expect(run()?.status).toBe("failed"));

  startExport.mockImplementation(() => new Promise(() => {}));
  useAudiobookRun.getState().setBackground(true);
  useAudiobookRun.getState().start({ ...request, bookId: "b2" });
  expect(startExport).toHaveBeenCalledTimes(2);
  expect(run()).toMatchObject({ bookId: "b2", status: "running", failed: null });
  expect(state().background).toBe(false);
});

it("clears a finished batch before a later single export takes the pill", async () => {
  sequentialIds();
  startExport.mockResolvedValueOnce(summary("b1")).mockImplementation(() => new Promise(() => {}));

  state().enqueueBatch([request]);
  await waitFor(() => expect(state().batch?.status).toBe("done"));

  state().start({ ...request, bookId: "b2" });
  expect(state().batch).toBeNull();
  expect(state().batchSheetOpen).toBe(false);
  expect(startExport).toHaveBeenLastCalledWith("b2", request.voice, request.path, "req-2");
});

it("starts the next queued book only after the current command settles", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  const second = deferred<AudiobookExportSummary>();
  startExport.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

  state().enqueueBatch([request, { ...request, bookId: "b2" }]);
  expect(startExport).toHaveBeenCalledTimes(1);
  expect(startExport).toHaveBeenCalledWith("b1", request.voice, request.path, "req-1");
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["running", "pending"]);

  await act(async () => {
    first.resolve(summary("b1"));
    await first.promise;
  });
  expect(startExport).toHaveBeenCalledTimes(2);
  expect(startExport).toHaveBeenCalledWith("b2", request.voice, request.path, "req-2");

  await act(async () => {
    second.resolve(summary("b2"));
    await second.promise;
  });
  expect(state().batch).toMatchObject({ status: "done", next: 2 });
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["succeeded", "succeeded"]);
});

it("promotes a live single run into a batch and advances when it settles", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  startExport.mockReturnValueOnce(first.promise).mockImplementation(() => new Promise(() => {}));

  state().start(request);
  state().enqueueMore([{ ...request, bookId: "b2" }]);

  expect(startExport).toHaveBeenCalledTimes(1);
  expect(state().batch).toMatchObject({ next: 1, status: "running" });
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["running", "pending"]);

  await act(async () => {
    first.resolve(summary("b1"));
    await first.promise;
  });
  expect(startExport).toHaveBeenCalledTimes(2);
  expect(startExport).toHaveBeenLastCalledWith("b2", request.voice, request.path, "req-2");
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["succeeded", "running"]);
});

it("appends to a live batch without launching another command", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  startExport.mockReturnValueOnce(first.promise).mockImplementation(() => new Promise(() => {}));

  state().enqueueBatch([request]);
  state().enqueueMore([{ ...request, bookId: "b2" }]);

  expect(startExport).toHaveBeenCalledTimes(1);
  expect(state().batch?.items.map((item) => item.bookId)).toEqual(["b1", "b2"]);
  expect(state().batch?.items[1]).toMatchObject({
    phase: "pending",
    voice: request.voice,
    path: request.path,
  });

  await act(async () => {
    first.resolve(summary("b1"));
    await first.promise;
  });
  expect(startExport).toHaveBeenCalledTimes(2);
  expect(startExport).toHaveBeenLastCalledWith("b2", request.voice, request.path, "req-2");
});

it("keeps each appended book's own voice but the queue's directory", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  startExport.mockReturnValueOnce(first.promise).mockImplementation(() => new Promise(() => {}));

  state().enqueueBatch([request]);
  const otherVoice = "zh-CN-XiaoxiaoNeural";
  state().enqueueMore([{ ...request, bookId: "b2", voice: otherVoice, path: "/tmp/other" }]);

  expect(state().batch?.items[1]).toMatchObject({
    voice: otherVoice,
    path: request.path,
    phase: "pending",
  });

  await act(async () => {
    first.resolve(summary("b1"));
    await first.promise;
  });
  // The voice reaches the actual export, not just the list; the directory
  // stays with the first book's.
  expect(startExport).toHaveBeenLastCalledWith("b2", otherVoice, request.path, "req-2");
});

it("removes a pending book without skipping the next one", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  startExport.mockReturnValueOnce(first.promise).mockImplementation(() => new Promise(() => {}));

  state().enqueueBatch([request, { ...request, bookId: "b2" }, { ...request, bookId: "b3" }]);
  // Drop the first pending item; the running slot and cursor stay put.
  state().removeFromBatch(1);
  expect(state().batch?.items.map((item) => item.bookId)).toEqual(["b1", "b3"]);
  expect(state().batch).toMatchObject({ next: 1, status: "running" });

  await act(async () => {
    first.resolve(summary("b1"));
    await first.promise;
  });
  expect(startExport).toHaveBeenLastCalledWith("b3", request.voice, request.path, "req-2");
});

it("shrinks the cursor when a settled book is removed so nothing is skipped", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  startExport.mockReturnValueOnce(first.promise).mockImplementation(() => new Promise(() => {}));

  state().enqueueBatch([request, { ...request, bookId: "b2" }, { ...request, bookId: "b3" }]);
  await act(async () => {
    first.resolve(summary("b1"));
    await first.promise;
  });
  // b1 succeeded, b2 is running, b3 pending. Removing b1 must not make b3
  // look like the second item and get handed out twice.
  state().removeFromBatch(0);
  expect(state().batch?.items.map((item) => item.bookId)).toEqual(["b2", "b3"]);
  expect(state().batch).toMatchObject({ next: 1, status: "running" });
  expect(state().batch?.items[0]?.phase).toBe("running");
});

it("never removes the running book", () => {
  sequentialIds();
  startExport.mockImplementation(() => new Promise(() => {}));
  state().enqueueBatch([request, { ...request, bookId: "b2" }]);

  state().removeFromBatch(0);
  expect(state().batch?.items.map((item) => item.bookId)).toEqual(["b1", "b2"]);
  expect(state().batch).toMatchObject({ next: 1 });
});

it("reorders only the pending tail and never moves the running book", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  startExport.mockReturnValueOnce(first.promise).mockImplementation(() => new Promise(() => {}));

  state().enqueueBatch([request, { ...request, bookId: "b2" }, { ...request, bookId: "b3" }]);
  state().moveInBatch(1, 1);
  expect(state().batch?.items.map((item) => item.bookId)).toEqual(["b1", "b3", "b2"]);
  expect(state().batch).toMatchObject({ next: 1 });

  // The first slot is in flight, so dragging a pending book above it is a no-op.
  state().moveInBatch(1, -1);
  expect(state().batch?.items.map((item) => item.bookId)).toEqual(["b1", "b3", "b2"]);
  expect(state().moveInBatch(0, 1)).toBeUndefined();

  await act(async () => {
    first.resolve(summary("b1"));
    await first.promise;
  });
  expect(startExport).toHaveBeenLastCalledWith("b3", request.voice, request.path, "req-2");
});

it("continues the queue when one book fails", async () => {
  sequentialIds();
  startExport
    .mockRejectedValueOnce("Edge 语音请求超时")
    .mockImplementation(() => new Promise(() => {}));

  state().enqueueBatch([request, { ...request, bookId: "b2" }]);
  await waitFor(() => expect(startExport).toHaveBeenCalledTimes(2));
  expect(state().batch?.items[0]).toMatchObject({
    phase: "failed",
    reason: "Edge 语音请求超时",
  });
  expect(state().batch?.items.at(1)?.phase).toBe("running");
});

it("cancels the current book and never starts the pending ones", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  startExport.mockReturnValueOnce(first.promise);

  state().enqueueBatch([request, { ...request, bookId: "b2" }]);
  state().cancelBatch();
  expect(cancelExport).toHaveBeenCalledWith("req-1");
  expect(state().batch?.items.at(1)?.phase).toBe("cancelled");

  await act(async () => {
    first.resolve(summary("b1", true));
    await first.promise;
  });
  expect(startExport).toHaveBeenCalledTimes(1);
  expect(state().batch).toMatchObject({ status: "done" });
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["cancelled", "cancelled"]);
});

it("pauses without starting pending books and keeps them for resume", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  startExport.mockReturnValueOnce(first.promise).mockImplementation(() => new Promise(() => {}));

  state().enqueueBatch([request, { ...request, bookId: "b2" }]);
  state().pause();
  expect(cancelExport).toHaveBeenCalledWith("req-1");
  expect(run()).toMatchObject({ status: "stopping", label: "正在暂停" });
  // Unlike 停止整批, the tail is untouched.
  expect(state().batch?.items.at(1)?.phase).toBe("pending");

  await act(async () => {
    first.resolve(summary("b1", true));
    await first.promise;
  });
  expect(startExport).toHaveBeenCalledTimes(1);
  expect(state().batch).toMatchObject({ status: "paused", next: 1 });
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["paused", "pending"]);
  expect(run()).toMatchObject({
    status: "done",
    label: "已暂停",
    cancelled: true,
    paused: true,
  });
});

it("resumes a paused queue from the paused book with that book's voice", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  const second = deferred<AudiobookExportSummary>();
  const otherVoice = "zh-CN-XiaoxiaoNeural";
  startExport
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockImplementation(() => new Promise(() => {}));

  state().enqueueBatch([request, { ...request, bookId: "b2", voice: otherVoice }]);
  await act(async () => {
    first.resolve(summary("b1"));
    await first.promise;
  });
  // b2 is now in flight with its own voice, and gets paused mid-book.
  state().pause();
  await act(async () => {
    second.resolve(summary("b2", true));
    await second.promise;
  });
  expect(state().batch).toMatchObject({ status: "paused", next: 2 });

  state().resume();
  expect(startExport).toHaveBeenCalledTimes(3);
  expect(startExport).toHaveBeenLastCalledWith("b2", otherVoice, request.path, "req-3");
  expect(state().batch).toMatchObject({ status: "running", next: 2 });
});

it("resumes a stopped single run with the voice it was stopped with", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  startExport.mockReturnValueOnce(first.promise).mockImplementation(() => new Promise(() => {}));

  state().start(request);
  state().pause();
  await act(async () => {
    first.resolve(summary("b1", true));
    await first.promise;
  });
  expect(run()).toMatchObject({ status: "done", paused: true, voice: request.voice });

  state().resume();
  expect(startExport).toHaveBeenCalledTimes(2);
  expect(startExport).toHaveBeenLastCalledWith("b1", request.voice, request.path, "req-2");
  expect(run()).toMatchObject({ status: "running", paused: false });
});

it("can resume a stopped batch from its cancelled head", async () => {
  sequentialIds();
  const first = deferred<AudiobookExportSummary>();
  startExport.mockReturnValueOnce(first.promise).mockImplementation(() => new Promise(() => {}));

  state().enqueueBatch([request, { ...request, bookId: "b2" }]);
  state().cancelBatch();
  await act(async () => {
    first.resolve(summary("b1", true));
    await first.promise;
  });
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["cancelled", "cancelled"]);

  state().resume();
  expect(startExport).toHaveBeenCalledTimes(2);
  expect(state().batch?.items[0]?.phase).toBe("running");
  expect(state().batch).toMatchObject({ status: "running", next: 1 });
});

it("retries only failed items with the original directory and voice, keeping the results", async () => {
  sequentialIds();
  startExport.mockRejectedValueOnce("Edge 语音请求超时").mockResolvedValueOnce(summary("b2"));

  state().enqueueBatch([request, { ...request, bookId: "b2" }]);
  await waitFor(() => expect(state().batch?.status).toBe("done"));
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["failed", "succeeded"]);

  startExport.mockImplementation(() => new Promise(() => {}));
  state().retryFailed();
  expect(startExport).toHaveBeenLastCalledWith("b1", request.voice, request.path, "req-3");
  expect(state().batch?.items.map((item) => item.bookId)).toEqual(["b2", "b1"]);
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["succeeded", "running"]);
});

it("requeues a failed book from a running batch without a second export", async () => {
  sequentialIds();
  const second = deferred<AudiobookExportSummary>();
  const third = deferred<AudiobookExportSummary>();
  startExport
    .mockRejectedValueOnce("Edge 语音请求超时")
    .mockReturnValueOnce(second.promise)
    .mockReturnValueOnce(third.promise)
    .mockImplementation(() => new Promise(() => {}));

  state().enqueueBatch([request, { ...request, bookId: "b2" }, { ...request, bookId: "b3" }]);
  await waitFor(() => expect(startExport).toHaveBeenCalledTimes(2));
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["failed", "running", "pending"]);

  state().retryFailed(0);
  expect(startExport).toHaveBeenCalledTimes(2);
  expect(state().batch).toMatchObject({ status: "running", next: 1 });
  expect(state().batch?.items.map((item) => item.bookId)).toEqual(["b2", "b3", "b1"]);
  expect(state().batch?.items.at(-1)).toMatchObject({
    phase: "pending",
    voice: request.voice,
    path: request.path,
  });
  expect(state().batch?.items.at(-1)?.reason).toBeUndefined();

  // The retry waits its turn: the pending books ahead of it still go first.
  await act(async () => {
    second.resolve(summary("b2"));
    await second.promise;
  });
  expect(startExport).toHaveBeenLastCalledWith("b3", request.voice, request.path, "req-3");
  await act(async () => {
    third.resolve(summary("b3"));
    await third.promise;
  });
  expect(startExport).toHaveBeenLastCalledWith("b1", request.voice, request.path, "req-4");
  expect(state().batch?.items.at(-1)?.phase).toBe("running");
});

function storeQueue(batch: {
  items: Array<Record<string, unknown>>;
  next: number;
  status: string;
}) {
  localStorage.setItem("fangce.audiobook-run", JSON.stringify({ state: { batch }, version: 1 }));
}

it("restores an interrupted batch as paused and resumes its first unfinished book", async () => {
  sequentialIds();
  startExport.mockImplementation(() => new Promise(() => {}));
  storeQueue({
    items: [
      { ...request, phase: "running", requestId: "old-request", chapters: 5 },
      { ...request, bookId: "b2", phase: "pending" },
    ],
    next: 1,
    status: "running",
  });

  await act(async () => {
    await useAudiobookRun.persist.rehydrate();
  });

  expect(state()).toMatchObject({
    background: true,
    recovered: true,
    batch: { status: "paused", next: 1 },
    run: { bookId: "b1", requestId: "restored", paused: true, cancelled: true },
  });
  expect(state().batch?.items[0]).toMatchObject({ phase: "paused", chapters: 5 });
  expect(state().batch?.items[0]).not.toHaveProperty("requestId");

  state().resumeBatch();
  expect(startExport).toHaveBeenCalledWith("b1", request.voice, request.path, "req-1");
  expect(state()).toMatchObject({ recovered: false, batch: { status: "running", next: 1 } });
});

it("does not revive books the reader stopped before quitting", async () => {
  storeQueue({
    items: [
      { ...request, phase: "running", requestId: "old-request" },
      { ...request, bookId: "b2", phase: "cancelled" },
    ],
    next: 2,
    status: "stopping",
  });

  await act(async () => {
    await useAudiobookRun.persist.rehydrate();
  });

  expect(state().batch).toMatchObject({ status: "done", next: 2 });
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["cancelled", "cancelled"]);
});

it("restores a queue interrupted mid-pause as paused with its 继续 action intact", async () => {
  sequentialIds();
  startExport.mockImplementation(() => new Promise(() => {}));
  storeQueue({
    items: [
      { ...request, phase: "running", requestId: "old-request", chapters: 5 },
      { ...request, bookId: "b2", phase: "pending" },
    ],
    next: 1,
    status: "stopping",
  });

  await act(async () => {
    await useAudiobookRun.persist.rehydrate();
  });

  expect(state()).toMatchObject({ recovered: true, batch: { status: "paused", next: 1 } });
  expect(state().batch?.items.map((item) => item.phase)).toEqual(["paused", "pending"]);

  state().resumeBatch();
  expect(startExport).toHaveBeenCalledWith("b1", request.voice, request.path, "req-1");
  expect(state()).toMatchObject({ recovered: false, batch: { status: "running" } });
});

it("does not rewrite the queue on every progress event", () => {
  sequentialIds();
  startExport.mockImplementation(() => new Promise(() => {}));
  state().enqueueBatch([request]);
  const writes = vi.spyOn(Storage.prototype, "setItem");

  act(() => hook.progress?.(progress("req-1", 3)));

  expect(writes).not.toHaveBeenCalled();
  writes.mockRestore();
});

it("drops a fully succeeded batch from storage", () => {
  useAudiobookRun.setState({
    batch: {
      items: [{ ...request, phase: "succeeded", chapters: 3, bytes: 1024 }],
      next: 1,
      status: "done",
    },
  });

  const stored = JSON.parse(localStorage.getItem("fangce.audiobook-run") ?? "{}") as {
    state?: { batch?: unknown };
  };
  expect(stored.state?.batch).toBeNull();
});

function storeSingle(single: Record<string, unknown>) {
  localStorage.setItem(
    "fangce.audiobook-run",
    JSON.stringify({ state: { batch: null, single }, version: 1 }),
  );
}

it("restores an interrupted single export as paused with its original directory", async () => {
  sequentialIds();
  startExport.mockImplementation(() => new Promise(() => {}));
  storeSingle({ ...request, voice: "zh-CN-XiaoxiaoNeural" });

  await act(async () => {
    await useAudiobookRun.persist.rehydrate();
  });

  expect(state()).toMatchObject({
    background: true,
    recovered: true,
    run: {
      ...request,
      voice: "zh-CN-XiaoxiaoNeural",
      requestId: "restored",
      status: "done",
      cancelled: true,
      paused: true,
    },
  });
  expect(state().batch).toBeNull();

  state().resume();
  // The directory survives; Rust re-reads the manifest and skips written chapters.
  expect(startExport).toHaveBeenCalledWith("b1", "zh-CN-XiaoxiaoNeural", request.path, "req-1");
  expect(state()).toMatchObject({ recovered: false, run: { status: "running", paused: false } });
});

it("drops a finished or stopped single run from storage", () => {
  startExport.mockImplementation(() => new Promise(() => {}));
  state().start(request);
  act(() => {
    const current = run();
    if (!current) throw new Error("run expected");
    useAudiobookRun.setState({
      run: { ...current, status: "done", cancelled: false, paused: false },
    });
  });
  let stored = JSON.parse(localStorage.getItem("fangce.audiobook-run") ?? "{}") as {
    state?: { single?: unknown };
  };
  expect(stored.state?.single).toBeNull();

  act(() => {
    const current = run();
    if (!current) throw new Error("run expected");
    useAudiobookRun.setState({
      run: { ...current, status: "done", cancelled: true, paused: false },
    });
  });
  stored = JSON.parse(localStorage.getItem("fangce.audiobook-run") ?? "{}") as {
    state?: { single?: unknown };
  };
  expect(stored.state?.single).toBeNull();
});

it("keeps a deliberately paused single run restorable across another restart", async () => {
  startExport.mockImplementation(() => new Promise(() => {}));
  state().start(request);
  act(() => {
    const current = run();
    if (!current) throw new Error("run expected");
    useAudiobookRun.setState({
      run: { ...current, status: "done", cancelled: true, paused: true },
    });
  });

  const stored = JSON.parse(localStorage.getItem("fangce.audiobook-run") ?? "{}") as {
    state?: { single?: unknown };
  };
  expect(stored.state?.single).toEqual(request);

  await act(async () => {
    await useAudiobookRun.persist.rehydrate();
  });
  expect(run()).toMatchObject({ ...request, paused: true, status: "done" });
});

it("does not rewrite the single request on every progress event", () => {
  sequentialIds();
  startExport.mockImplementation(() => new Promise(() => {}));
  state().start(request);
  const writes = vi.spyOn(Storage.prototype, "setItem");

  act(() => hook.progress?.(progress("req-1", 3)));

  expect(writes).not.toHaveBeenCalled();
  writes.mockRestore();
});
