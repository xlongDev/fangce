import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import type { Voice } from "@/features/reader/voice";

const { openDialog, exportBook, exportVoice, cancelBook, revealFolder } = vi.hoisted(() => ({
  openDialog: vi.fn(),
  exportBook: vi.fn(),
  exportVoice: vi.fn(async (_id: string) => null as string | null),
  cancelBook: vi.fn(async () => undefined),
  revealFolder: vi.fn(async () => null),
}));

const VOICES: Voice[] = [
  {
    uri: "edge:zh-CN-YunjianNeural",
    name: "Yunjian",
    lang: "zh-CN",
    engine: "edge",
    categories: "Novel",
    gender: "male",
  },
  {
    uri: "edge:zh-CN-XiaoxiaoNeural",
    name: "Xiaoxiao",
    lang: "zh-CN",
    engine: "edge",
    categories: "Novel",
    gender: "female",
  },
  {
    uri: "com.apple.voice.compact.zh-CN.Tingting",
    name: "Tingting",
    lang: "zh-CN",
    engine: "system",
    categories: "",
    gender: null,
  },
];

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@/features/reader/edge", () => ({ reloadEdgeVoices: vi.fn() }));
// The picker's own grouping is covered elsewhere; here we only care that the
// dialog lets the reader pick a voice and passes it into the queue.
vi.mock("@/features/reader/VoicePicker", () => ({
  VoicePicker: ({ onVoice }: { onVoice: (uri: string) => void }) => (
    <button type="button" onClick={() => onVoice("edge:zh-CN-XiaoxiaoNeural")}>
      晓晓
    </button>
  ),
}));
vi.mock("@/features/reader/tts", () => ({
  useSpeechVoices: () => ({ voices: VOICES, edgeError: null }),
}));
vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  desktopQuery: (_offline: unknown, call: () => Promise<unknown>) => () => call(),
  ipc: {
    ttsExportBook: exportBook,
    ttsExportVoice: exportVoice,
    ttsExportCancel: cancelBook,
    ttsExportReveal: revealFolder,
  },
  onAudiobookExportProgress: vi.fn(async () => undefined),
}));
vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));

import {
  AudiobookBatchDialog,
  AudiobookBatchLauncher,
  AudiobookBatchSheet,
} from "./AudiobookBatchDialog";
import { useAudiobookRun } from "@/stores/audiobookRun";

const books = [
  { id: "b1", title: "看见" },
  { id: "b2", title: "寻路中国" },
];

function renderWithClient(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  vi.stubGlobal("crypto", { randomUUID: () => "req-1" });
  openDialog.mockReset();
  exportBook.mockReset();
  exportVoice.mockReset();
  exportVoice.mockResolvedValue(null);
  cancelBook.mockClear();
  revealFolder.mockReset();
  revealFolder.mockResolvedValue(null);
  exportBook.mockImplementation(() => new Promise(() => {}));
  useAudiobookRun.setState({
    run: null,
    batch: null,
    batchSheetOpen: false,
    recovered: false,
    background: false,
    foregroundOpen: false,
    collapsed: false,
    lastExport: null,
  });
});

it("opens the shelf launcher without touching the selection until start", async () => {
  const user = userEvent.setup();
  renderWithClient(<AudiobookBatchLauncher books={books} />);

  await user.click(screen.getByRole("button", { name: "有声书" }));
  expect(screen.getByText("导出 2 本有声书")).toBeTruthy();
  expect(exportBook).not.toHaveBeenCalled();
});

it("appends new books to a running batch without picking a directory again", async () => {
  const user = userEvent.setup();
  useAudiobookRun.setState({
    run: {
      bookId: "b0",
      title: "正在读",
      voice: "zh-CN-YunjianNeural",
      path: "/tmp/live-queue",
      requestId: "req-live",
      done: 4,
      total: 10,
      chapterTitle: "第一章",
      label: "正在合成",
      status: "running",
      failed: null,
      cancelled: false,
      paused: false,
    },
    batch: {
      items: [
        {
          bookId: "b0",
          title: "正在读",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/live-queue",
          phase: "running",
          requestId: "req-live",
        },
      ],
      next: 1,
      status: "running",
    },
  });
  renderWithClient(<AudiobookBatchDialog open books={books} onClose={() => {}} />);

  await user.click(screen.getByRole("button", { name: "加入当前队列" }));

  expect(openDialog).not.toHaveBeenCalled();
  expect(exportBook).not.toHaveBeenCalled();
  expect(useAudiobookRun.getState().batch?.items.map((item) => item.bookId)).toEqual([
    "b0",
    "b1",
    "b2",
  ]);
  expect(useAudiobookRun.getState().batch?.items[1]).toMatchObject({
    voice: "zh-CN-YunjianNeural",
    path: "/tmp/live-queue",
    phase: "pending",
  });
});

it("freezes the picked books and queues them in shelf order", async () => {
  const user = userEvent.setup();
  openDialog.mockResolvedValue("/tmp/audiobooks");
  renderWithClient(<AudiobookBatchDialog open books={books} onClose={() => {}} />);

  await user.click(screen.getByRole("button", { name: "选择保存位置" }));

  await waitFor(() =>
    expect(exportBook).toHaveBeenCalledWith(
      "b1",
      "zh-CN-YunjianNeural",
      "/tmp/audiobooks",
      "req-1",
    ),
  );
  expect(useAudiobookRun.getState().batch?.items.map((item) => item.bookId)).toEqual(["b1", "b2"]);
  expect(exportBook).toHaveBeenCalledTimes(1);
});

it("默认按每本书上次导出的音色入队，不把整批刷成同一个音色", async () => {
  const user = userEvent.setup();
  exportVoice.mockImplementation(async (id: string) =>
    id === "b2" ? "zh-CN-XiaoxiaoNeural" : null,
  );
  openDialog.mockResolvedValue("/tmp/audiobooks");
  renderWithClient(<AudiobookBatchDialog open books={books} onClose={() => {}} />);

  await waitFor(() => expect(screen.getByText("沿用上次音色")).toBeTruthy());
  await user.click(screen.getByRole("button", { name: "选择保存位置" }));

  // Only the head is exported until it settles; the second book waits in the
  // queue with its own remembered voice.
  await waitFor(() => expect(exportBook).toHaveBeenCalledTimes(1));
  expect(exportBook).toHaveBeenCalledWith(
    "b1",
    "zh-CN-YunjianNeural",
    "/tmp/audiobooks",
    expect.any(String),
  );
  expect(useAudiobookRun.getState().batch?.items[1]).toMatchObject({
    bookId: "b2",
    voice: "zh-CN-XiaoxiaoNeural",
  });
});

it("does not queue anything when the directory picker is dismissed", async () => {
  const user = userEvent.setup();
  openDialog.mockResolvedValue(null);
  renderWithClient(<AudiobookBatchDialog open books={books} onClose={() => {}} />);

  await user.click(screen.getByRole("button", { name: "选择保存位置" }));

  expect(exportBook).not.toHaveBeenCalled();
  expect(useAudiobookRun.getState().batch).toBeNull();
});

it("reopens the detail sheet from the pill without selection mode", () => {
  // The pill navigates to the shelf with batchSheetOpen but no targets and no
  // manage mode — the sheet must be a shelf-root mount, not inside the bar.
  useAudiobookRun.setState({
    batch: {
      items: [
        {
          bookId: "b1",
          title: "看见",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "running",
        },
      ],
      next: 0,
      status: "running",
    },
    batchSheetOpen: true,
  });

  renderWithClient(<AudiobookBatchSheet />);

  expect(screen.getByText("有声书批量导出")).toBeTruthy();
  expect(screen.getByText("看见")).toBeTruthy();
  expect(screen.getByText(/共 1 本/)).toBeTruthy();
});

it("keeps the live progress visible when a book title is long", () => {
  const longTitle = "朱雀的遗言（从根本上反思：“对生命的悬想”，是如何从现代日本走向世界的）";
  useAudiobookRun.setState({
    run: {
      bookId: "b1",
      title: longTitle,
      voice: "zh-CN-YunjianNeural",
      path: "/tmp/audiobooks",
      requestId: "req-live",
      done: 16,
      total: 106,
      chapterTitle: "第三章",
      label: "正在合成",
      status: "running",
      failed: null,
      cancelled: false,
      paused: false,
    },
    batch: {
      items: [
        {
          bookId: "b1",
          title: longTitle,
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "running",
        },
      ],
      next: 1,
      status: "running",
    },
    batchSheetOpen: true,
  });
  renderWithClient(<AudiobookBatchSheet />);

  expect(screen.getByText("16 / 106 章")).toBeTruthy();
  expect(screen.getByText("导出中 · 16/106 章")).toBeTruthy();
  expect(screen.getByTitle(longTitle)).toBeTruthy();
});

it("hands a live queue to the shell pill via 后台运行", async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  useAudiobookRun.setState({
    background: false,
    run: {
      bookId: "b1",
      title: "看见",
      voice: "zh-CN-YunjianNeural",
      path: "/tmp/audiobooks",
      requestId: "req-live",
      done: 3,
      total: 12,
      chapterTitle: "第二章",
      label: "正在合成",
      status: "running",
      failed: null,
      cancelled: false,
      paused: false,
    },
    batch: {
      items: [
        {
          bookId: "b1",
          title: "看见",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "running",
        },
      ],
      next: 1,
      status: "running",
    },
  });
  renderWithClient(<AudiobookBatchDialog open books={[]} onClose={onClose} />);

  await user.click(screen.getByRole("button", { name: "后台运行" }));

  expect(useAudiobookRun.getState().background).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("opens a book's export folder from the detail sheet", async () => {
  const user = userEvent.setup();
  useAudiobookRun.setState({
    batch: {
      items: [
        {
          bookId: "b1",
          title: "看见",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "succeeded",
          chapters: 20,
          bytes: 3 * 1024 * 1024,
        },
        {
          bookId: "b2",
          title: "寻路中国",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "running",
        },
        {
          bookId: "b3",
          title: "江城",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "pending",
        },
      ],
      next: 2,
      status: "running",
    },
    batchSheetOpen: true,
  });
  renderWithClient(<AudiobookBatchSheet />);

  expect(screen.getByLabelText("打开《看见》的导出文件夹").hasAttribute("disabled")).toBe(false);
  expect(screen.getByLabelText("打开《寻路中国》的导出文件夹").hasAttribute("disabled")).toBe(
    false,
  );
  expect(screen.getByLabelText("打开《江城》的导出文件夹").hasAttribute("disabled")).toBe(true);
  expect(screen.getByText(/合计 3.0 MB/)).toBeTruthy();
  expect(screen.getByText(/20 章 · 3.0 MB/)).toBeTruthy();

  await user.click(screen.getByLabelText("打开《看见》的导出文件夹"));
  expect(revealFolder).toHaveBeenCalledWith("/tmp/audiobooks", "看见");
  expect(revealFolder).toHaveBeenCalledTimes(1);
});

it("reorders and removes only pending books in the detail sheet", async () => {
  const user = userEvent.setup();
  useAudiobookRun.setState({
    batch: {
      items: [
        {
          bookId: "b1",
          title: "看见",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "running",
        },
        {
          bookId: "b2",
          title: "寻路中国",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "pending",
        },
        {
          bookId: "b3",
          title: "江城",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "pending",
        },
      ],
      next: 1,
      status: "running",
    },
    batchSheetOpen: true,
  });
  renderWithClient(<AudiobookBatchSheet />);

  // Running book has no controls; its neighbour can move and be removed.
  expect(screen.queryByLabelText("上移《看见》")).toBeNull();
  expect(screen.queryByLabelText("从队列移除《看见》")).toBeNull();
  await user.click(screen.getByLabelText("下移《寻路中国》"));
  expect(useAudiobookRun.getState().batch?.items.map((item) => item.bookId)).toEqual([
    "b1",
    "b3",
    "b2",
  ]);

  await user.click(screen.getByLabelText("从队列移除《江城》"));
  expect(useAudiobookRun.getState().batch?.items.map((item) => item.bookId)).toEqual(["b1", "b2"]);
  expect(useAudiobookRun.getState().batch).toMatchObject({ next: 1 });
});

it("lets an appended batch pick its own voice while keeping the queue directory", async () => {
  const user = userEvent.setup();
  useAudiobookRun.setState({
    run: {
      bookId: "b0",
      title: "正在读",
      voice: "zh-CN-YunjianNeural",
      path: "/tmp/live-queue",
      requestId: "req-live",
      done: 4,
      total: 10,
      chapterTitle: "第一章",
      label: "正在合成",
      status: "running",
      failed: null,
      cancelled: false,
      paused: false,
    },
  });
  renderWithClient(<AudiobookBatchDialog open books={books} onClose={() => {}} />);

  // 默认逐本沿用，统一指定时才打开 picker；音色起点是当前队列那本。
  await user.click(screen.getByRole("button", { name: /统一指定音色/ }));
  const picker = screen.getByRole("button", { name: /朗读音色（统一指定时生效）/ });
  expect(picker.hasAttribute("disabled")).toBe(false);
  await user.click(picker);
  await user.click(screen.getByText("晓晓"));
  expect(screen.getByRole("button", { name: /朗读音色（统一指定时生效）/ })).toHaveTextContent(
    "晓晓",
  );
  await user.click(screen.getByRole("button", { name: "加入当前队列" }));

  expect(openDialog).not.toHaveBeenCalled();
  expect(useAudiobookRun.getState().batch?.items[1]).toMatchObject({
    path: "/tmp/live-queue",
    voice: "zh-CN-XiaoxiaoNeural",
  });
});

it("lets the detail sheet retry only the failed book", async () => {
  const user = userEvent.setup();
  useAudiobookRun.setState({
    batch: {
      items: [
        {
          bookId: "b1",
          title: "看见",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "failed",
          reason: "Edge 语音请求超时",
        },
      ],
      next: 1,
      status: "done",
    },
  });
  renderWithClient(<AudiobookBatchDialog open books={[]} onClose={() => {}} />);

  expect(screen.getByText("Edge 语音请求超时")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "重试失败项" }));

  expect(exportBook).toHaveBeenCalledWith("b1", "zh-CN-YunjianNeural", "/tmp/audiobooks", "req-1");
});

it("offers a per-item retry while the batch is still running", async () => {
  const user = userEvent.setup();
  useAudiobookRun.setState({
    run: {
      bookId: "b2",
      title: "寻路中国",
      voice: "zh-CN-YunjianNeural",
      path: "/tmp/audiobooks",
      requestId: "req-live",
      done: 4,
      total: 10,
      chapterTitle: "第一章",
      label: "正在合成",
      status: "running",
      failed: null,
      cancelled: false,
      paused: false,
    },
    batch: {
      items: [
        {
          bookId: "b1",
          title: "看见",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "failed",
          reason: "Edge 语音请求超时",
          requestId: "req-1",
        },
        {
          bookId: "b2",
          title: "寻路中国",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "running",
          requestId: "req-live",
        },
        {
          bookId: "b3",
          title: "江城",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "pending",
        },
      ],
      next: 2,
      status: "running",
    },
    batchSheetOpen: true,
  });
  renderWithClient(<AudiobookBatchSheet />);

  await user.click(screen.getByRole("button", { name: "重试《看见》" }));

  // Requeued, never started alongside the book already exporting.
  expect(exportBook).not.toHaveBeenCalled();
  expect(useAudiobookRun.getState().batch?.items.map((item) => item.bookId)).toEqual([
    "b2",
    "b3",
    "b1",
  ]);
  expect(useAudiobookRun.getState().batch?.items.at(-1)).toMatchObject({
    phase: "pending",
    reason: undefined,
  });
  expect(screen.getAllByText("等待中")).toHaveLength(2);
});

it("lets the detail sheet resume a paused queue with its pending items intact", async () => {
  const user = userEvent.setup();
  useAudiobookRun.setState({
    batch: {
      items: [
        {
          bookId: "b1",
          title: "看见",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "paused",
        },
        {
          bookId: "b2",
          title: "寻路中国",
          voice: "zh-CN-XiaoxiaoNeural",
          path: "/tmp/audiobooks",
          phase: "pending",
        },
      ],
      next: 1,
      status: "paused",
    },
  });
  renderWithClient(<AudiobookBatchDialog open books={[]} onClose={() => {}} />);

  expect(screen.getByText("已暂停")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "继续队列" }));

  expect(exportBook).toHaveBeenCalledWith("b1", "zh-CN-YunjianNeural", "/tmp/audiobooks", "req-1");
  expect(useAudiobookRun.getState().batch).toMatchObject({ status: "running", next: 1 });
});

it("explains a restored queue before offering the same 继续队列 action", async () => {
  const user = userEvent.setup();
  useAudiobookRun.setState({
    batch: {
      items: [
        {
          bookId: "b1",
          title: "看见",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/audiobooks",
          phase: "paused",
          chapters: 5,
        },
        {
          bookId: "b2",
          title: "寻路中国",
          voice: "zh-CN-XiaoxiaoNeural",
          path: "/tmp/audiobooks",
          phase: "pending",
        },
      ],
      next: 1,
      status: "paused",
    },
    recovered: true,
    batchSheetOpen: true,
  });
  renderWithClient(<AudiobookBatchSheet />);

  expect(screen.getByText(/上次退出前未完成，已恢复为暂停/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "继续队列" }));

  expect(exportBook).toHaveBeenCalledWith("b1", "zh-CN-YunjianNeural", "/tmp/audiobooks", "req-1");
  expect(useAudiobookRun.getState().recovered).toBe(false);
});
