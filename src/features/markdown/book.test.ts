import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  bookFile: vi.fn(),
  markdownImage: vi.fn(),
}));

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  ipc: { bookFile: hoisted.bookFile, markdownImage: hoisted.markdownImage },
}));

import { loadMarkdownBook } from "@/features/markdown/book";

const bytesOf = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

describe("loadMarkdownBook", () => {
  afterEach(() => {
    hoisted.bookFile.mockReset();
    hoisted.markdownImage.mockReset();
    vi.restoreAllMocks();
  });

  it("renders the stored source and resolves local images through the asset bridge", async () => {
    const url = URL as unknown as {
      createObjectURL: (blob: Blob) => string;
      revokeObjectURL: (value: string) => void;
    };
    url.createObjectURL = vi.fn(() => "blob:md-image");
    url.revokeObjectURL = vi.fn();
    hoisted.bookFile.mockResolvedValue(
      bytesOf("# 山间\n\n![山景](img/pic.png)\n\n![远程](https://example.com/a.png)\n"),
    );
    hoisted.markdownImage.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);

    const book = await loadMarkdownBook("b1");
    expect(hoisted.bookFile).toHaveBeenCalledWith("b1");
    const content = await book.sections[0]!.loadContent();
    expect(content).toContain("<h1");
    expect(content).toContain('src="blob:md-image"');
    expect(content).toContain('src="https://example.com/a.png"');
    // Remote references stay with the engine; only local ones hit the backend.
    expect(hoisted.markdownImage).toHaveBeenCalledTimes(1);
    expect(hoisted.markdownImage).toHaveBeenCalledWith("b1", "img/pic.png");
  });

  it("falls back to alt text when the backend has no asset for a local image", async () => {
    hoisted.bookFile.mockResolvedValue(bytesOf("# 山间\n\n![山景](img/missing.png)\n"));
    hoisted.markdownImage.mockRejectedValue(new Error("图片资源不存在"));

    const book = await loadMarkdownBook("b1");
    const content = await book.sections[0]!.loadContent();
    expect(content).toContain("山景");
    expect(content).not.toContain("img/missing.png");
  });
});
