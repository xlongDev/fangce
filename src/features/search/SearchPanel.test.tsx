import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { SearchPanel } from "./SearchPanel";
import { useBookHandoff } from "@/stores/book-handoff";

const searchCalls: (string[] | null)[] = [];
let searchData: unknown[] = [];

vi.mock("@/hooks/useSearch", () => ({
  useSearch: (_needle: string, _bookId: string | null, bookIds: string[] | null) => {
    searchCalls.push(bookIds);
    return { data: searchData, isPending: false, isError: false, error: null, refetch: vi.fn() };
  },
}));

vi.mock("@/hooks/useLibrary", () => ({
  useBooks: () => ({
    data: [
      { id: "a", title: "A", favorite: true, lastReadAt: 1, coverUrl: "data:image/a" },
      { id: "b", title: "B", favorite: false, lastReadAt: 2, coverUrl: null },
      { id: "c", title: "C", favorite: false, lastReadAt: null, coverUrl: null },
    ],
  }),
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

describe("SearchPanel 结果展示", () => {
  it("hit 用书自己的 coverUrl 渲染真封面，而不是占位符", async () => {
    const user = userEvent.setup();
    searchData = [
      {
        bookId: "a",
        bookTitle: "甲书",
        chapterIdx: 0,
        chapterTitle: "第 1 章",
        snippet: "正文里\u0002命中\u0003的词",
        offset: 3,
      },
    ];
    const { container } = render(<SearchPanel onPick={vi.fn()} onPickRag={vi.fn()} />);
    await user.type(screen.getByRole("textbox", { name: "搜索正文" }), "命中");
    expect(container.querySelector('img[src="data:image/a"]')).not.toBeNull();
    expect(container.querySelector("mark.search-hit")?.textContent).toBe("命中");
    searchData = [];
  });

  it("返回时把结果封面注册为飞行的落点", async () => {
    const user = userEvent.setup();
    searchData = [
      {
        bookId: "a",
        bookTitle: "甲书",
        chapterIdx: 0,
        chapterTitle: "第 1 章",
        snippet: "正文里\u0002命中\u0003的词",
        offset: 3,
      },
    ];
    // A flight leaving the reader, coming home to this result list.
    useBookHandoff.setState({
      id: "a",
      coverUrl: "data:image/a",
      from: { x: 10, y: 10, w: 27, h: 36, radius: 3 },
      to: null,
      side: "reader",
      origin: null,
      launched: false,
    });
    const { container } = render(<SearchPanel onPick={vi.fn()} onPickRag={vi.fn()} />);
    await user.type(screen.getByRole("textbox", { name: "搜索正文" }), "命中");
    expect(container.querySelector('[data-search-cover="a"]')).not.toBeNull();
    await waitFor(() => expect(useBookHandoff.getState().to).not.toBeNull());
    useBookHandoff.getState().end();
    searchData = [];
  });
});

describe("SearchPanel 检索范围", () => {
  it("全库入口有范围切换，选收藏后只把收藏的书 id 传给检索", async () => {
    const user = userEvent.setup();
    searchCalls.length = 0;
    render(<SearchPanel onPick={vi.fn()} onPickRag={vi.fn()} />);
    // 首帧传全库；书单加载前 data 为空也是全库。
    expect(searchCalls.at(-1)).toBeNull();

    await user.click(screen.getByRole("button", { name: "收藏" }));
    expect(searchCalls.at(-1)).toEqual(["a"]);

    await user.click(screen.getByRole("button", { name: "最近" }));
    expect(searchCalls.at(-1)).toEqual(["a", "b"]);

    await user.click(screen.getByRole("button", { name: "全部" }));
    expect(searchCalls.at(-1)).toBeNull();
  });

  it("书内面板不显示范围切换", () => {
    render(<SearchPanel bookId="b1" onPick={vi.fn()} onPickRag={vi.fn()} />);
    expect(screen.queryByRole("group", { name: "检索范围" })).toBeNull();
  });

  it("两组切换按钮同尺寸，选中态各有一个滑动指示块", async () => {
    const user = userEvent.setup();
    render(<SearchPanel onPick={vi.fn()} onPickRag={vi.fn()} />);
    const mode = screen.getByRole("button", { name: "全文" });
    const scope = screen.getByRole("button", { name: "全部" });
    expect(mode.className).toBe(scope.className);
    expect(mode.querySelector("[data-segment-pill]")?.className).toContain("glass-accent-liquid");
    expect(scope.querySelector("[data-segment-pill]")?.className).toContain("glass-accent-liquid");
    expect(mode.querySelector(".segment-ink")?.textContent).toBe("全文");
    expect(scope.querySelector(".segment-ink")?.textContent).toBe("全部");

    await user.click(screen.getByRole("button", { name: "最近" }));
    expect(
      screen.getByRole("button", { name: "最近" }).querySelector("[data-segment-pill]"),
    ).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "语义" }));
    expect(
      screen.getByRole("button", { name: "语义" }).querySelector("[data-segment-pill]"),
    ).not.toBeNull();
  });
});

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
