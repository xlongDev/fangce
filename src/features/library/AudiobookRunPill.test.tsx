import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { cancel, onProgress, exportBook, reveal } = vi.hoisted(() => ({
  cancel: vi.fn(async () => undefined),
  onProgress: vi.fn(async () => undefined),
  exportBook: vi.fn(() => new Promise(() => {})),
  reveal: vi.fn(async () => null),
}));

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  ipc: {
    ttsExportBook: exportBook,
    ttsExportCancel: cancel,
    ttsExportReveal: reveal,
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
        cancelled: false,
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

function completed() {
  running();
  act(() => {
    const current = useAudiobookRun.getState().run;
    if (!current) throw new Error("a running export is required");
    useAudiobookRun.setState({
      run: {
        ...current,
        status: "done",
        label: "导出完成",
        done: 12,
        total: 12,
        cancelled: false,
      },
      background: true,
      // 用户是在折叠状态下等它跑完的；完成不该把界面强行展开。
      collapsed: true,
      lastExport: {
        bookId: "b1",
        title: "看见",
        voice: "zh-CN-YunjianNeural",
        path: "/tmp/audiobooks",
        chapters: 3,
      },
    });
  });
}

function stopped() {
  running();
  act(() => {
    const current = useAudiobookRun.getState().run;
    if (!current) throw new Error("a running export is required");
    useAudiobookRun.setState({
      run: { ...current, status: "done", label: "已停止", cancelled: true },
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
      lastExport: null,
    });
  });
  navigateTo.mockClear();
  cancel.mockClear();
  exportBook.mockClear();
  reveal.mockClear();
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

  it("成功后胶囊保持折叠并换成完成标记，不强行展开", () => {
    completed();
    render(<AudiobookRunPill />);

    const pill = document.querySelector<HTMLElement>("[data-audiobook-run-pill]");
    expect(pill).not.toBeNull();
    expect(pill?.hasAttribute("data-audiobook-run-done")).toBe(true);
    expect(document.querySelector("[data-audiobook-run-progress]")).toBeNull();
    expect(document.querySelector("[data-audiobook-run-surface]")?.getAttribute("aria-label")).toBe(
      "展开导出进度",
    );
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
  });

  it("完成胶囊展开后能打开文件夹并关闭", async () => {
    completed();
    act(() => useAudiobookRun.setState({ collapsed: false }));
    render(<AudiobookRunPill />);

    expect(screen.getByText(/已完成 3 章/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "打开文件夹" }));
    expect(reveal).toHaveBeenCalledWith("/tmp/audiobooks", "看见");

    await userEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(useAudiobookRun.getState().background).toBe(false);
  });

  it("手动停止仍是旧行为：不留下常驻胶囊", () => {
    stopped();
    render(<AudiobookRunPill />);
    expect(document.querySelector("[data-audiobook-run-pill]")).toBeNull();
  });
});
