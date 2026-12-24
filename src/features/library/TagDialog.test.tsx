import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TagDialog } from "@/features/library/TagDialog";
import type { BookSummary, TagSummary } from "@/types/ipc";

const tagSuggest = vi.fn();
vi.mock("@/lib/ipc", () => ({
  ipc: { tagSuggest: (...args: unknown[]) => tagSuggest(...args) },
  isDesktopRuntime: true,
}));

const book: BookSummary = {
  id: "b1",
  title: "三体",
  subtitle: null,
  description: null,
  language: "zh",
  publisher: null,
  format: "epub",
  fileSize: 1_024,
  coverUrl: null,
  addedAt: 0,
  updatedAt: 0,
  lastReadAt: null,
  progress: null,
  location: null,
  favorite: false,
  isbn: null,
  publishedYear: null,
  rating: null,
  ratingCount: null,
  ratingSource: null,
  doubanUrl: null,
  favoriteAt: null,
  external: false,
  sourceExists: true,
  authors: ["刘慈欣"],
  tags: [],
};

const all = (...names: string[]): TagSummary[] =>
  names.map((name) => ({ name, id: `t-${name}`, count: 1 })) as unknown as TagSummary[];

function open(tags: TagSummary[], saved = vi.fn()) {
  render(<TagDialog books={[book]} allTags={tags} onCancel={vi.fn()} onSave={saved} />);
  return { saved, user: userEvent.setup(), field: screen.getByLabelText("新建标签") };
}

function openMany(books: BookSummary[], tags: TagSummary[], saved = vi.fn()) {
  render(<TagDialog books={books} allTags={tags} onCancel={vi.fn()} onSave={saved} />);
  return { saved, user: userEvent.setup(), field: screen.getByLabelText("新建标签") };
}

const withTags = (id: string, tags: string[]): BookSummary => ({ ...book, id, tags });

describe("标签面板", () => {
  beforeEach(() => tagSuggest.mockReset());

  /** 273 个标签的库里，翻找不是工作方式，打字才是。 */
  it("输入就过滤，只留下匹配的标签", async () => {
    const { user, field } = open(all("长篇小说", "心理学", "美国文学"));

    expect(screen.getByRole("button", { name: /长篇小说/ })).toBeTruthy();
    await user.type(field, "心理");

    expect(screen.getByRole("button", { name: /心理学/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /长篇小说/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /美国文学/ })).toBeNull();
  });

  /** 没有匹配项时，输入框剩下的意义就是「造这个词」。 */
  it("没有匹配时给一个「创建」的入口", async () => {
    const { user, field, saved } = open(all("哲学"));

    expect(screen.queryByRole("button", { name: /创建/ })).toBeNull();
    await user.type(field, "伦理学");

    const create = screen.getByRole("button", { name: /创建「伦理学」/ });
    await user.click(create);
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(saved).toHaveBeenCalledWith({ add: ["伦理学"], remove: [] });
  });

  /** 已经勾上的标签不能被过滤藏起来 —— 那样保存前就看不见自己要写什么。 */
  it("过滤时已选中的标签仍在列表里", async () => {
    const { user, field } = open(all("心理学", "美国文学"));

    await user.click(screen.getByRole("button", { name: /心理学/ }));
    await user.type(field, "美国");

    expect(screen.getByRole("button", { name: /美国文学/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /心理学/ })).toBeTruthy();
  });

  /** 输入的是已有标签时，回车是「选它」，不是「再造一个同名的」。 */
  it("回车命中已有标签就选中它", async () => {
    const { user, field, saved } = open(all("心理学"));

    await user.type(field, "心理学{Enter}");
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(saved).toHaveBeenCalledWith({ add: ["心理学"], remove: [] });
  });

  /** AI 的建议只是勾选，不是写入：仍由弹窗自己的保存按钮决定。 */
  it("AI 生成的标签进入待保存列表，取消了就不写", async () => {
    tagSuggest.mockResolvedValueOnce({
      suggestions: [{ bookId: "b1", title: "三体", tags: ["科幻", "中国文学"] }],
      considered: 1,
      remaining: 0,
      failedBatches: 0,
    });
    const { user, saved } = open(all("科幻", "中国文学"));

    await user.click(screen.getByRole("button", { name: /AI 生成标签/ }));

    expect(tagSuggest).toHaveBeenCalledWith(["b1"]);
    expect(screen.getByText(/已加入 2 个 AI 建议/)).toBeTruthy();
    const chip = screen.getByRole("button", { name: "科幻· AI" });
    expect(chip.getAttribute("aria-pressed")).toBe("true");

    await user.click(chip);
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(saved).toHaveBeenCalledWith({ add: ["中国文学"], remove: [] });
  });

  /** The backend deliberately skips tagged books; the dialog says so instead
   *  of presenting an empty, unexplained no-op. */
  it("已有标签的书点 AI 会说明为什么不生成", async () => {
    tagSuggest.mockResolvedValueOnce({
      suggestions: [],
      considered: 0,
      remaining: 0,
      failedBatches: 0,
    });
    const { user, saved } = open(all("科幻"));

    await user.click(screen.getByRole("button", { name: /AI 生成标签/ }));

    expect(screen.getByText(/已经有标签/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    expect(saved).not.toHaveBeenCalled();
  });

  it("后端拒绝已打标签的书时不把原始错误甩给读者", async () => {
    tagSuggest.mockRejectedValueOnce(new Error("选中的书都已经有标签了"));
    const { user } = open(all("科幻"));

    await user.click(screen.getByRole("button", { name: /AI 生成标签/ }));

    expect(screen.getByText(/这本书已经有标签/)).toBeTruthy();
    expect(screen.queryByText(/选中的书都已经/)).toBeNull();
  });

  describe("多本", () => {
    const books = [withTags("b1", ["科幻", "在读"]), withTags("b2", ["在读", "参考"])];

    /** 任一本书上出现过的标签都默认勾选，取消才能删。 */
    it("出现过的标签默认都勾选", () => {
      openMany(books, all("科幻", "在读", "参考"));

      for (const name of ["科幻", "在读", "参考"]) {
        expect(
          screen.getByRole("button", { name: new RegExp(name) }).getAttribute("aria-pressed"),
        ).toBe("true");
      }
    });

    /** 只在一本书上的标签也能取消勾选批量移除 —— 这就是删除入口。 */
    it("取消独有标签也能批量移除", async () => {
      const { user, saved } = openMany(books, all("科幻", "在读", "参考"));

      await user.click(screen.getByRole("button", { name: /科幻/ }));
      await user.click(screen.getByRole("button", { name: "应用" }));

      expect(saved).toHaveBeenCalledWith({ add: [], remove: ["科幻"] });
    });

    /** 书上没有、只是全库已有的标签，勾选是加给全部。 */
    it("勾选新标签加给全部", async () => {
      const { user, saved } = openMany(books, all("科幻", "在读", "参考", "心理学"));

      await user.click(screen.getByRole("button", { name: /心理学/ }));
      await user.click(screen.getByRole("button", { name: "应用" }));

      expect(saved).toHaveBeenCalledWith({ add: ["心理学"], remove: [] });
    });
  });
});
