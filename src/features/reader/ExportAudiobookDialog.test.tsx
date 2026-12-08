import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ExportAudiobookDialog } from "./ExportAudiobookDialog";
import type { AudiobookExportProgress } from "@/lib/bindings";
import { useAudiobookRun } from "@/stores/audiobookRun";
import type { Voice } from "./voice";

const {
  openDialog,
  ttsExportBook,
  ttsExportVoice,
  ttsExportCancel,
  ttsExportReveal,
  onProgress,
  progressHook,
} = vi.hoisted(() => ({
  openDialog: vi.fn(),
  ttsExportBook: vi.fn(),
  ttsExportVoice: vi.fn(),
  ttsExportCancel: vi.fn(),
  ttsExportReveal: vi.fn(),
  onProgress: vi.fn(),
  progressHook: { current: null as ((event: AudiobookExportProgress) => void) | null },
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@/lib/ipc", async (importOriginal) => {
  const original = (await importOriginal()) as Record<string, unknown>;
  return {
    ...original,
    isDesktopRuntime: true,
    desktopQuery: (_offline: unknown, call: () => Promise<unknown>) => () => call(),
    ipc: {
      ...(original.ipc as object),
      ttsExportBook,
      ttsExportVoice,
      ttsExportCancel,
      ttsExportReveal,
    },
    onAudiobookExportProgress: onProgress.mockImplementation(async (handler) => {
      // The store subscribes when it is imported, before any test runs.
      progressHook.current = handler;
      return undefined;
    }),
  };
});
vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));

const VOICES: Voice[] = [
  {
    uri: "edge:zh-CN-YunjianNeural",
    name: "Yunjian",
    lang: "zh-CN",
    engine: "edge",
    categories: "Sports / Novel",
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

function renderWithClient(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function setup(voiceId: string | null = "zh-CN-YunjianNeural") {
  const onCancel = vi.fn();
  renderWithClient(
    <ExportAudiobookDialog
      bookId="b1"
      title="看见"
      voiceId={voiceId}
      voiceLabel={voiceId === null ? null : "云健"}
      voices={VOICES}
      bookLanguage="zh-CN"
      onCancel={onCancel}
    />,
  );
  return { onCancel };
}

function emit(progress: AudiobookExportProgress) {
  act(() => progressHook.current?.(progress));
}

/** 复刻阅读页：对话框是否挂载完全由 store 的 foregroundOpen 决定。 */
function StoreHost() {
  const open = useAudiobookRun((state) => state.foregroundOpen);
  return open ? (
    <ExportAudiobookDialog
      bookId="b1"
      title="看见"
      voiceId="zh-CN-YunjianNeural"
      voiceLabel="云健"
      voices={VOICES}
      bookLanguage="zh-CN"
      onCancel={() => useAudiobookRun.getState().closeForeground()}
    />
  ) : null;
}

beforeEach(() => {
  vi.stubGlobal("crypto", { randomUUID: () => "req-1" });
  openDialog.mockReset();
  ttsExportBook.mockReset();
  ttsExportVoice.mockReset();
  ttsExportCancel.mockReset();
  ttsExportReveal.mockReset();
  onProgress.mockReset();
  onProgress.mockResolvedValue(undefined);
  ttsExportBook.mockImplementation(() => new Promise(() => {}));
  ttsExportVoice.mockResolvedValue(null);
  ttsExportCancel.mockResolvedValue(undefined);
  ttsExportReveal.mockResolvedValue(null);
  openDialog.mockResolvedValue("/tmp");
  useAudiobookRun.setState({
    run: null,
    lastExport: null,
    batch: null,
    recovered: false,
    batchSheetOpen: false,
    collapsed: false,
    background: false,
    foregroundOpen: false,
  });
});

describe("ExportAudiobookDialog", () => {
  it("starts the run with the chosen directory and the current Edge voice", async () => {
    const user = userEvent.setup();
    setup();

    await user.click(screen.getByRole("button", { name: "选择保存位置" }));

    await waitFor(() => {
      expect(ttsExportBook).toHaveBeenCalledWith("b1", "zh-CN-YunjianNeural", "/tmp", "req-1");
    });
    expect(openDialog).toHaveBeenCalledWith(
      expect.objectContaining({ directory: true, multiple: false }),
    );
    // The dialog stays put: progress now reads from the store, and the shell
    // pill takes over as soon as the reader closes it.
    expect(screen.getByText("准备导出")).toBeTruthy();
  });

  it("only shows progress for its own request", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalled());

    const base: AudiobookExportProgress = {
      bookId: "b1",
      requestId: "req-1",
      done: 3,
      total: 12,
      chapter: 2,
      chapterTitle: "第二章",
      label: "正在合成",
      cancelled: false,
    };
    emit({ ...base, requestId: "another-export", done: 11 });
    expect(screen.queryByText("11 / 12")).toBeNull();

    emit(base);
    expect(screen.getByText("3 / 12")).toBeTruthy();
    // The chapter rides on the state line now. It used to be a paragraph of
    // its own under the bar, and a book whose chapters are titled "07" left a
    // bare number floating there with nothing saying what it was.
    expect(screen.getByText(/正在合成 · 第二章/)).toBeTruthy();
    const bar = screen.getByRole("progressbar") as HTMLProgressElement;
    expect(bar.value).toBe(25);
    // The native element keeps the semantics; the spectrum is painted by a
    // decorative layer above it, which is why this one is visually hidden.
    expect(bar.classList.contains("sr-only")).toBe(true);
  });

  it("继承系统音色时退回默认在线音色，而不是堵死导出", async () => {
    const user = userEvent.setup();
    setup(null);

    expect(screen.getByRole("button", { name: "选择保存位置" }).hasAttribute("disabled")).toBe(
      false,
    );
    expect(screen.getByRole("button", { name: /朗读音色/ })).toHaveTextContent("云健");
    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() =>
      expect(ttsExportBook).toHaveBeenCalledWith("b1", "zh-CN-YunjianNeural", "/tmp", "req-1"),
    );
  });

  it("复用播放器的音色列表：可选在线音色，不列系统音色", async () => {
    const user = userEvent.setup();
    setup();

    await user.click(screen.getByRole("button", { name: /朗读音色/ }));
    expect(screen.getByRole("button", { name: /晓晓/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Tingting/ })).toBeNull();

    await user.click(screen.getByRole("button", { name: /晓晓/ }));
    expect(screen.getByRole("button", { name: /朗读音色/ })).toHaveTextContent("晓晓");
    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() =>
      expect(ttsExportBook).toHaveBeenCalledWith("b1", "zh-CN-XiaoxiaoNeural", "/tmp", "req-1"),
    );
  });

  it("沿用这本书上次导出的音色，而不是播放器当前音色", async () => {
    const user = userEvent.setup();
    ttsExportVoice.mockResolvedValue("zh-CN-XiaoxiaoNeural");
    setup(); // 播放器当前音色仍是云健

    await waitFor(() => expect(ttsExportVoice).toHaveBeenCalledWith("b1"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /朗读音色/ })).toHaveTextContent("晓晓"),
    );
    expect(screen.getByText("沿用上次导出音色")).toBeTruthy();
    expect(ttsExportVoice).toHaveBeenCalledWith("b1");

    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() =>
      expect(ttsExportBook).toHaveBeenCalledWith("b1", "zh-CN-XiaoxiaoNeural", "/tmp", "req-1"),
    );
  });

  it("cancels with the request id it sent", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "停止导出" }));

    expect(ttsExportCancel).toHaveBeenCalledWith("req-1");
    expect(useAudiobookRun.getState().run?.status).toBe("stopping");
  });

  it("keeps the foreground dialog mounted after the directory is chosen", async () => {
    const user = userEvent.setup();
    act(() => useAudiobookRun.setState({ foregroundOpen: true }));

    renderWithClient(<StoreHost />);
    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalled());

    expect(screen.getByText("准备导出")).toBeTruthy();
    expect(useAudiobookRun.getState()).toMatchObject({ foregroundOpen: true, background: false });
  });

  it("hands the progress to the corner pill however the dialog is closed", async () => {
    const user = userEvent.setup();
    // The real wiring, not a spy: `onCancel` is `closeForeground`, which is
    // what a click outside the dialog and Escape also reach. The button used
    // to be the only path that set `background`, so a reader who dismissed
    // the dialog kept synthesising with nothing on screen saying so.
    act(() => useAudiobookRun.setState({ foregroundOpen: true }));
    renderWithClient(<StoreHost />);

    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalled());
    expect(useAudiobookRun.getState().background).toBe(false);

    await user.click(screen.getByRole("button", { name: "后台运行" }));
    expect(useAudiobookRun.getState()).toMatchObject({
      foregroundOpen: false,
      background: true,
    });
    expect(useAudiobookRun.getState().run?.status).toBe("running");
  });

  it("完成后留在完成态，能打开文件夹并记住本次导出", async () => {
    const user = userEvent.setup();
    const { onCancel } = setup();
    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalled());

    act(() => {
      const current = useAudiobookRun.getState().run;
      if (!current) throw new Error("run expected");
      useAudiobookRun.setState({
        run: { ...current, status: "done", label: "导出完成", done: 100, total: 100 },
        // The store writes this in `.then`; reproduce it as the resolved
        // summary would, so the dialog reads the same shape as production.
        lastExport: {
          ...current,
          chapters: 8,
          bytes: 2 * 1024 * 1024,
          skippedSentences: [],
          voiceSwitches: 0,
        },
      });
    });

    expect(screen.getByText("导出完成 · 8 章 · 2.0 MB")).toBeTruthy();
    expect(screen.getByText("/tmp")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "选择保存位置" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "打开文件夹" }));
    expect(ttsExportReveal).toHaveBeenCalledWith("/tmp", "看见");

    await user.click(screen.getByRole("button", { name: "完成" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("列出当前音色无法朗读的句子，而不是静默丢掉", () => {
    const book = {
      bookId: "b1",
      title: "看见",
      voice: "zh-CN-YunjianNeural",
      path: "/tmp",
    };
    act(() => {
      useAudiobookRun.setState({
        run: {
          ...book,
          requestId: "req-1",
          done: 3,
          total: 3,
          chapterTitle: "",
          label: "导出完成",
          status: "done",
          failed: null,
          cancelled: false,
          paused: false,
        },
        lastExport: {
          ...book,
          chapters: 1,
          bytes: 1024,
          skippedSentences: [
            { chapter: 17, sentence: 194, text: "С.О." },
            { chapter: 35, sentence: 75, text: "[«С предъявленными…" },
          ],
          voiceSwitches: 0,
        },
      });
    });
    setup();

    expect(screen.getByText("2 句当前音色无法朗读，已在音频中留白：")).toBeTruthy();
    expect(screen.getByText("第 17 章第 194 句：С.О.")).toBeTruthy();
    expect(screen.getByText("第 35 章第 75 句：[«С предъявленными…")).toBeTruthy();
  });

  it("显示按正文语言自动切换音色的句数", () => {
    const book = {
      bookId: "b1",
      title: "看见",
      voice: "zh-CN-YunjianNeural",
      path: "/tmp",
    };
    act(() => {
      useAudiobookRun.setState({
        run: {
          ...book,
          requestId: "req-1",
          done: 3,
          total: 3,
          chapterTitle: "",
          label: "导出完成",
          status: "done",
          failed: null,
          cancelled: false,
          paused: false,
        },
        lastExport: {
          ...book,
          chapters: 1,
          bytes: 1024,
          skippedSentences: [],
          voiceSwitches: 3,
        },
      });
    });
    setup();

    expect(screen.getByText("3 句按正文语言自动切换了音色")).toBeTruthy();
  });

  it("再打开对话框时显示上次导出，而不是退回空白起点", () => {
    act(() => {
      useAudiobookRun.setState({
        lastExport: {
          bookId: "b1",
          title: "看见",
          voice: "zh-CN-YunjianNeural",
          path: "/tmp/books",
          chapters: 8,
          bytes: 2 * 1024 * 1024,
          skippedSentences: [],
          voiceSwitches: 0,
        },
      });
    });
    setup();

    expect(screen.getByText("上次导出 · 8 章 · 2.0 MB")).toBeTruthy();
    expect(screen.getByText("/tmp/books")).toBeTruthy();
    expect(screen.getByRole("button", { name: "选择保存位置" })).toBeTruthy();
  });

  it("失败时给出重试导出，沿用原目录与音色续跑", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalled());

    act(() => {
      const current = useAudiobookRun.getState().run;
      if (!current) throw new Error("run expected");
      useAudiobookRun.setState({
        run: {
          ...current,
          status: "failed",
          failed: "第 6 章第 1 句合成失败：Edge 语音请求超时",
        },
      });
    });

    expect(screen.getByText(/Edge 语音请求超时/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "重试导出" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalledTimes(2));
    expect(ttsExportBook).toHaveBeenLastCalledWith("b1", "zh-CN-YunjianNeural", "/tmp", "req-1");
  });

  it("把另一本书加入正在导出的单本队列，不再弹目录或起第二个命令", async () => {
    const user = userEvent.setup();
    const { onCancel } = setup();
    act(() => {
      useAudiobookRun.setState({
        run: {
          bookId: "b2",
          title: "寻路中国",
          voice: "zh-CN-XiaoxiaoNeural",
          path: "/tmp/queue",
          requestId: "req-live",
          done: 12,
          total: 40,
          chapterTitle: "第二章",
          label: "正在合成",
          status: "running",
          failed: null,
          cancelled: false,
          paused: false,
        },
      });
    });

    await user.click(screen.getByRole("button", { name: "加入当前队列" }));

    expect(openDialog).not.toHaveBeenCalled();
    expect(ttsExportBook).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(useAudiobookRun.getState().batch).toMatchObject({
      next: 1,
      status: "running",
      items: [
        { bookId: "b2", phase: "running", requestId: "req-live" },
        { bookId: "b1", phase: "pending", voice: "zh-CN-XiaoxiaoNeural", path: "/tmp/queue" },
      ],
    });
  });

  it("停止后重新打开给出继续导出，默认沿用停掉时的音色", async () => {
    const user = userEvent.setup();
    setup("zh-CN-XiaoxiaoNeural");
    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalled());

    act(() => {
      const current = useAudiobookRun.getState().run;
      if (!current) throw new Error("run expected");
      useAudiobookRun.setState({
        run: {
          ...current,
          status: "done",
          label: "已停止",
          cancelled: true,
          paused: false,
        },
      });
    });

    expect(screen.getByText("已停止导出")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "继续导出" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalledTimes(2));
    // The dialog's default voice would be Yunjian; the stopped run's wins.
    expect(ttsExportBook).toHaveBeenLastCalledWith("b1", "zh-CN-XiaoxiaoNeural", "/tmp", "req-1");
  });

  it("恢复的单本导出给出提示，并沿用原目录继续", async () => {
    const user = userEvent.setup();
    setup();
    act(() => {
      useAudiobookRun.setState({
        recovered: true,
        run: {
          bookId: "b1",
          title: "看见",
          voice: "zh-CN-XiaoxiaoNeural",
          path: "/tmp/restored",
          requestId: "restored",
          done: 0,
          total: 0,
          chapterTitle: "",
          label: "等待继续",
          status: "done",
          failed: null,
          cancelled: true,
          paused: true,
        },
      });
    });

    expect(screen.getByText(/上次退出前未完成，已恢复为暂停/)).toBeTruthy();
    expect(screen.getByText("/tmp/restored")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "继续导出" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalledTimes(1));
    expect(ttsExportBook).toHaveBeenLastCalledWith(
      "b1",
      "zh-CN-XiaoxiaoNeural",
      "/tmp/restored",
      "req-1",
    );
  });

  it("暂停后同样能继续，导出中则提供暂停按钮", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalled());

    await user.click(screen.getByRole("button", { name: "暂停导出" }));
    expect(ttsExportCancel).toHaveBeenCalledWith("req-1");
    expect(useAudiobookRun.getState().run).toMatchObject({ status: "stopping", label: "正在暂停" });

    act(() => {
      const current = useAudiobookRun.getState().run;
      if (!current) throw new Error("run expected");
      useAudiobookRun.setState({
        run: { ...current, status: "done", label: "已暂停", cancelled: true, paused: true },
      });
    });
    expect(screen.getByText("已暂停导出")).toBeTruthy();
    expect(screen.getByRole("button", { name: "继续导出" })).toBeTruthy();
  });
});
