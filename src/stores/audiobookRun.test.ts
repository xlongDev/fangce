import { act, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import type { AudiobookExportProgress } from "@/lib/bindings";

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

beforeEach(() => {
  vi.stubGlobal("crypto", { randomUUID: () => "req-1" });
  startExport.mockReset();
  cancelExport.mockClear();
  toast.mockClear();
  useAudiobookRun.setState({
    run: null,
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
  let finish:
    | ((value: {
        bookId: string;
        path: string;
        chapters: number;
        skipped: number;
        cancelled: boolean;
      }) => void)
    | null = null;
  startExport.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  useAudiobookRun.getState().start(request);
  act(() => hook.progress?.(progress("req-1", 3)));
  await act(async () => {
    finish?.({ bookId: "b1", path: "/tmp/看见", chapters: 1, skipped: 0, cancelled: true });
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
    skipped: 4,
    cancelled: false,
  });
  useAudiobookRun.getState().start(request);
  await waitFor(() => expect(run()?.status).toBe("done"));
  expect(run()?.cancelled).toBe(false);
  expect(toast).toHaveBeenCalledWith("success", "导出完成：23 章");
  // Where it went is remembered for the next time the dialog opens.
  expect(state().lastExport).toMatchObject({ ...request, chapters: 23 });
});

it("keeps the pill hidden until the reader explicitly goes background", async () => {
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
    skipped: 0,
    cancelled: false,
  });
  useAudiobookRun.getState().start(request);
  useAudiobookRun.getState().setBackground(true);
  await waitFor(() => expect(run()?.status).toBe("done"));

  useAudiobookRun.getState().start({ ...request, bookId: "b2" });
  expect(useAudiobookRun.getState().background).toBe(false);
});

it("does not let another book steal the mounted foreground dialog", async () => {
  startExport.mockImplementation(() => new Promise(() => {}));
  useAudiobookRun.getState().start(request);
  useAudiobookRun.getState().setBackground(true);

  useAudiobookRun.getState().openForeground("b2");
  expect(useAudiobookRun.getState()).toMatchObject({ foregroundOpen: false, background: true });
  expect(toast).toHaveBeenCalledWith("error", expect.stringContaining("另一本书"));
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
