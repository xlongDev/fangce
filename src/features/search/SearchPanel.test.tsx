import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { SearchPanel } from "./SearchPanel";
import { useBookHandoff } from "@/stores/book-handoff";

const searchCalls: (string[] | null)[] = [];
const ragCalls: (string[] | null)[] = [];
let searchData: unknown[] = [];
let booksData: Record<string, unknown>[] = [];

const defaultBooks = () => {
  booksData = [
    {
      id: "a",
      title: "A",
      favorite: true,
      lastReadAt: 1,
      coverUrl: "data:image/a",
      tags: ["科幻"],
    },
    { id: "b", title: "B", favorite: false, lastReadAt: 2, coverUrl: null, tags: ["科幻", "历史"] },
    { id: "c", title: "C", favorite: false, lastReadAt: null, coverUrl: null, tags: ["历史"] },
  ];
};
defaultBooks();

vi.mock("@/hooks/useSearch", () => ({
  useSearch: (_needle: string, _bookId: string | null, bookIds: string[] | null) => {
    searchCalls.push(bookIds);
    return { data: searchData, isPending: false, isError: false, error: null, refetch: vi.fn() };
  },
}));

vi.mock("@/hooks/useLibrary", () => ({
  useBooks: () => ({ data: booksData }),
}));

vi.mock("@/hooks/useTags", () => ({
  useTags: () => ({
    data: [
      { id: "t1", name: "科幻", count: 2 },
      { id: "t2", name: "历史", count: 2 },
      { id: "t3", name: "无人", count: 0 },
    ],
  }),
}));

vi.mock("@/hooks/useRag", () => ({
  useSemanticSearch: (
    _search: string,
    _bookId: string | null,
    _maxChapter: number | null,
    bookIds: string[] | null,
  ) => {
    ragCalls.push(bookIds);
    return { data: [], isPending: false, isError: false, error: null, refetch: vi.fn() };
  },
}));

beforeEach(() => {
  defaultBooks();
  searchData = [];
  searchCalls.length = 0;
  ragCalls.length = 0;
});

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

  it("有结果时提供清除标记按钮，清框后禁用但结果列表仍在", async () => {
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
    const onClearMarks = vi.fn();
    const { rerender } = render(
      <SearchPanel bookId="a" onPick={vi.fn()} onClearMarks={onClearMarks} />,
    );
    await user.type(screen.getByRole("textbox", { name: "搜索正文" }), "命中");
    const button = screen.getByRole("button", { name: "清除标记" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await user.click(button);
    expect(onClearMarks).toHaveBeenCalledTimes(1);
    expect(screen.getByText("命中")).toBeTruthy();

    rerender(<SearchPanel bookId="a" onPick={vi.fn()} onClearMarks={onClearMarks} marksHidden />);
    expect((screen.getByRole("button", { name: "清除标记" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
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

  it("多个标签取并集，再与收藏范围取交集", async () => {
    const user = userEvent.setup();
    render(<SearchPanel onPick={vi.fn()} onPickRag={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "检索标签" }));
    await user.click(screen.getByRole("button", { name: /科幻2/ }));
    expect(searchCalls.at(-1)).toEqual(["a", "b"]);

    // The panel stays open: selecting the second label is the whole point.
    await user.click(screen.getByRole("button", { name: /历史2/ }));
    expect(searchCalls.at(-1)).toEqual(["a", "b", "c"]);
    expect(screen.getByRole("button", { name: "检索标签" }).textContent).toContain("标签 · 2");

    await user.click(screen.getByRole("button", { name: "收藏" }));
    expect(searchCalls.at(-1)).toEqual(["a"]);

    // 「全部标签」 clears the tags without resetting 收藏.
    await user.click(screen.getByRole("button", { name: "检索标签" }));
    await user.click(screen.getByRole("button", { name: "全部标签" }));
    expect(searchCalls.at(-1)).toEqual(["a"]);
  });

  it("语义模式复用同一标签范围", async () => {
    const user = userEvent.setup();
    render(<SearchPanel onPick={vi.fn()} onPickRag={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "检索标签" }));
    await user.click(screen.getByRole("button", { name: /科幻2/ }));
    await user.click(screen.getByRole("button", { name: "语义" }));
    expect(ragCalls.at(-1)).toEqual(["a", "b"]);
  });

  it("标签搜索按拼音首字母找到标签", async () => {
    const user = userEvent.setup();
    render(<SearchPanel onPick={vi.fn()} onPickRag={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "检索标签" }));
    await user.type(screen.getByRole("textbox", { name: "搜索标签" }), "kh");
    expect(screen.getByRole("button", { name: "科幻2" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "历史2" })).toBeNull();
  });

  it("范围里没有书时保持空集，不退回全库检索", async () => {
    const user = userEvent.setup();
    booksData = [
      { id: "c", title: "C", favorite: false, lastReadAt: null, coverUrl: null, tags: [] },
    ];
    render(<SearchPanel onPick={vi.fn()} onPickRag={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "收藏" }));
    await user.type(screen.getByRole("textbox", { name: "搜索正文" }), "命中");
    expect(searchCalls.at(-1)).toEqual([]);
    expect(screen.getByText(/当前范围（收藏）里没有书籍/)).toBeTruthy();
  });

  it("外部控制范围时只回调，不自己改选中态", async () => {
    const user = userEvent.setup();
    const onScopeChange = vi.fn();
    const onTagsChange = vi.fn();
    const panel = render(
      <SearchPanel
        scope="favorites"
        selectedTagIds={["t1"]}
        onScopeChange={onScopeChange}
        onTagsChange={onTagsChange}
        onPick={vi.fn()}
        onPickRag={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "收藏" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "检索标签" }).textContent).toContain("科幻");

    await user.click(screen.getByRole("button", { name: "全部" }));
    expect(onScopeChange).toHaveBeenCalledWith("all");
    expect(screen.getByRole("button", { name: "收藏" }).getAttribute("aria-pressed")).toBe("true");

    await user.click(screen.getByRole("button", { name: "检索标签" }));
    await user.click(screen.getByRole("button", { name: /历史2/ }));
    expect(onTagsChange).toHaveBeenCalledWith(["t1", "t2"]);
    expect(screen.getByRole("button", { name: "检索标签" }).textContent).toContain("科幻");

    panel.rerender(
      <SearchPanel
        scope="all"
        selectedTagIds={[]}
        onScopeChange={onScopeChange}
        onTagsChange={onTagsChange}
        onPick={vi.fn()}
        onPickRag={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "全部" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "检索标签" }).textContent).not.toContain("科幻");
  });

  it("标签选择器只在库级面板出现，全文和语义共用", async () => {
    const user = userEvent.setup();
    const inBook = render(<SearchPanel bookId="b1" onPick={vi.fn()} onPickRag={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "检索标签" })).toBeNull();
    inBook.unmount();

    const library = render(<SearchPanel onPick={vi.fn()} onPickRag={vi.fn()} />);
    expect(screen.getByRole("button", { name: "检索标签" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "语义" }));
    expect(screen.getByRole("button", { name: "检索标签" })).toBeTruthy();
    library.unmount();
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
