import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const INFO = {
  fileSize: 8 * 1024 * 1024,
  chapterCount: 29,
  totalChars: 157_300,
  annotationCount: 0,
  noteCount: 0,
};

const mocks = vi.hoisted(() => ({
  metadataSourceList: vi.fn(),
  metadataSearch: vi.fn(),
  aiCleanBook: vi.fn(),
  aiImprintBook: vi.fn(),
}));

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  desktopQuery: () => () => Promise.resolve(INFO),
  ipc: {
    metadataSourceList: mocks.metadataSourceList,
    metadataSearch: mocks.metadataSearch,
    aiCleanBook: mocks.aiCleanBook,
    aiImprintBook: mocks.aiImprintBook,
    metadataCoverPreview: vi.fn(),
    coverPreviewFile: vi.fn(),
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));

import { BookMetaDialog } from "@/features/library/BookMetaDialog";
import type { BookSummary } from "@/types/ipc";

const book: BookSummary = {
  id: "book-1",
  title: "漫长的余生",
  subtitle: "一个北魏宫女和她的时代",
  description: null,
  language: "zh-CN",
  publisher: "北京日报出版社",
  format: "epub",
  fileSize: 8 * 1024 * 1024,
  coverUrl: null,
  addedAt: 0,
  updatedAt: 0,
  lastReadAt: null,
  progress: null,
  location: null,
  favorite: false,
  isbn: "9787547743126",
  publishedYear: 2022,
  rating: null,
  ratingCount: null,
  ratingSource: null,
  doubanUrl: null,
  favoriteAt: null,
  external: false,
  sourceExists: true,
  authors: ["罗新"],
  tags: [],
};

function open(overrides: Partial<BookSummary> = {}) {
  const onSave = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <BookMetaDialog book={{ ...book, ...overrides }} onCancel={vi.fn()} onSave={onSave} />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), onSave };
}

beforeEach(() => {
  mocks.metadataSourceList.mockReset();
  mocks.metadataSourceList.mockResolvedValue([]);
  mocks.metadataSearch.mockReset();
  mocks.aiCleanBook.mockReset();
  mocks.aiImprintBook.mockReset();
});

describe("编辑信息对话框的排版", () => {
  it("操作分两组，每组只有一行说明文字", async () => {
    open();
    expect(screen.getByText("在线补全信息")).toBeInTheDocument();
    expect(screen.getByText("AI 辅助")).toBeInTheDocument();
    expect(
      screen.getByText("查豆瓣：中文版次全，国内直连 · 查 NeoDB：外文书与 ISBN，需代理"),
    ).toBeInTheDocument();
    expect(screen.getByText(/拆书名、副标题与作者/)).toBeInTheDocument();
    expect(screen.getByText(/读前几页，抽取出版社、出版年、ISBN 与简介/)).toBeInTheDocument();
  });

  it("只读事实默认收成一行，点「文件信息」才展开六项", async () => {
    const { user } = open();
    const summary = await screen.findByText("8.0 MB · 约 315 页 · 157,300 字 · 29 章");
    expect(summary).toBeInTheDocument();
    expect(screen.queryByText("划线")).not.toBeInTheDocument();
    expect(screen.queryByText("笔记")).not.toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: /文件信息/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("划线")).toBeInTheDocument();
    expect(screen.getByText("笔记")).toBeInTheDocument();

    await user.click(toggle);
    await waitFor(() => expect(screen.queryByText("划线")).not.toBeInTheDocument());
  });

  it("封面在顶部：无封面时显示素封占位，并保留上传入口", () => {
    open();
    expect(document.querySelector("[data-generated-cover]")).not.toBeNull();
    expect(screen.getByRole("button", { name: /上传封面/ })).toBeInTheDocument();
  });

  it("语言是选择器：常用代码可选，未设置可清空", async () => {
    const { user, onSave } = open();
    const language = screen.getByLabelText("语言") as HTMLSelectElement;
    expect(language.value).toBe("zh-CN");
    expect(screen.getByRole("option", { name: "简体中文 (zh-CN)" })).toBeInTheDocument();

    await user.selectOptions(language, "en");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ language: "en" }), null, null);

    await user.selectOptions(language, "");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave.mock.calls.at(-1)?.[0]).toMatchObject({ language: null });
  });

  it("当前值不在预设里时原样保留，也可以自定义手填", async () => {
    const { user, onSave } = open({ language: "zho" });
    const language = screen.getByLabelText("语言") as HTMLSelectElement;
    expect(language.value).toBe("zho");
    expect(screen.getByRole("option", { name: "zho（当前值）" })).toBeInTheDocument();

    await user.selectOptions(language, "__custom__");
    const custom = screen.getByLabelText("自定义语言") as HTMLInputElement;
    expect(custom.value).toBe("zho");
    await user.clear(custom);
    await user.type(custom, "zh-Hant");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave.mock.calls.at(-1)?.[0]).toMatchObject({ language: "zh-Hant" });
  });
});
