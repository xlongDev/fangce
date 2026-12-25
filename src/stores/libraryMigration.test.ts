import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CopyIntoLibraryOutcome, LibraryMigrationProgress } from "@/lib/bindings";

const hook = vi.hoisted(() => ({
  progress: null as ((value: LibraryMigrationProgress) => void) | null,
}));

vi.mock("@/lib/ipc", () => ({
  ipc: {
    bookCopyIntoLibrary: vi.fn(async () => outcome()),
    bookCopyOutOfLibrary: vi.fn(async () => outcome()),
  },
  onLibraryMigrationProgress: vi.fn(async (handler: (value: LibraryMigrationProgress) => void) => {
    hook.progress = handler;
    return undefined;
  }),
}));

vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));

import { ipc } from "@/lib/ipc";
import { showToast } from "@/stores/toasts";
import { describeMigrationOutcome, useLibraryMigration } from "./libraryMigration";

const into = vi.mocked(ipc.bookCopyIntoLibrary);
const out = vi.mocked(ipc.bookCopyOutOfLibrary);
const toast = vi.mocked(showToast);

function outcome(overrides: Partial<CopyIntoLibraryOutcome> = {}): CopyIntoLibraryOutcome {
  return { copied: 2, skipped: 0, missing: [], failed: [], ...overrides };
}

function emit(done: number, total: number, title: string, requestId?: string) {
  hook.progress?.({
    requestId: requestId ?? useLibraryMigration.getState().run!.requestId,
    done,
    total,
    title,
  });
}

function deferred<T>() {
  let settle: ((value: T) => void) | null = null;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, settle: (value: T) => settle!(value) };
}

beforeEach(() => {
  vi.clearAllMocks();
  into.mockResolvedValue(outcome());
  out.mockResolvedValue(outcome());
  useLibraryMigration.setState({
    run: null,
    foregroundOpen: false,
    background: false,
    collapsed: false,
    detailsOpen: false,
  });
});

describe("复制进书库 / 转为原地读的后台任务", () => {
  it("进度事件推进胶囊，命令结算写终态并弹 toast", async () => {
    const gate = deferred<CopyIntoLibraryOutcome>();
    into.mockReturnValueOnce(gate.promise);
    const started = useLibraryMigration.getState().start("into", ["a", "b", "c"]);
    expect(useLibraryMigration.getState().run).toMatchObject({
      kind: "into",
      status: "running",
      done: 0,
      total: 3,
    });
    expect(into).toHaveBeenCalledWith(
      ["a", "b", "c"],
      useLibraryMigration.getState().run!.requestId,
    );

    emit(1, 3, "三体");
    expect(useLibraryMigration.getState().run).toMatchObject({ done: 1, total: 3, title: "三体" });
    emit(2, 3, "沙丘");

    gate.settle(outcome({ copied: 3 }));
    await started;
    expect(useLibraryMigration.getState().run?.status).toBe("done");
    expect(toast).toHaveBeenCalledWith("success", "已复制 3 本进书库。原文件未删除。");
  });

  it("转为原地读带上目标目录与 requestId", async () => {
    await useLibraryMigration.getState().start("out", ["a", "b"], "/outside");
    expect(out).toHaveBeenCalledWith(
      ["a", "b"],
      "/outside",
      useLibraryMigration.getState().run!.requestId,
    );
    expect(useLibraryMigration.getState().run?.status).toBe("done");
  });

  it("丢弃不属于本次提交的迟到进度事件", async () => {
    const started = useLibraryMigration.getState().start("into", ["a", "b"]);
    emit(1, 2, "旧任务", "stale-request");
    expect(useLibraryMigration.getState().run?.done).toBe(0);
    await started;
  });

  it("命令失败时留在胶囊上报错误并弹 toast", async () => {
    into.mockRejectedValueOnce("磁盘空间不足");
    await useLibraryMigration.getState().start("into", ["a"]);
    expect(useLibraryMigration.getState().run?.status).toBe("error");
    expect(toast).toHaveBeenCalledWith("error", "磁盘空间不足");
  });

  it("默认前台显示进度，点后台运行才交给胶囊，返回前台再叫回对话框", async () => {
    const gate = deferred<CopyIntoLibraryOutcome>();
    into.mockReturnValueOnce(gate.promise);
    const started = useLibraryMigration.getState().start("into", ["a", "b"]);
    expect(useLibraryMigration.getState()).toMatchObject({
      foregroundOpen: true,
      background: false,
    });

    useLibraryMigration.getState().setBackground(true);
    useLibraryMigration.getState().closeForeground();
    expect(useLibraryMigration.getState()).toMatchObject({
      foregroundOpen: false,
      background: true,
    });

    useLibraryMigration.getState().openForeground();
    expect(useLibraryMigration.getState()).toMatchObject({
      foregroundOpen: true,
      background: false,
    });

    useLibraryMigration.getState().closeForeground();
    gate.settle(outcome({ copied: 2 }));
    await started;
    expect(useLibraryMigration.getState().background).toBe(true);
  });

  it("终态文案区分副本缺失与失败", () => {
    expect(
      describeMigrationOutcome(
        "into",
        outcome({ copied: 1, missing: ["三体"], failed: ["沙丘：被占用"] }),
      ),
    ).toEqual({
      tone: "error",
      text: "已复制 1 本进书库，1 本原文件已缺失（请先重新定位或重新导入，不勾原地读），1 本失败：沙丘：被占用。",
    });
  });
});
