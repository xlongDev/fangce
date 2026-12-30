import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  aiImprintBook: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  desktopQuery: (offline: unknown) => () => Promise.resolve(offline),
  ipc: {
    metadataSearch: vi.fn(),
    metadataSources: vi.fn(),
    aiCleanBook: vi.fn(),
    aiImprintBook: mocks.aiImprintBook,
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
  mocks.aiImprintBook.mockReset();
  mocks.aiImprintBook.mockResolvedValue({
    bookId: "book-1",
    publisher: "人民邮电出版社",
    publishedYear: 2018,
    isbn: "9787121106101",
    description: "一本讲编码的书。",
    evidence: "人民邮电出版社 2018 年 3 月第 1 版",
  });
  mocks.showToast.mockReset();
});

describe("提取版权页", () => {
  it("把出版社、出版年、ISBN、简介填进表单并显示原文依据，不写库", async () => {
    const { onSave, user } = open();
    await user.click(screen.getByRole("button", { name: /提取版权页/ }));

    await waitFor(() =>
      expect((screen.getByLabelText("出版社") as HTMLInputElement).value).toBe("人民邮电出版社"),
    );
    expect((screen.getByLabelText("出版年") as HTMLInputElement).value).toBe("2018");
    expect((screen.getByLabelText("ISBN") as HTMLInputElement).value).toBe("9787121106101");
    expect((screen.getByLabelText("简介") as HTMLTextAreaElement).value).toBe("一本讲编码的书。");
    expect(screen.getByText(/原文依据：人民邮电出版社 2018 年 3 月第 1 版/)).toBeTruthy();
    // 书名、作者不动，也不在点按钮时保存。
    expect((screen.getByLabelText("书名") as HTMLInputElement).value).toBe(book.title);
    expect((screen.getByLabelText(/作者/) as HTMLInputElement).value).toBe("刘慈欣");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("前几页没有版权信息时说明没找到，表单保持原样", async () => {
    mocks.aiImprintBook.mockResolvedValueOnce({
      bookId: "book-1",
      publisher: null,
      publishedYear: null,
      isbn: null,
      description: null,
      evidence: "",
    });
    const { user } = open();
    await user.click(screen.getByRole("button", { name: /提取版权页/ }));

    await waitFor(() =>
      expect(screen.getByText("书的前几页里没有找到出版社、出版年、ISBN 或简介。")).toBeTruthy(),
    );
    expect((screen.getByLabelText("出版社") as HTMLInputElement).value).toBe("电子工业出版社");
    expect((screen.getByLabelText("出版年") as HTMLInputElement).value).toBe("2010");
  });

  it("扫描件或失败时显示错误，不改动表单", async () => {
    mocks.aiImprintBook.mockRejectedValueOnce(
      new Error("这本书的前几页没有可读的文字，可能是扫描件或纯图片"),
    );
    const { user } = open();
    await user.click(screen.getByRole("button", { name: /提取版权页/ }));
    await waitFor(() =>
      expect(screen.getByText("这本书的前几页没有可读的文字，可能是扫描件或纯图片")).toBeTruthy(),
    );
    expect((screen.getByLabelText("出版社") as HTMLInputElement).value).toBe("电子工业出版社");
    expect((screen.getByLabelText("简介") as HTMLTextAreaElement).value).toBe("");
  });
});
