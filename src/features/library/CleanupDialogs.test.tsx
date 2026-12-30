import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  ipc: { aiCleanSuggest: vi.fn(), bookGet: vi.fn(), bookUpdate: vi.fn() },
}));
vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));
// 编辑信息对话框本身另有测试（BookMetaDialog.ai.test.tsx）；这里只验证「在线补全」
// 用整理后的书名/作者预填它，保存后移除这一行。
vi.mock("@/features/library/BookMetaDialog", () => ({
  BookMetaDialog: (props: {
    book: { id: string };
    initial?: { title?: string; authors?: string[] };
    onSave: (patch: Record<string, unknown>, cover: string | null, path: string | null) => void;
  }) => (
    <div
      data-testid="meta-dialog"
      data-title={props.initial?.title ?? ""}
      data-authors={(props.initial?.authors ?? []).join(",")}
    >
      <button
        type="button"
        onClick={() =>
          props.onSave(
            {
              title: props.initial?.title ?? props.book.id,
              authors: props.initial?.authors ?? [],
            },
            null,
            null,
          )
        }
      >
        保存目录
      </button>
    </div>
  ),
}));

const cleanup = vi.hoisted(() => ({
  apply: vi.fn(),
  clean: vi.fn(),
  fixes: vi.fn(),
}));

vi.mock("@/hooks/useCleanup", () => ({
  useApplyCleanup: () => ({ isPending: false, isError: false, mutateAsync: cleanup.apply }),
  useCleanPlaceholderAuthors: () => ({
    isPending: false,
    isError: false,
    data: undefined,
    mutate: cleanup.clean,
  }),
  usePlaceholderAuthors: () => ({
    isPending: false,
    isError: false,
    data: cleanup.fixes(),
  }),
}));

import { AiCleanupDialog } from "@/features/library/AiCleanupDialog";
import { PlaceholderAuthorsDialog } from "@/features/library/PlaceholderAuthorsDialog";
import { ipc } from "@/lib/ipc";
import { useCleanupRun } from "@/stores/cleanupRun";

const aiCleanSuggest = vi.mocked(ipc.aiCleanSuggest);
const bookGet = vi.mocked(ipc.bookGet);
const bookUpdate = vi.mocked(ipc.bookUpdate);

const ROWS = [
  {
    bookId: "b1",
    title: "为父则刚-杨雨坤 (杨雨坤) (z-library)",
    cleanTitle: "为父则刚",
    subtitle: "",
    authors: ["杨雨坤"],
  },
  {
    bookId: "b2",
    title: "冲问奇点的助跑 (z-lib)",
    cleanTitle: "冲问奇点的助跑",
    subtitle: "",
    authors: ["某作者"],
  },
];

function seed(extra: Partial<ReturnType<typeof useCleanupRun.getState>> = {}) {
  useCleanupRun.setState({
    sheetOpen: true,
    running: false,
    cancelled: false,
    done: 1,
    total: 1,
    failed: 0,
    error: null,
    ids: ["b1", "b2"],
    rows: ROWS,
    runId: useCleanupRun.getState().runId + 1,
    ...extra,
  });
}

describe("AI 整理书籍信息", () => {
  beforeEach(() => {
    cleanup.apply.mockReset();
    cleanup.apply.mockResolvedValue(2);
    useCleanupRun.getState().dismiss();
    seed();
  });

  it("默认只补作者，表头「书名」一键全选后才替换标题", async () => {
    const user = userEvent.setup();
    render(<AiCleanupDialog />);

    // 两条的作者默认勾上，标题默认不勾。
    expect(screen.getAllByRole("checkbox")).toHaveLength(6);
    await user.click(screen.getByRole("button", { name: "写入 2 本" }));
    await waitFor(() => expect(cleanup.apply).toHaveBeenCalledTimes(1));
    expect(cleanup.apply).toHaveBeenLastCalledWith([
      { bookId: "b1", title: null, authors: ["杨雨坤"] },
      { bookId: "b2", title: null, authors: ["某作者"] },
    ]);

    seed();
    await user.click(screen.getByRole("checkbox", { name: "书名" }));
    await user.click(screen.getByRole("button", { name: "写入 2 本" }));
    await waitFor(() => expect(cleanup.apply).toHaveBeenCalledTimes(2));
    expect(cleanup.apply).toHaveBeenLastCalledWith([
      { bookId: "b1", title: "为父则刚", authors: ["杨雨坤"] },
      { bookId: "b2", title: "冲问奇点的助跑", authors: ["某作者"] },
    ]);
  });

  it("表头「作者」一键全不选后没有可写入的行", async () => {
    const user = userEvent.setup();
    render(<AiCleanupDialog />);
    await user.click(screen.getByRole("checkbox", { name: "作者" }));
    expect(screen.getByRole("button", { name: "写入 0 本" })).toBeDisabled();
  });

  it("点击后先停在二次确认屏：显示 Token 预估，可选后台运行", async () => {
    aiCleanSuggest.mockReset();
    // 挂起：验证状态而不真的让循环跑完。
    aiCleanSuggest.mockReturnValue(new Promise(() => {}));
    useCleanupRun.getState().dismiss();
    useCleanupRun.getState().prepare(["b1", "b2", "b3"]);
    const user = userEvent.setup();
    render(<AiCleanupDialog />);

    expect(aiCleanSuggest).not.toHaveBeenCalled();
    expect(screen.getByText(/最多约 360 tokens/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "开始整理" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "后台运行" }));
    expect(useCleanupRun.getState().running).toBe(true);
    expect(useCleanupRun.getState().sheetOpen).toBe(false);
    expect(useCleanupRun.getState().background).toBe(true);
    useCleanupRun.getState().dismiss();
  });

  it("「在线补全」用整理后的书名与作者预填编辑信息，保存后移除该行", async () => {
    bookGet.mockReset();
    bookGet.mockResolvedValue({ id: "b1", title: ROWS[0]!.title } as never);
    bookUpdate.mockReset();
    bookUpdate.mockResolvedValue(true);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={client}>
        <AiCleanupDialog />
      </QueryClientProvider>,
    );

    await user.click(screen.getAllByRole("button", { name: "在线补全" })[0]!);
    await waitFor(() => expect(screen.getByTestId("meta-dialog")).toBeTruthy());
    const dialog = screen.getByTestId("meta-dialog");
    expect(dialog.getAttribute("data-title")).toBe("为父则刚");
    expect(dialog.getAttribute("data-authors")).toBe("杨雨坤");

    // Radix 的模态会把外部兄弟节点标成 aria-hidden 且 pointer-events:none，
    // 所以按测试 id 取按钮、直接触发点击。
    fireEvent.click(dialog.querySelector("button")!);
    await waitFor(() => expect(useCleanupRun.getState().rows).toHaveLength(1));
    expect(useCleanupRun.getState().rows[0]!.bookId).toBe("b2");
  });

  it("整理进行中显示霞光进度条与停止按钮", () => {
    useCleanupRun.setState({ running: true, total: 2, done: 1, rows: [] });
    render(<AiCleanupDialog />);
    expect(screen.getByText(/第 2\/2 批/)).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "整理信息进度" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "停止" })).toBeTruthy();
  });
});

describe("清理占位作者", () => {
  beforeEach(() => {
    cleanup.clean.mockReset();
    cleanup.fixes.mockReset();
    cleanup.fixes.mockReturnValue([
      { bookId: "b1", title: "为父则刚", before: ["杨雨坤", "等"], after: ["杨雨坤"] },
      { bookId: "b2", title: "无名书", before: ["Unknown"], after: [] },
    ]);
  });

  it("确认前列出改前改后，确认后一次清理", async () => {
    const user = userEvent.setup();
    render(<PlaceholderAuthorsDialog open onClose={() => {}} />);
    expect(screen.getByText("杨雨坤 / 等")).toBeTruthy();
    expect(screen.getByText("（无作者）")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "清理 2 本" }));
    expect(cleanup.clean).toHaveBeenCalledTimes(1);
  });
});
