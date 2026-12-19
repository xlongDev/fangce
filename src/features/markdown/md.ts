/**
 * Adapted from Readest (AGPL-3.0-or-later), commit 377459ac1c786304b93ceae2b0da07963b388a14.
 * Source: apps/readest-app/src/utils/md.ts — Copyright (c) Readest contributors.
 *
 * 方册 adaptation: takes decoded Markdown text + filename + options (rather
 * than a File), uses Fangce's `BookDoc` types, renders math through the lazy
 * KaTeX seam in `math.ts` (on by default; `enableMath: false` keeps `$…$`
 * literal), and ignores frontmatter covers (§9.5) — covers stay on the Rust
 * import side.
 */
import { buildHtmlBook } from "./htmlBook";
import { loadMathExtension } from "./math";
import { frontmatterToMetadata, parseFrontmatter } from "./mdFrontmatter";
import { createMarkdownParser } from "./parser";
import { sanitizeHtml } from "./sanitize";
import type { BookDoc, BookMetadata } from "./types";

// Render a standalone Markdown (.md) source into an in-memory foliate-js book
// at runtime (no EPUB conversion); see htmlBook.ts for the book contract.

export interface MarkdownBookOptions {
  /** Reads an image the text links by relative path (see buildHtmlBook). */
  loadImage?: (src: string) => Promise<Blob | null>;
  /**
   * Renders `$…$` / `$$…$$` through KaTeX (MathML output) when the body can
   * contain math. Default on; `false` keeps the dollar syntax as literal text
   * and runs the sanitizer without MathML.
   */
  enableMath?: boolean;
}

export async function makeMarkdownBook(
  source: string,
  filename: string,
  { loadImage, enableMath = true }: MarkdownBookOptions = {},
): Promise<BookDoc> {
  // The frontmatter block is stripped before rendering so it does not show up
  // as a stray `<hr>` + text; its keys become the book's metadata.
  const { body, fields } = parseFrontmatter(source);
  const frontmatter = frontmatterToMetadata(fields);
  // No `$`, no math: a book without dollar signs never fetches the KaTeX chunk.
  const math = enableMath && body.includes("$") ? await loadMathExtension() : null;
  const rawHtml = await createMarkdownParser(math).parse(body);

  // The filename is the title unless frontmatter — an explicit metadata block —
  // says otherwise. A heading is body content: preferring the first <h1> made
  // every note whose first line is a heading import under that heading instead
  // of its own name, and the <h1> was matched by tag name rather than position,
  // so one buried mid-document could win even when the file opened with an <h2>.
  const title = frontmatter.title || filename.replace(/\.(?:md|markdown)$/i, "");

  const metadata: BookMetadata = {
    ...frontmatter,
    title,
    author: frontmatter.author ?? "",
    language: frontmatter.language ?? "",
    // A frontmatter identifier — an explicit one, else the ISBN — makes the
    // same book import to the same `metaHash` from any copy of the file. With
    // neither, the filename stays the identifier, so books already in the
    // library keep the hash they were imported under.
    identifier: frontmatter.identifier || frontmatter.isbn || filename,
  };

  return buildHtmlBook(
    sanitizeHtml(rawHtml, { mathMl: math !== null }),
    metadata,
    null,
    "ltr",
    loadImage,
  );
}
