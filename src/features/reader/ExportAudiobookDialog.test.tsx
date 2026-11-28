import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ExportAudiobookDialog } from "./ExportAudiobookDialog";
import type { AudiobookExportProgress } from "@/lib/bindings";
import { useAudiobookRun } from "@/stores/audiobookRun";
import type { Voice } from "./voice";

const { openDialog, ttsExportBook, ttsExportCancel, ttsExportReveal, onProgress, progressHook } =
  vi.hoisted(() => ({
    openDialog: vi.fn(),
    ttsExportBook: vi.fn(),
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
    ipc: { ...(original.ipc as object), ttsExportBook, ttsExportCancel, ttsExportReveal },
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

function setup(voiceId: string | null = "zh-CN-YunjianNeural") {
  const onCancel = vi.fn();
  render(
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
  ttsExportCancel.mockReset();
  ttsExportReveal.mockReset();
  onProgress.mockReset();
  onProgress.mockResolvedValue(undefined);
  ttsExportBook.mockImplementation(() => new Promise(() => {}));
  ttsExportCancel.mockResolvedValue(undefined);
  ttsExportReveal.mockResolvedValue(null);
  openDialog.mockResolvedValue("/tmp");
  useAudiobookRun.setState({
    run: null,
    lastExport: null,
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
    expect(screen.getByText("第二章")).toBeTruthy();
    const bar = screen.getByRole("progressbar") as HTMLProgressElement;
    expect(bar.value).toBe(25);
    // 原生标签留住语义，圆角由全局 .progress-round 接管。
    expect(bar.classList.contains("progress-round")).toBe(true);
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

    render(<StoreHost />);
    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalled());

    expect(screen.getByText("准备导出")).toBeTruthy();
    expect(useAudiobookRun.getState()).toMatchObject({ foregroundOpen: true, background: false });
  });

  it("only 后台运行 hands the progress to the corner pill", async () => {
    const user = userEvent.setup();
    const { onCancel } = setup();
    await user.click(screen.getByRole("button", { name: "选择保存位置" }));
    await waitFor(() => expect(ttsExportBook).toHaveBeenCalled());
    expect(useAudiobookRun.getState().background).toBe(false);

    await user.click(screen.getByRole("button", { name: "后台运行" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(useAudiobookRun.getState().background).toBe(true);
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
        lastExport: { ...current, chapters: 8 },
      });
    });

    expect(screen.getByText("导出完成 · 8 章")).toBeTruthy();
    expect(screen.getByText("/tmp")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "选择保存位置" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "打开文件夹" }));
    expect(ttsExportReveal).toHaveBeenCalledWith("/tmp", "看见");

    await user.click(screen.getByRole("button", { name: "完成" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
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
        },
      });
    });
    setup();

    expect(screen.getByText("上次导出 · 8 章")).toBeTruthy();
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
});
