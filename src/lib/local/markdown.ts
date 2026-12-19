/**
 * Markdown → plain-text chapters + image references, for the browser importer.
 *
 * The desktop extracts the same thing in Rust through `comrak`
 * (`src-tauri/src/document/markdown.rs`); both sides follow one contract, pinned
 * by the shared corpus in `e2e/fixtures/markdown-corpus/`:
 *
 * - chapters split on top-level `#` headings only; content before the first H1
 *   stays in the first chapter, heading-only chapters are dropped, and a
 *   document with no H1 is one chapter named by frontmatter or the file stem;
 * - paragraphs hold plain text: emphasis/links/code fold to their text, math
 *   (`$…$` / `$$…$$`) contributes its trimmed TeX source, block quotes, list
 *   items, code lines (blank lines kept) and table rows (`a | b`) each become
 *   paragraphs, HTML blocks contribute their visible text;
 * - images never enter the paragraphs — only their references are collected;
 * - formatting styles are no longer produced: rendering lives in the foliate
 *   path (`src/features/markdown/`).
 */
import type { ChapterContent } from "@/lib/bindings";
import { lexerMathExtension } from "@/features/markdown/math";
import { frontmatterToMetadata, parseFrontmatter } from "@/features/markdown/mdFrontmatter";
import { createMarkdownParser } from "@/features/markdown/parser";
import type { Token } from "marked";

export interface ParsedMarkdown {
  /** Frontmatter title, leading H1, or the file name. */
  title: string;
  /** Frontmatter `author` / `authors`, empty when absent. */
  authors: string[];
  /** Frontmatter `description` / `summary`, or `null`. */
  description: string | null;
  /** Frontmatter `language` / `lang`, or `null`. */
  language: string | null;
  chapters: ChapterContent[];
}

export interface MarkdownImageRef {
  alt: string;
  dest: string;
}

export interface MarkdownExtraction {
  chapters: { title: string | null; paragraphs: string[] }[];
  images: MarkdownImageRef[];
}

type AnyToken = Token & {
  [key: string]: unknown;
};

function isCjk(c: string): boolean {
  const cp = c.codePointAt(0) ?? 0;
  return (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x20000 && cp <= 0x2fa1f)
  );
}

/** Joins inline text, turning soft/hard breaks into a space only between non-CJK. */
class InlineBuffer {
  private out = "";
  private pendingBreak = false;

  pushSegment(text: string) {
    if (!text) return;
    if (this.pendingBreak) {
      const first = text.codePointAt(0);
      const last = this.out.codePointAt(this.out.length - 1);
      if (first !== undefined && last !== undefined) {
        const prev = String.fromCodePoint(last);
        const next = String.fromCodePoint(first);
        if (/\S/.test(prev) && /\S/.test(next) && !isCjk(prev) && !isCjk(next)) {
          this.out += " ";
        }
      }
      this.pendingBreak = false;
    }
    this.out += text;
  }

  pushText(text: string) {
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      if (index > 0) this.breakLine();
      this.pushSegment(line.replace(/\r$/, ""));
    });
  }

  breakLine() {
    if (this.out) this.pendingBreak = true;
  }

  finish(): string {
    return this.out;
  }
}

/** Decodes HTML character references the way comrak already hands them over. */
function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  const el = document.createElement("textarea");
  el.innerHTML = text;
  return el.value;
}

function htmlAttribute(attrs: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(
    attrs,
  );
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

/** Every `<img src>` in a raw HTML fragment, in order. */
function scanHtmlImages(html: string, out: MarkdownImageRef[]) {
  const re = /<img(?=[\s/>])/gi;
  let match: RegExpExecArray | null;
  let cursor = 0;
  while ((match = re.exec(html)) !== null) {
    if (match.index < cursor) continue;
    const end = html.indexOf(">", match.index + 4);
    if (end < 0) break;
    const attrs = html.slice(match.index + 4, end);
    const src = htmlAttribute(attrs, "src");
    if (src && src.trim()) {
      out.push({ alt: (htmlAttribute(attrs, "alt") ?? "").trim(), dest: src });
    }
    cursor = end + 1;
    re.lastIndex = cursor;
  }
}

/** Visible text of an HTML block: tags stripped, script/style dropped, whitespace collapsed. */
function htmlText(raw: string): string {
  const template = document.createElement("template");
  template.innerHTML = raw;
  for (const el of template.content.querySelectorAll("script, style")) el.remove();
  return (template.content.textContent ?? "").split(/\s+/).filter(Boolean).join(" ");
}

function inlineText(tokens: Token[] | undefined, images: MarkdownImageRef[] | null = null): string {
  const buffer = new InlineBuffer();
  const walk = (list: Token[] | undefined) => {
    for (const token of list ?? []) {
      const t = token as AnyToken;
      const nested = Array.isArray(t.tokens) ? (t.tokens as Token[]) : undefined;
      switch (t.type) {
        case "text":
        case "escape":
          if (nested && nested.length > 0) walk(nested);
          else buffer.pushText(decodeEntities(typeof t.text === "string" ? t.text : ""));
          break;
        case "codespan":
          buffer.pushSegment(typeof t.text === "string" ? t.text : "");
          break;
        case "inlineMath":
          // Math joins the corpus as its TeX source (trimmed), matching comrak's
          // `math_dollars` literal.
          buffer.pushSegment(String(t.text ?? "").trim());
          break;
        case "br":
          buffer.breakLine();
          break;
        case "image":
          if (images) {
            const alt = (
              nested?.length ? inlineText(nested) : decodeEntities(String(t.text ?? ""))
            ).trim();
            images.push({ alt, dest: String(t.href ?? "") });
          }
          break;
        case "html":
          if (images) scanHtmlImages(String(t.text ?? ""), images);
          break;
        case "footnoteRef":
          buffer.pushSegment(`[${String(t.id ?? t.label ?? "")}]`);
          break;
        case "checkbox":
          break;
        default:
          if (nested && nested.length > 0) walk(nested);
          else if (typeof t.text === "string" && t.text) buffer.pushText(decodeEntities(t.text));
      }
    }
  };
  walk(tokens);
  return buffer.finish();
}

class Writer {
  chapters: { title: string | null; paragraphs: string[] }[] = [];
  private currentTitle: string | null = null;
  private paragraphs: string[] = [];

  paragraph(text: string) {
    const trimmed = text.trim();
    if (trimmed) this.paragraphs.push(trimmed);
  }

  rawParagraph(line: string) {
    this.paragraphs.push(line);
  }

  heading(level: number, text: string) {
    const trimmed = text.trim();
    if (level === 1) {
      if (trimmed) this.startChapter(trimmed);
    } else {
      this.paragraph(trimmed);
    }
  }

  startChapter(title: string) {
    if (this.currentTitle !== null) this.closeChapter(false);
    this.currentTitle = title;
  }

  private closeChapter(last: boolean) {
    if (this.currentTitle === null) return;
    const title = this.currentTitle;
    this.currentTitle = null;
    const paragraphs = this.paragraphs;
    this.paragraphs = [];
    if (paragraphs.length > 0 || (last && this.chapters.length === 0)) {
      this.chapters.push({ title, paragraphs });
    }
  }

  finish(fallbackTitle: string, frontmatterTitle: string | undefined) {
    if (this.currentTitle !== null) {
      this.closeChapter(true);
    } else if (this.paragraphs.length > 0) {
      const title = frontmatterTitle ?? fallbackTitle;
      this.chapters.push({ title, paragraphs: this.paragraphs });
      this.paragraphs = [];
    }
    if (this.chapters.length === 0) this.chapters.push({ title: null, paragraphs: [] });
    return this.chapters;
  }
}

function walkBlocks(tokens: Token[] | undefined, writer: Writer, images: MarkdownImageRef[]) {
  for (const token of tokens ?? []) {
    const t = token as AnyToken;
    const nested = Array.isArray(t.tokens) ? (t.tokens as Token[]) : undefined;
    switch (t.type) {
      case "space":
      case "hr":
      case "def":
      case "footnotes":
      case "checkbox":
        break;
      case "heading":
        writer.heading(typeof t.depth === "number" ? t.depth : 1, inlineText(nested, images));
        break;
      case "paragraph":
        writer.paragraph(inlineText(nested, images));
        break;
      case "text":
        if (nested && nested.length > 0) writer.paragraph(inlineText(nested, images));
        else if (typeof t.text === "string") writer.paragraph(decodeEntities(t.text));
        break;
      case "code": {
        const body = String(t.text ?? "").replace(/\n$/, "");
        if (body) {
          for (const line of body.split("\n")) writer.rawParagraph(line.replace(/\r$/, ""));
        }
        break;
      }
      case "blockKatex":
        // Display math block: one paragraph, TeX source trimmed (comrak's
        // `math_dollars_block` literal).
        writer.paragraph(String(t.text ?? "").trim());
        break;
      case "blockquote":
      case "list_item":
        walkBlocks(nested, writer, images);
        break;
      case "list": {
        const items = Array.isArray(t.items) ? (t.items as AnyToken[]) : [];
        for (const item of items) {
          const itemTokens = Array.isArray(item.tokens) ? (item.tokens as Token[]) : undefined;
          walkBlocks(itemTokens, writer, images);
        }
        break;
      }
      case "table": {
        const header = Array.isArray(t.header) ? (t.header as AnyToken[]) : [];
        const rows = Array.isArray(t.rows) ? (t.rows as AnyToken[][]) : [];
        for (const row of [header, ...rows]) {
          const cells = row
            .map((cell) => {
              const cellTokens = Array.isArray(cell.tokens) ? (cell.tokens as Token[]) : undefined;
              return inlineText(cellTokens, images).trim();
            })
            .filter(Boolean);
          if (cells.length > 0) writer.paragraph(cells.join(" | "));
        }
        break;
      }
      case "html": {
        const raw = String(t.text ?? "");
        scanHtmlImages(raw, images);
        writer.paragraph(htmlText(raw));
        break;
      }
      case "footnote": {
        const content = Array.isArray(t.content) ? (t.content as Token[]) : undefined;
        walkBlocks(content, writer, images);
        break;
      }
      default:
        if (nested && nested.length > 0) walkBlocks(nested, writer, images);
    }
  }
}

function prepare(source: string): string {
  return source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function firstH1(tokens: Token[]): string | undefined {
  for (const token of tokens) {
    const t = token as AnyToken;
    if (t.type === "space" || t.type === "footnotes") continue;
    if (t.type === "heading" && t.depth === 1) {
      const nested = Array.isArray(t.tokens) ? (t.tokens as Token[]) : undefined;
      const title = inlineText(nested).trim();
      return title || undefined;
    }
    break;
  }
  return undefined;
}

/** Plain-text chapters plus image references from a Markdown source. */
export function extractMarkdown(source: string, fallbackTitle: string): MarkdownExtraction {
  const text = prepare(source);
  const { body, fields } = parseFrontmatter(text);
  const metadata = frontmatterToMetadata(fields);
  const tokens = createMarkdownParser(lexerMathExtension()).lexer(body);
  const writer = new Writer();
  const images: MarkdownImageRef[] = [];
  walkBlocks(tokens, writer, images);
  const frontmatterTitle = typeof metadata.title === "string" ? metadata.title : undefined;
  return { chapters: writer.finish(fallbackTitle, frontmatterTitle), images };
}

export function parseMarkdown(source: string, fallbackTitle: string): ParsedMarkdown {
  const text = prepare(source);
  const { body, fields } = parseFrontmatter(text);
  const metadata = frontmatterToMetadata(fields);
  const tokens = createMarkdownParser(lexerMathExtension()).lexer(body);
  const writer = new Writer();
  const images: MarkdownImageRef[] = [];
  walkBlocks(tokens, writer, images);
  const frontmatterTitle = typeof metadata.title === "string" ? metadata.title : undefined;
  const chapters = writer.finish(fallbackTitle, frontmatterTitle).map((chapter, idx) => ({
    idx,
    title: chapter.title ?? fallbackTitle,
    paragraphs: chapter.paragraphs,
  }));
  return {
    title: frontmatterTitle ?? firstH1(tokens) ?? fallbackTitle,
    authors: Array.isArray(metadata.author)
      ? metadata.author
      : typeof metadata.author === "string" && metadata.author
        ? [metadata.author]
        : [],
    description: metadata.description ?? null,
    language: metadata.language ?? null,
    chapters,
  };
}
