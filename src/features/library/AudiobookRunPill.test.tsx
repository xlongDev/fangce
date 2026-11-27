import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { cancel, onProgress, exportBook } = vi.hoisted(() => ({
  cancel: vi.fn(async () => undefined),
  onProgress: vi.fn(async () => undefined),
  exportBook: vi.fn(() => new Promise(() => {})),
}));

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  ipc: {
    ttsExportBook: exportBook,
    ttsExportCancel: cancel,
  },
  onAudiobookExportProgress: onProgress,
}));
vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));
const navigateTo = vi.fn();
vi.mock("@/features/command/registerCoreCommands", () => ({
  navigateTo: (to: string) => navigateTo(to),
}));

import { AudiobookRunPill } from "@/features/library/AudiobookRunPill";
import { useAudiobookRun } from "@/stores/audiobookRun";

function running() {
  act(() => {
    // 走 start 才建立 activeId：停止按钮按真实请求 id 发取消。
    useAudiobookRun.getState().start({
      bookId: "b1",
      title: "看见",
      voice: "zh-CN-YunjianNeural",
      path: "/tmp/audiobooks",
    });
    const requestId = useAudiobookRun.getState().run?.requestId;
    useAudiobookRun.setState({
      run: {
        bookId: "b1",
        title: "看见",
        voice: "zh-CN-YunjianNeural",
        path: "/tmp/audiobooks",
        requestId: requestId ?? "req-1",
        done: 3,
        total: 12,
        chapterTitle: "第二章",
        label: "正在合成",
        status: "running",
        failed: null,
      },
    });
  });
}

function failed() {
  running();
  act(() => {
    const current = useAudiobookRun.getState().run;
    if (!current) throw new Error("a running export is required");
    useAudiobookRun.setState({
      run: {
        ...current,
        status: "failed",
        failed: "第 6 章第 1 句合成失败：Edge 语音请求超时",
      },
      background: true,
    });
  });
}

beforeEach(() => {
  act(() => {
    useAudiobookRun.setState({
      run: null,
      background: false,
      foregroundOpen: false,
      collapsed: false,
    });
  });
  navigateTo.mockClear();
  cancel.mockClear();
  exportBook.mockClear();
});

describe("有声书导出的常驻胶囊", () => {
  it("没点「后台运行」时不显示，点了才挂到右下角", () => {
    running();
    render(<AudiobookRunPill />);
    expect(document.querySelector("[data-audiobook-run-pill]")).toBeNull();

    act(() => useAudiobookRun.setState({ background: true }));
    expect(document.querySelector("[data-audiobook-run-pill]")).not.toBeNull();
  });

  it("进度条是圆角轨道，宽度跟着进度走", () => {
    running();
    act(() => useAudiobookRun.setState({ background: true }));
    render(<AudiobookRunPill />);

    const track = document.querySelector<HTMLElement>("[data-audiobook-run-progress]");
    expect(track).not.toBeNull();
    const fill = track?.querySelector<HTMLElement>(".bg-accent");
    expect(fill).not.toBeNull();
    expect(fill?.style.width).toBe("25%");
  });

  it("「返回界面」回阅读页并开原对话框，胶囊让位", async () => {
    running();
    act(() => useAudiobookRun.setState({ background: true }));
    render(<AudiobookRunPill />);

    await userEvent.click(screen.getByRole("button", { name: "返回界面" }));
    expect(navigateTo).toHaveBeenCalledWith("/reader?book=b1");
    // 只验 store 标志：退场动画期间 AnimatePresence 仍挂着 DOM。
    expect(useAudiobookRun.getState()).toMatchObject({ foregroundOpen: true, background: false });
  });

  it("生成中能停止", async () => {
    running();
    act(() => useAudiobookRun.setState({ background: true }));
    render(<AudiobookRunPill />);

    await userEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(cancel).toHaveBeenCalledWith(useAudiobookRun.getState().run?.requestId);
    expect(useAudiobookRun.getState().run?.status).toBe("stopping");
  });

  it("失败后胶囊留着错误和重试，不静默消失", async () => {
    failed();
    render(<AudiobookRunPill />);

    expect(document.querySelector("[data-audiobook-run-pill]")).not.toBeNull();
    expect(screen.getByText(/Edge 语音请求超时/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(exportBook).toHaveBeenCalledWith(
      "b1",
      "zh-CN-YunjianNeural",
      "/tmp/audiobooks",
      expect.any(String),
    );
    expect(useAudiobookRun.getState().run?.status).toBe("running");
    expect(useAudiobookRun.getState().background).toBe(true);
  });

  it("关闭失败胶囊只收起通知，错误仍留在 store 里", async () => {
    failed();
    render(<AudiobookRunPill />);

    await userEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(useAudiobookRun.getState().background).toBe(false);
    expect(useAudiobookRun.getState().run?.failed).toContain("Edge 语音请求超时");
  });
});
