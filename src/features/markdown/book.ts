/**
 * 方册 adapter for the Markdown rendering path (MARKDOWN_READEST_MIGRATION §4.3).
 *
 * Reads the stored `.md` source, renders it through `marked` + DOMPurify into
 * an in-memory foliate book, and resolves local images through the Rust asset
 * bridge. Markdown itself is not derived from Readest; the utilities it calls
 * are (see `md.ts`, `htmlBook.ts`, `mdFootnotes.ts`, `mdFrontmatter.ts`,
 * `sanitize.ts`).
 */
import { assetMime } from "@/features/reader/assets";
import { ipc, isDesktopRuntime } from "@/lib/ipc";
import { decodeText } from "@/lib/textDecoding";

import { makeMarkdownBook } from "./md";
import type { BookDoc } from "./types";

const REMOTE_SRC = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/**
 * Local images only: remote/data references stay in the markup for the engine
 * to load (or drop) itself, and a browser has no filesystem to read assets from
 * — `loadImage` returns null there and the renderer falls back to alt text.
 */
async function loadImageFor(bookId: string): Promise<(src: string) => Promise<Blob | null>> {
  if (!isDesktopRuntime) return async () => null;
  return async (src) => {
    if (REMOTE_SRC.test(src)) return null;
    try {
      const bytes = await ipc.markdownImage(bookId, src);
      return new Blob([bytes], { type: assetMime(src) });
    } catch {
      return null;
    }
  };
}

export async function loadMarkdownBook(bookId: string): Promise<BookDoc> {
  const bytes = await ipc.bookFile(bookId);
  return makeMarkdownBook(decodeText(bytes), `${bookId}.md`, {
    loadImage: await loadImageFor(bookId),
  });
}
