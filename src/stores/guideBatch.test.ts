import { beforeEach, expect, it, vi } from "vitest";

import type { AiDelta } from "@/lib/bindings";
import type { BookSummary } from "@/types/ipc";

/** The stream handler the backend "emits" through, captured on subscribe.
 *  Lives in `vi.hoisted` because the mock factory runs before this module's
 *  own `let` bindings initialize — a plain module `let` is still in its dead
 *  zone when the store subscribes, and the assignment dies silently. */
const hook = vi.hoisted(() => ({
  stream: null as ((delta: AiDelta) => void) | null,
}));

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  ipc: {
    aiGuideStatus: vi.fn(async () => [] as string[]),
    aiDigest: vi.fn(),
    aiCancel: vi.fn(async () => undefined),
  },
  onAiStream: vi.fn(async (handler: (delta: AiDelta) => void) => {
    hook.stream = handler;
    return undefined;
  }),
}));

vi.mock("@/stores/toasts", () => ({
  showToast: vi.fn(),
}));

import { ipc } from "@/lib/ipc";
import { showToast } from "@/stores/toasts";
import { describeBatch, useGuideBatch } from "./guideBatch";

const digest = vi.mocked(ipc.aiDigest);
const cancel = vi.mocked(ipc.aiCancel);
const toast = vi.mocked(showToast);

const book = (id: string, title: string): BookSummary => ({ id, title }) as unknown as BookSummary;

/** The done event a completed guide stream ends with. */
function done(requestId: string, error: string | null = null): AiDelta {
  return { requestId, text: null, done: true, finishReason: null, error } as AiDelta;
}

/** The state after a run, read straight off the store. */
const run = () => useGuideBatch.getState().run;

beforeEach(() => {
  digest.mockReset();
  cancel.mockClear();
  toast.mockClear();
  useGuideBatch.setState({ run: null });
});

it("generates each book in order and finishes with a toast", async () => {
  digest.mockImplementation(async (requestId) => {
    hook.stream?.(done(requestId));
    return null;
  });

  await useGuideBatch.getState().start([book("b1", "一"), book("b2", "二")]);

  expect(digest.mock.calls.map((call) => call[1])).toEqual(["b1", "b2"]);
  expect(run()).toEqual({
    total: 2,
    index: 2,
    title: "",
    generated: 2,
    failed: [],
    status: "done",
    stopped: false,
  });
  expect(toast).toHaveBeenCalledWith("success", "已生成 2 份导读，已缓存在本机。");
});

it("drops a book whose stream failed and keeps going", async () => {
  digest.mockImplementation(async (requestId, bookId) => {
    if (bookId === "b1") throw new Error("接口不通");
    hook.stream?.(done(requestId));
    return null;
  });

  await useGuideBatch.getState().start([book("b1", "一"), book("b2", "二")]);

  expect(run()).toMatchObject({ generated: 1, failed: ["一"], status: "done" });
  expect(toast).toHaveBeenCalledWith("error", "已生成 1 份导读；1 本失败（一），可稍后重试。");
});

it("stops at the book in flight: finished books count, the rest never start", async () => {
  /** Resolves the held stream for the call at `index`. */
  const holders: Array<() => void> = [];
  digest.mockImplementation(async (requestId) => {
    await new Promise<void>((resolve) => {
      holders.push(() => {
        hook.stream?.(done(requestId));
        resolve();
      });
    });
    return null;
  });

  const finished = useGuideBatch
    .getState()
    .start([book("b1", "一"), book("b2", "二"), book("b3", "三")]);

  await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(1));
  holders[0]?.();
  await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(2));
  expect(run()).toMatchObject({ index: 2, title: "二", status: "running" });

  useGuideBatch.getState().stop();
  expect(run()?.status).toBe("stopping");
  // 在飞那本由 stop 本地结算，不等后端补发 done。
  await finished;

  expect(digest.mock.calls.map((call) => call[1])).toEqual(["b1", "b2"]);
  expect(run()).toMatchObject({ generated: 1, failed: [], status: "done" });
  expect(toast).toHaveBeenCalledWith("success", "已停止：新增 1 份导读，已缓存在本机。");
});

it("stop settles immediately even when the backend never emits done", async () => {
  digest.mockImplementation(async () => {
    // 模拟排队 / 取消标志丢失：后端这颗 Promise 永不 settle。
    await new Promise<void>(() => {});
    return null;
  });

  const finished = useGuideBatch.getState().start([book("b1", "一"), book("b2", "二")]);
  await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(1));

  useGuideBatch.getState().stop();
  // 请求 id 属于在飞那本，且后续书不再发起。
  expect(cancel).toHaveBeenCalledWith(digest.mock.calls[0]![0]);
  expect(run()?.status).toBe("stopping");
  await finished; // 不等后端 done：等不到也不会卡住

  expect(digest).toHaveBeenCalledTimes(1);
  // 读者主动停止不是这本书失败：下次还能生成。
  expect(run()).toMatchObject({ generated: 0, failed: [], status: "done" });
  expect(toast).toHaveBeenCalledWith("success", "已停止：新增 0 份导读，已缓存在本机。");
});

it("appends to a live run without replacing its progress or results", async () => {
  /** One gate per book, released in submission order. */
  const holders: Array<() => void> = [];
  digest.mockImplementation(async (requestId) => {
    await new Promise<void>((resolve) => {
      holders.push(() => {
        hook.stream?.(done(requestId));
        resolve();
      });
    });
    return null;
  });

  const first = useGuideBatch.getState().start([book("b1", "一")]);
  await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(1));

  await useGuideBatch.getState().start([book("b2", "二"), book("b3", "三")]);
  // One stream at a time: the new books wait in the queue, and nothing about
  // the book already in flight changes.
  expect(digest).toHaveBeenCalledTimes(1);
  expect(run()).toMatchObject({ total: 3, index: 1, generated: 0, status: "running" });
  expect(toast).toHaveBeenCalledWith("success", "已追加 2 本到当前生成任务。");

  holders[0]?.();
  await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(2));
  holders[1]?.();
  await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(3));
  holders[2]?.();
  await first;

  expect(digest.mock.calls.map((call) => call[1])).toEqual(["b1", "b2", "b3"]);
  expect(run()).toEqual({
    total: 3,
    index: 3,
    title: "",
    generated: 3,
    failed: [],
    status: "done",
    stopped: false,
  });
  expect(toast).toHaveBeenCalledWith("success", "已生成 3 份导读，已缓存在本机。");
});

it("skips books already queued in the live run", async () => {
  const holders: Array<() => void> = [];
  digest.mockImplementation(async (requestId) => {
    await new Promise<void>((resolve) => {
      holders.push(() => {
        hook.stream?.(done(requestId));
        resolve();
      });
    });
    return null;
  });

  const first = useGuideBatch.getState().start([book("b1", "一")]);
  await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(1));

  await useGuideBatch.getState().start([book("b1", "一"), book("b2", "二"), book("b2", "二")]);
  expect(toast).toHaveBeenCalledWith("success", "已追加 1 本到当前生成任务，跳过 2 本重复。");
  expect(run()?.total).toBe(2);

  await useGuideBatch.getState().start([book("b1", "一")]);
  expect(toast).toHaveBeenCalledWith("error", "所选书籍已在当前生成任务里，没有新增任务。");
  expect(run()?.total).toBe(2);
  expect(digest).toHaveBeenCalledTimes(1);

  holders[0]?.();
  await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(2));
  holders[1]?.();
  await first;
  expect(digest.mock.calls.map((call) => call[1])).toEqual(["b1", "b2"]);
});

it("extends a settled run, keeping its failures and allowing a retry", async () => {
  digest.mockImplementation(async (requestId, bookId) => {
    if (bookId === "b1") throw new Error("接口不通");
    hook.stream?.(done(requestId));
    return null;
  });

  await useGuideBatch.getState().start([book("b1", "一"), book("b2", "二")]);
  expect(run()).toMatchObject({ total: 2, generated: 1, failed: ["一"], status: "done" });

  digest.mockImplementation(async (requestId) => {
    hook.stream?.(done(requestId));
    return null;
  });
  await useGuideBatch.getState().start([book("b1", "一"), book("b3", "三")]);
  // The old total, counter and failure list survive; the new books extend them.
  expect(run()).toEqual({
    total: 4,
    index: 4,
    title: "",
    generated: 3,
    failed: ["一"],
    status: "done",
    stopped: false,
  });
  // The toast counts the new segment, not the guides written before it.
  expect(toast).toHaveBeenCalledWith("success", "已生成 2 份导读，已缓存在本机。");
});

it("refuses to append while the run is stopping", async () => {
  digest.mockImplementation(async () => {
    await new Promise<void>(() => {});
    return null;
  });

  const first = useGuideBatch.getState().start([book("b1", "一")]);
  await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(1));

  useGuideBatch.getState().stop();
  await useGuideBatch.getState().start([book("b2", "二")]);
  expect(toast).toHaveBeenCalledWith("error", "正在停止生成，等它结束再追加。");
  expect(digest).toHaveBeenCalledTimes(1);
  await first;
});

it("folding is presentation only: the run goes on, a new run unfolds", async () => {
  /** Releases the held book: emit its done event, then let the command return. */
  const release: { current: (() => void) | null } = { current: null };
  digest.mockImplementation(async (requestId) => {
    await new Promise<void>((resolve) => {
      release.current = () => {
        hook.stream?.(done(requestId));
        resolve();
      };
    });
    return null;
  });

  const first = useGuideBatch.getState().start([book("b1", "一")]);
  await vi.waitFor(() => expect(run()?.status).toBe("running"));

  useGuideBatch.getState().setCollapsed(true);
  expect(useGuideBatch.getState().collapsed).toBe(true);

  // The book finishes under the fold; the badge rides until the run ends.
  release.current?.();
  await first;
  expect(run()?.status).toBe("done");

  // A new run opens the pill again.
  digest.mockImplementation(async (requestId) => {
    hook.stream?.(done(requestId));
    return null;
  });
  await useGuideBatch.getState().start([book("b2", "二")]);
  expect(useGuideBatch.getState().collapsed).toBe(false);
});

it("keeps the result for the shell card until dismissed", async () => {
  digest.mockImplementation(async (requestId) => {
    hook.stream?.(done(requestId));
    return null;
  });

  await useGuideBatch.getState().start([book("b1", "一")]);
  expect(run()?.status).toBe("done");
  useGuideBatch.getState().dismiss();
  expect(run()).toBeNull();
});

it("describes the three endings differently", () => {
  expect(describeBatch(3, [], false)).toBe("已生成 3 份导读，已缓存在本机。");
  expect(describeBatch(2, [], true)).toBe("已停止：新增 2 份导读，已缓存在本机。");
  expect(describeBatch(1, ["一", "二", "三", "四"], false)).toBe(
    "已生成 1 份导读；4 本失败（一、二、三 等 4 本），可稍后重试。",
  );
});
