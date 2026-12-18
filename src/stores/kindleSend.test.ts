import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KindleBatchSummary_Serialize, KindleSendProgress } from "@/lib/bindings";

const hook = vi.hoisted(() => ({
  progress: null as ((value: KindleSendProgress) => void) | null,
}));

vi.mock("@/lib/ipc", () => ({
  ipc: {
    bookSendToKindleBatch: vi.fn(async () => summary()),
  },
  onKindleSendProgress: vi.fn(async (handler: (value: KindleSendProgress) => void) => {
    hook.progress = handler;
    return undefined;
  }),
}));

vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));

import { ipc } from "@/lib/ipc";
import { showToast } from "@/stores/toasts";
import { useKindleSend } from "./kindleSend";

function summary(): KindleBatchSummary_Serialize {
  return {
    total: 2,
    unique: 2,
    sent: 2,
    invalid: 0,
    failed: 0,
    duplicate: 0,
    messages: 1,
    configError: null,
    outcomes: [],
  };
}

const send = vi.mocked(ipc.bookSendToKindleBatch);
const toast = vi.mocked(showToast);

function emit(done: number, total: number, messages: number, requestId?: string) {
  hook.progress?.({
    requestId: requestId ?? useKindleSend.getState().run!.requestId,
    done,
    total,
    messages,
  });
}

function deferred() {
  let settle: ((value: KindleBatchSummary_Serialize) => void) | null = null;
  const promise = new Promise<KindleBatchSummary_Serialize>((resolve) => {
    settle = resolve;
  });
  return { promise, settle: (value: KindleBatchSummary_Serialize) => settle!(value) };
}

beforeEach(() => {
  vi.clearAllMocks();
  send.mockResolvedValue(summary());
  useKindleSend.setState({ run: null, collapsed: false });
});

describe("批量发送 Kindle 的后台任务", () => {
  it("开始后进度事件推进胶囊，命令结算写入摘要", async () => {
    const started = useKindleSend.getState().start(["a", "b"]);
    expect(useKindleSend.getState().run?.status).toBe("sending");

    emit(1, 2, 1);
    expect(useKindleSend.getState().run).toMatchObject({ done: 1, total: 2, messages: 1 });

    await started;
    expect(useKindleSend.getState().run).toMatchObject({ status: "done", done: 2, messages: 1 });
    expect(useKindleSend.getState().run?.summary?.sent).toBe(2);
  });

  it("新一轮开始后，上一批迟到的结算不许改写新任务", async () => {
    const first = deferred();
    const second = deferred();
    send.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);

    const firstRun = useKindleSend.getState().start(["a"]);
    const firstToken = useKindleSend.getState().run!.token;
    const secondRun = useKindleSend.getState().start(["b", "c", "d"]);

    expect(useKindleSend.getState().run).toMatchObject({
      token: firstToken + 1,
      done: 0,
      total: 3,
    });
    // 旧命令的摘要先回来，不能把新一轮提前结算成 done。
    first.settle(summary());
    await firstRun;
    expect(useKindleSend.getState().run?.status).toBe("sending");
    second.settle(summary());
    await secondRun;
    expect(useKindleSend.getState().run?.status).toBe("done");
  });

  it("旧批次迟到的进度事件不改写新一轮，包括分母 total", async () => {
    const first = deferred();
    const second = deferred();
    send.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);

    const firstRun = useKindleSend.getState().start(["a"]);
    const firstId = useKindleSend.getState().run!.requestId;
    const secondRun = useKindleSend.getState().start(["b", "c", "d"]);
    const secondId = useKindleSend.getState().run!.requestId;

    expect(send).toHaveBeenCalledWith(["b", "c", "d"], secondId);
    emit(1, 1, 1, firstId);
    expect(useKindleSend.getState().run).toMatchObject({ done: 0, total: 3, messages: 0 });

    emit(2, 3, 1, secondId);
    expect(useKindleSend.getState().run).toMatchObject({ done: 2, total: 3, messages: 1 });

    first.settle(summary());
    await firstRun;
    expect(useKindleSend.getState().run?.status).toBe("sending");
    second.settle(summary());
    await secondRun;
    expect(useKindleSend.getState().run?.status).toBe("done");
  });

  it("命令失败报 toast 并把失败留在胶囊上，直到读者关闭", async () => {
    send.mockRejectedValueOnce(new Error("SMTP 拒绝"));
    await useKindleSend.getState().start(["a"]);

    expect(useKindleSend.getState().run).toMatchObject({ status: "error", error: "SMTP 拒绝" });
    expect(toast).toHaveBeenCalledWith("error", "SMTP 拒绝");

    useKindleSend.getState().dismiss();
    expect(useKindleSend.getState().run).toBeNull();
  });
});
