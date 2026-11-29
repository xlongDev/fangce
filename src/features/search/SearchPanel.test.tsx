import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { SearchPanel } from "./SearchPanel";

vi.mock("@/hooks/useSearch", () => ({
  useSearch: () => ({ data: [], isPending: false, isError: false, error: null, refetch: vi.fn() }),
}));

vi.mock("@/hooks/useRag", () => ({
  useSemanticSearch: () => ({
    data: [],
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

describe("SearchPanel 语义模式", () => {
  it("书内入口显示防剧透章号，全库入口明示不防剧透", async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <SearchPanel bookId="b1" maxChapter={4} onPick={vi.fn()} onPickRag={vi.fn()} />,
    );
    await user.click(screen.getByRole("button", { name: "语义" }));
    expect(screen.getByText("仅到第 5 章")).toBeTruthy();
    unmount();

    render(<SearchPanel onPick={vi.fn()} onPickRag={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "语义" }));
    expect(screen.getByText("全部章节（不防剧透）")).toBeTruthy();
  });

  it("未提交查询时不显示结果", async () => {
    const user = userEvent.setup();
    render(<SearchPanel onPick={vi.fn()} onPickRag={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "语义" }));
    await user.type(screen.getByRole("textbox", { name: "搜索正文" }), "主角是谁");
    // Typing alone must not query — one embedding round-trip per Enter.
    expect(screen.getByText("按回车开始语义检索。")).toBeTruthy();
  });
});
