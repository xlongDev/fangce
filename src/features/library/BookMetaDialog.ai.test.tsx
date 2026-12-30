import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  metadataSearch: vi.fn(),
  aiCleanBook: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  desktopQuery: (offline: unknown) => () => Promise.resolve(offline),
  ipc: {
    metadataSearch: mocks.metadataSearch,
    aiCleanBook: mocks.aiCleanBook,
    metadataCoverPreview: vi.fn(),
    coverPreviewFile: vi.fn(),
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/stores/toasts", () => ({ showToast: mocks.showToast }));

import { BookMetaDialog } from "@/features/library/BookMetaDialog";
import type { BookSummary } from "@/types/ipc";

const book: BookSummary = {
  id: "book-1",
  title: "编码——隐匿在计算机软硬件背后的语言 (Charles Petzold) (Z-Library)",
  subtitle: "隐匿在计算机软硬件背后的语言",
  description: null,
  language: "zh",
  publisher: "电子工业出版社",
  format: "pdf",
  fileSize: 1024,
  coverUrl: null,
  addedAt: 0,
  updatedAt: 0,
  lastReadAt: null,
  progress: null,
  location: null,
  favorite: false,
  isbn: "9787121106101",
  publishedYear: 2010,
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

function open() {
  const onSave = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <BookMetaDialog book={book} onCancel={vi.fn()} onSave={onSave} />
    </QueryClientProvider>,
  );
  return { onSave, user: userEvent.setup() };
}

beforeEach(() => {
  mocks.metadataSearch.mockReset();
  mocks.metadataSearch.mockResolvedValue([]);
  mocks.aiCleanBook.mockReset();
  mocks.aiCleanBook.mockResolvedValue({
    bookId: "book-1",
    title: book.title,
    cleanTitle: "编码",
    subtitle: "",
    authors: ["Charles Petzold"],
  });
  mocks.showToast.mockReset();
});

describe("单本 AI 识别", () => {
  it("把识别结果填进书名与作者，不写库；查豆瓣改用干净书名", async () => {
    const { onSave, user } = open();
    await user.click(screen.getByRole("button", { name: /AI 识别/ }));

    await waitFor(() =>
      expect((screen.getByLabelText("书名") as HTMLInputElement).value).toBe("编码"),
    );
    expect((screen.getByLabelText(/作者/) as HTMLInputElement).value).toBe("Charles Petzold");
    expect(onSave).not.toHaveBeenCalled();
    // 副标题没给建议，保留表单原值。
    expect((screen.getByLabelText("副标题") as HTMLInputElement).value).toBe(
      "隐匿在计算机软硬件背后的语言",
    );
    // 旁边提示一句：在线补全将用表单里的书名。
    expect(screen.getByText(/在线补全将用表单里的书名/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "查豆瓣" }));
    await waitFor(() => expect(mocks.metadataSearch).toHaveBeenCalledTimes(1));
    expect(mocks.metadataSearch).toHaveBeenCalledWith("book-1", "douban", "编码", [
      "Charles Petzold",
    ]);
  });

  it("预填的干净书名与作者直接用于在线补全", async () => {
    const onSave = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <BookMetaDialog
          book={book}
          initial={{ title: "编码", authors: ["Charles Petzold"] }}
          onCancel={vi.fn()}
          onSave={onSave}
        />
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    expect((screen.getByLabelText("书名") as HTMLInputElement).value).toBe("编码");
    expect((screen.getByLabelText(/作者/) as HTMLInputElement).value).toBe("Charles Petzold");
    await user.click(screen.getByRole("button", { name: "查豆瓣" }));
    await waitFor(() =>
      expect(mocks.metadataSearch).toHaveBeenCalledWith("book-1", "douban", "编码", [
        "Charles Petzold",
      ]),
    );
  });

  it("识别失败时显示错误，不改动表单", async () => {
    mocks.aiCleanBook.mockRejectedValueOnce(new Error("模型没有返回识别结果"));
    const { user } = open();
    await user.click(screen.getByRole("button", { name: /AI 识别/ }));
    await waitFor(() => expect(screen.getByText("模型没有返回识别结果")).toBeTruthy());
    expect((screen.getByLabelText("书名") as HTMLInputElement).value).toBe(book.title);
    expect((screen.getByLabelText(/作者/) as HTMLInputElement).value).toBe("刘慈欣");
  });
});
