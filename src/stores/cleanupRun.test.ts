import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({
  ipc: { aiCleanSuggest: vi.fn() },
}));
vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));

import { ipc } from "@/lib/ipc";
import { useCleanupRun } from "./cleanupRun";

const suggest = vi.mocked(ipc.aiCleanSuggest);

function answer(bookIds: string[], remaining = 0) {
  return {
    suggestions: bookIds.map((bookId) => ({
      bookId,
      title: `旧-${bookId}`,
      cleanTitle: `新-${bookId}`,
      subtitle: "",
      authors: ["某作者"],
    })),
    considered: bookIds.length,
    remaining,
    failedBatches: 0,
  };
}

describe("AI 整理信息后台任务", () => {
  beforeEach(() => {
    suggest.mockReset();
    useCleanupRun.getState().dismiss();
  });

  it("按 60 本分块请求，收齐建议后关窗交给胶囊，返回界面可重开", async () => {
    const ids = Array.from({ length: 61 }, (_, i) => `b${i}`);
    suggest
      .mockResolvedValueOnce(answer(ids.slice(0, 60), 1))
      .mockResolvedValueOnce(answer(["b60"]));

    useCleanupRun.getState().start(ids);
    expect(useCleanupRun.getState().sheetOpen).toBe(true);
    expect(useCleanupRun.getState().background).toBe(false);
    await vi.waitFor(() => expect(useCleanupRun.getState().running).toBe(false));

    expect(suggest.mock.calls.map(([arg]) => arg.length)).toEqual([60, 1]);
    const state = useCleanupRun.getState();
    expect(state.rows).toHaveLength(61);
    expect(state.done).toBe(2);
    expect(state.total).toBe(2);

    useCleanupRun.getState().closeSheet();
    expect(useCleanupRun.getState().sheetOpen).toBe(false);
    expect(useCleanupRun.getState().background).toBe(true);

    useCleanupRun.getState().openSheet();
    expect(useCleanupRun.getState().sheetOpen).toBe(true);
    expect(useCleanupRun.getState().background).toBe(false);
  });

  it("一块失败不丢其他块的建议", async () => {
    const ids = Array.from({ length: 61 }, (_, i) => `b${i}`);
    suggest
      .mockResolvedValueOnce(answer(ids.slice(0, 60), 1))
      .mockRejectedValueOnce(new Error("网络断了"));

    useCleanupRun.getState().start(ids);
    await vi.waitFor(() => expect(useCleanupRun.getState().running).toBe(false));
    const state = useCleanupRun.getState();
    expect(state.rows).toHaveLength(60);
    expect(state.failed).toBe(1);
    expect(state.error).toBe("网络断了");
  });

  it("停止只在块与块之间生效，飞行中的结果照样收下", async () => {
    const ids = Array.from({ length: 61 }, (_, i) => `b${i}`);
    let release!: (value: ReturnType<typeof answer>) => void;
    suggest.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));

    useCleanupRun.getState().start(ids);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledTimes(1));
    useCleanupRun.getState().cancel();
    release(answer(ids.slice(0, 60), 1));
    await vi.waitFor(() => expect(useCleanupRun.getState().running).toBe(false));

    expect(suggest).toHaveBeenCalledTimes(1);
    expect(useCleanupRun.getState().rows).toHaveLength(60);
    expect(useCleanupRun.getState().cancelled).toBe(true);
  });

  it("prepare 只摆确认屏不发请求；后台运行关窗并交给胶囊", async () => {
    suggest.mockResolvedValueOnce(answer(["b1", "b2"]));
    useCleanupRun.getState().prepare(["b1", "b2"]);
    expect(suggest).not.toHaveBeenCalled();
    expect(useCleanupRun.getState().sheetOpen).toBe(true);
    expect(useCleanupRun.getState().started).toBe(false);

    useCleanupRun.getState().start(["b1", "b2"], { background: true });
    expect(useCleanupRun.getState().sheetOpen).toBe(false);
    expect(useCleanupRun.getState().background).toBe(true);
    await vi.waitFor(() => expect(useCleanupRun.getState().running).toBe(false));
    expect(useCleanupRun.getState().background).toBe(true);
    expect(useCleanupRun.getState().rows).toHaveLength(2);
  });

  it("drop 只移除指定的一行", () => {
    const rows = answer(["b1", "b2"]).suggestions;
    useCleanupRun.setState({ rows });
    useCleanupRun.getState().drop("b1");
    expect(useCleanupRun.getState().rows.map((row) => row.bookId)).toEqual(["b2"]);
  });

  it("dismiss 清空一切，旧循环的在飞结果不再写回", async () => {
    let release!: (value: ReturnType<typeof answer>) => void;
    suggest.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));

    useCleanupRun.getState().start(["b1"]);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledTimes(1));
    useCleanupRun.getState().dismiss();
    release(answer(["b1"]));
    await Promise.resolve();
    await Promise.resolve();

    const state = useCleanupRun.getState();
    expect(state.rows).toHaveLength(0);
    expect(state.running).toBe(false);
    expect(state.sheetOpen).toBe(false);
    expect(state.background).toBe(false);
  });
});
