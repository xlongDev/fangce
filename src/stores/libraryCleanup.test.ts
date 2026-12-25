import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CleanupCopiesOutcome,
  CleanupCopiesPreview,
  LibraryCleanupProgress,
} from "@/lib/bindings";

const hook = vi.hoisted(() => ({
  progress: null as ((value: LibraryCleanupProgress) => void) | null,
}));

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  ipc: {
    bookCleanupCopiesPreview: vi.fn(async () => preview()),
    bookCleanupCopies: vi.fn(async () => ({
      deleted: 10,
      bytes: 1024 * 1024,
      skipped: 0,
      failed: [],
    })),
  },
  onLibraryCleanupProgress: vi.fn(async (handler: (value: LibraryCleanupProgress) => void) => {
    hook.progress = handler;
    return undefined;
  }),
}));
vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));

import { ipc } from "@/lib/ipc";
import { showToast } from "@/stores/toasts";
import { useLibraryCleanup } from "./libraryCleanup";

const preview = vi.mocked(ipc.bookCleanupCopiesPreview);
const cleanup = vi.mocked(ipc.bookCleanupCopies);
const toast = vi.mocked(showToast);

function previewData(overrides: Partial<CleanupCopiesPreview> = {}): CleanupCopiesPreview {
  return { cleanable: 10, bytes: 1024 * 1024, skipped: 0, reasons: [], ...overrides };
}

function outcomeData(overrides: Partial<CleanupCopiesOutcome> = {}): CleanupCopiesOutcome {
  return { deleted: 10, bytes: 1024 * 1024, skipped: 0, failed: [], ...overrides };
}

function emit(done: number, total: number, title: string, freedBytes: number, requestId?: string) {
  hook.progress?.({
    requestId: requestId ?? useLibraryCleanup.getState().run!.requestId,
    done,
    total,
    title,
    freedBytes,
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
  preview.mockResolvedValue(previewData());
  cleanup.mockResolvedValue(outcomeData());
  useLibraryCleanup.setState({
    preview: null,
    inspecting: false,
    confirmOpen: false,
    foregroundOpen: false,
    background: false,
    collapsed: false,
    run: null,
  });
});

describe("书库副本清理", () => {
  it("打开确认页时预检可清理数量与跳过原因", async () => {
    preview.mockResolvedValueOnce(
      previewData({ cleanable: 3, skipped: 1, reasons: ["三体：外置文件缺失或大小不符"] }),
    );
    useLibraryCleanup.getState().openConfirm();
    expect(useLibraryCleanup.getState().confirmOpen).toBe(true);
    await vi.waitFor(() => {
      expect(useLibraryCleanup.getState().preview).toMatchObject({
        cleanable: 3,
        skipped: 1,
        reasons: ["三体：外置文件缺失或大小不符"],
      });
    });
  });

  it("默认前台跑，进度事件推进并结算，点后台运行交给胶囊", async () => {
    const gate = deferred<CleanupCopiesOutcome>();
    cleanup.mockReturnValueOnce(gate.promise);
    const started = useLibraryCleanup.getState().start();
    expect(useLibraryCleanup.getState()).toMatchObject({
      foregroundOpen: true,
      background: false,
    });
    expect(cleanup).toHaveBeenCalledWith(useLibraryCleanup.getState().run!.requestId);

    emit(2, 10, "三体", 2048);
    expect(useLibraryCleanup.getState().run).toMatchObject({
      done: 2,
      total: 10,
      title: "三体",
      bytes: 2048,
    });

    useLibraryCleanup.getState().setBackground(true);
    useLibraryCleanup.getState().closeForeground();
    expect(useLibraryCleanup.getState()).toMatchObject({
      foregroundOpen: false,
      background: true,
    });

    useLibraryCleanup.getState().openForeground();
    expect(useLibraryCleanup.getState()).toMatchObject({
      foregroundOpen: true,
      background: false,
    });

    gate.settle(outcomeData({ deleted: 10 }));
    await started;
    expect(useLibraryCleanup.getState().run?.status).toBe("done");
    expect(toast).toHaveBeenCalledWith("success", "已清理 10 本书库副本。");
  });

  it("有跳过时 toast 报告跳过数量", async () => {
    cleanup.mockResolvedValueOnce(outcomeData({ deleted: 8, skipped: 2 }));
    await useLibraryCleanup.getState().start();
    expect(toast).toHaveBeenCalledWith("success", "已清理 8 本书库副本，跳过 2 本。");
  });
});
