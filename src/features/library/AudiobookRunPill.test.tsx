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
        paused: false,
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
        bytes: 3 * 1024 * 1024,
        skippedSentences: [],
        voiceSwitches: 0,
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

function batchFinished() {
  running();
  act(() => {
    const current = useAudiobookRun.getState().run;
    if (!current) throw new Error("a running export is required");
    const request = {
      title: "看见",
      voice: "zh-CN-YunjianNeural",
      path: "/tmp/audiobooks",
    };
    useAudiobookRun.setState({
      run: { ...current, status: "failed", label: "导出失败", failed: "Edge 语音请求超时" },
      background: true,
      batch: {
        items: [
          { ...request, bookId: "b1", phase: "succeeded", chapters: 12, bytes: 4 * 1024 * 1024 },
          { ...request, bookId: "b2", phase: "failed", reason: "Edge 语音请求超时" },
        ],
        next: 2,
        status: "done",
      },
    });
  });
}

function restoredBatch() {
  running();
  act(() => {
    const current = useAudiobookRun.getState().run;
    if (!current) throw new Error("a running export is required");
    const request = {
      bookId: "b1",
      title: "看见",
      voice: "zh-CN-YunjianNeural",
      path: "/tmp/audiobooks",
    };
    useAudiobookRun.setState({
      run: {
        ...current,
        status: "done",
        label: "等待继续",
        cancelled: true,
        paused: true,
      },
      batch: {
        items: [
          { ...request, phase: "paused", chapters: 5 },
          { ...request, bookId: "b2", phase: "pending" },
        ],
        next: 1,
        status: "paused",
      },
      recovered: true,
      background: true,
    });
  });
}

beforeEach(() => {
  act(() => {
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
    // The fill is a window over a track-anchored spectrum now, so its width is
    // the whole track and the progress is the clip — a `width: 25%` fill would
    // squeeze all six hues into 25% of the bar, which is what made this look
    // like a candy stripe.
    const fill = track?.querySelector<HTMLElement>(".spectrum-fill");
    expect(fill).not.toBeNull();
    expect(fill?.style.getPropertyValue("--spectrum-progress")).toBe("25%");
    // An export's product leaves the app, so the bar wears the accent — the
    // same language as backup's. Not because the engine isn't a model: the
    // reader picks Edge or their own `/audio/speech` endpoint, and a colour
    // that followed a dropdown would be a colour nobody could learn.
    expect(fill?.classList.contains("spectrum-fill--accent")).toBe(true);
    // …and the semantics are still a real <progress>.
    const bar = track?.querySelector("progress");
    expect(bar?.value).toBe(25);
  });

  it("批量导出时进度条算上正在导出的那本的章节进度", () => {
    running();
    act(() => {
      const current = useAudiobookRun.getState().run;
      if (!current) throw new Error("a running export is required");
      const request = { title: current.title, voice: current.voice, path: current.path };
      useAudiobookRun.setState({
        background: true,
        batch: {
          items: [
            { ...request, bookId: current.bookId, phase: "running", requestId: current.requestId },
            { ...request, bookId: "b2", phase: "pending" },
          ],
          next: 1,
          status: "running",
        },
      });
    });
    render(<AudiobookRunPill />);

    // 夹具是 3/12 章；两本书里一本还在跑，整体 = (0 本完成 + 3/12 本) / 2 = 12.5%。
    // 修复前只数完成本数，这里会是 0%，即后台条一直不动的那只 bug。
    const fill = document.querySelector<HTMLElement>(
      "[data-audiobook-run-progress] .spectrum-fill",
    );
    expect(fill?.style.getPropertyValue("--spectrum-progress")).toBe("12.5%");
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

    expect(screen.getByText(/已完成 3 章 · 3.0 MB/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "打开文件夹" }));
    expect(reveal).toHaveBeenCalledWith("/tmp/audiobooks", "看见");

    await userEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(useAudiobookRun.getState().background).toBe(false);
  });

  it("手动停止后胶囊留着「继续」，不再是一个看不见终态", async () => {
    stopped();
    render(<AudiobookRunPill />);
    expect(document.querySelector("[data-audiobook-run-pill]")).not.toBeNull();
    expect(screen.getByText("已停止")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(exportBook).toHaveBeenCalledWith(
      "b1",
      "zh-CN-YunjianNeural",
      "/tmp/audiobooks",
      expect.any(String),
    );
  });

  it("暂停状态显示已暂停并同样给出继续入口", () => {
    stopped();
    act(() => {
      const current = useAudiobookRun.getState().run;
      if (!current) throw new Error("a stopped run is required");
      useAudiobookRun.setState({
        run: { ...current, label: "已暂停", paused: true },
      });
    });
    render(<AudiobookRunPill />);
    expect(screen.getByText("已暂停")).toBeTruthy();
    expect(screen.getByRole("button", { name: "继续" })).toBeTruthy();
  });

  it("批量暂停保留胶囊和继续队列入口", () => {
    batchFinished();
    act(() => {
      const batch = useAudiobookRun.getState().batch;
      if (!batch) throw new Error("a batch is required");
      useAudiobookRun.setState({
        batch: {
          ...batch,
          status: "paused",
          items: batch.items.map((item, i) =>
            i === 1 ? Object.assign({}, item, { phase: "paused" as const }) : item,
          ),
        },
      });
    });
    render(<AudiobookRunPill />);
    expect(screen.getByRole("button", { name: "继续" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看详情" })).toBeTruthy();
  });

  it("恢复的队列在胶囊上标明暂停并保留继续入口", () => {
    restoredBatch();
    render(<AudiobookRunPill />);

    expect(screen.getByText("已恢复")).toBeTruthy();
    expect(screen.getByText("上次退出前未完成，已恢复为暂停")).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看详情" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "继续" })).toBeTruthy();
  });

  it("批量结束保留胶囊，显示逐本结果并能就地查看详情", async () => {
    batchFinished();
    render(<AudiobookRunPill />);

    expect(screen.getByText("批量结束")).toBeTruthy();
    expect(screen.getByText("2 / 2 本")).toBeTruthy();
    expect(screen.getByText(/成功 1 本 · 失败 1 本/)).toBeTruthy();
    expect(screen.getByText(/合计 4.0 MB/)).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "查看详情" }));
    // 详情层已挂 shell 全局：就地开，不把读者从当前页踢回书架。
    expect(navigateTo).not.toHaveBeenCalled();
    expect(useAudiobookRun.getState().batchSheetOpen).toBe(true);
  });

  it("批量失败后胶囊直接给重试入口", async () => {
    batchFinished();
    render(<AudiobookRunPill />);

    await userEvent.click(screen.getByRole("button", { name: "重试失败项" }));

    expect(exportBook).toHaveBeenCalledWith(
      "b2",
      "zh-CN-YunjianNeural",
      "/tmp/audiobooks",
      expect.any(String),
    );
    expect(useAudiobookRun.getState().batch).toMatchObject({ status: "running" });
  });
});
