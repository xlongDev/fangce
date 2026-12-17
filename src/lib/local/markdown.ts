/**
 * Markdown → clean chapters plus formatting styles, for the browser importer.
 *
 * The desktop parses Markdown in `src-tauri/src/document/plain.rs`; this is
 * its mirror, so the same file lands on the shelf with the same title, chapter
 * count, plain text and styles in both builds. Paragraph text stays plain —
 * annotations, search, read-aloud and AI address it — while block kinds
 * (`h2`, `quote`, `code`, `list`, `table`) and inline spans (`strong`, `em`,
 * `code`, `strike`, `link`) ride alongside in `styles`, measured in UTF-16
 * offsets.
 *
 * Chapters split on level-one headings (`#`) only; `##` and below are
 * sections inside a chapter. Splitting every heading turned a short article
 * into a dozen one-screen chapters, which left 滚动排版 nothing to scroll.
 */
import type {
  ChapterContent,
  InlineSpan_Serialize as InlineSpan,
  ParagraphStyle_Serialize as ParagraphStyle,
} from "@/lib/bindings";

export interface ParsedMarkdown {
  /** Frontmatter title, first heading, or the file name. */
  title: string;
  chapters: ChapterContent[];
}

interface InlineResult {
  text: string;
  spans: InlineSpan[];
}

const EMPTY_INLINE: InlineResult = { text: "", spans: [] };

/** Appends `inner` to `text`, shifting its spans by `offset`. */
function appendInline(text: string, spans: InlineSpan[], inner: InlineResult): InlineResult {
  const offset = text.length;
  return {
    text: text + inner.text,
    spans: [
      ...spans,
      ...inner.spans.map((span) => ({
        ...span,
        start: span.start + offset,
        end: span.end + offset,
      })),
    ],
  };
}

/** Wraps an inline run in a formatting span. */
function wrapInline(inner: InlineResult, kind: string, href?: string): InlineResult {
  if (inner.text.length === 0) return EMPTY_INLINE;
  return {
    text: inner.text,
    spans: [...inner.spans, { start: 0, end: inner.text.length, kind, ...(href ? { href } : {}) }],
  };
}

/** Folds inline Markdown into plain text and formatting spans. */
export function parseInline(text: string): InlineResult {
  let out: InlineResult = EMPTY_INLINE;
  let i = 0;
  const push = (chunk: string) => {
    out = { text: out.text + chunk, spans: out.spans };
  };
  while (i < text.length) {
    const rest = text.slice(i);
    const ch = rest[0]!;
    if (ch === "\\") {
      const next = rest[1];
      if (next && /[!-/:-@[-`{-~]/.test(next)) {
        push(next);
        i += 2;
        continue;
      }
      push("\\");
      i += 1;
      continue;
    }
    if (ch === "!" && rest.startsWith("![")) {
      const link = parseLink(rest.slice(1));
      if (link) {
        out = appendInline(out.text, out.spans, parseInline(link.label));
        i += 1 + link.consumed;
      } else {
        push("!");
        i += 1;
      }
      continue;
    }
    if (ch === "[") {
      const link = parseLink(rest);
      if (link) {
        const inner = parseInline(link.label);
        const href = sanitizeHref(link.dest);
        out = appendInline(out.text, out.spans, href ? wrapInline(inner, "link", href) : inner);
        i += link.consumed;
      } else {
        push("[");
        i += 1;
      }
      continue;
    }
    if (ch === "`") {
      let ticks = 0;
      while (rest[ticks] === "`") ticks++;
      const marker = "`".repeat(ticks);
      const pos = rest.indexOf(marker, ticks);
      if (pos >= 0) {
        const code = rest.slice(ticks, pos).trim();
        out = appendInline(out.text, out.spans, wrapInline({ text: code, spans: [] }, "code"));
        i += ticks + pos + ticks;
      } else {
        push(marker);
        i += ticks;
      }
      continue;
    }
    if (ch === "<") {
      const end = rest.indexOf(">");
      if (end > 0) {
        const inner = rest.slice(1, end);
        if (/^(?:https?:\/\/|mailto:)/.test(inner)) {
          const display = inner.replace(/^mailto:/, "");
          out = appendInline(
            out.text,
            out.spans,
            wrapInline({ text: display, spans: [] }, "link", inner),
          );
          i += end + 1;
          continue;
        }
        if (looksLikeHtmlTag(inner)) {
          i += end + 1;
          continue;
        }
      }
      push("<");
      i += 1;
      continue;
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      const double = rest.startsWith(ch.repeat(2));
      if (ch === "~" && !double) {
        push("~");
        i += 1;
        continue;
      }
      const marker = double ? ch.repeat(2) : ch;
      if (ch === "_" && !double && i > 0 && /[\p{L}\p{N}]/u.test(text[i - 1]!)) {
        push("_");
        i += 1;
        continue;
      }
      const after = rest.slice(marker.length);
      if (after === "" || /^\s/.test(after)) {
        push(ch);
        i += 1;
        continue;
      }
      const pos = findClosingMarker(after, marker);
      if (pos >= 0) {
        const kind = ch === "~" ? "strike" : double ? "strong" : "em";
        out = appendInline(out.text, out.spans, wrapInline(parseInline(after.slice(0, pos)), kind));
        i += marker.length + pos + marker.length;
      } else {
        push(ch);
        i += 1;
      }
      continue;
    }
    push(ch);
    i += 1;
  }
  return out;
}

/** Inline syntax folded to plain text only (headings, book titles). */
export function stripInline(text: string): string {
  return parseInline(text).text;
}

function parseLink(s: string): { label: string; dest: string; consumed: number } | null {
  if (!s.startsWith("[")) return null;
  const close = s.indexOf("]", 1);
  if (close < 0) return null;
  const label = s.slice(1, close);
  const rest = s.slice(close + 1);
  if (rest.startsWith("(")) {
    let depth = 0;
    for (let offset = 0; offset < rest.length; offset++) {
      const ch = rest[offset];
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          const raw = rest.slice(1, offset).trim();
          const dest = raw.startsWith("<")
            ? (raw.slice(1).split(">")[0] ?? raw)
            : (raw.split(/\s+/)[0] ?? "");
          return { label, dest, consumed: close + 1 + offset + 1 };
        }
      }
    }
    return null;
  }
  if (rest.startsWith("[")) {
    const refEnd = rest.indexOf("]", 1);
    if (refEnd < 0) return null;
    return { label, dest: "", consumed: close + 1 + refEnd + 1 };
  }
  return null;
}

function sanitizeHref(dest: string): string | null {
  const trimmed = dest.trim();
  const lower = trimmed.toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("mailto:")
    ? trimmed
    : null;
}

function findClosingMarker(haystack: string, marker: string): number {
  let from = 0;
  for (;;) {
    const pos = haystack.indexOf(marker, from);
    if (pos < 0) return -1;
    const before = pos > 0 ? haystack[pos - 1]! : "";
    const after = haystack.slice(pos + marker.length);
    const beforeOk = before !== "" && !/\s/.test(before);
    const afterOk = marker.length > 1 || !after.startsWith(marker);
    if (beforeOk && afterOk) return pos;
    from = pos + marker.length;
  }
}

function looksLikeHtmlTag(inner: string): boolean {
  const trimmed = inner.replace(/^\/+/, "");
  return !inner.includes("<") && /^[A-Za-z]/.test(trimmed);
}

function frontmatter(lines: string[]): { title: string | null; bodyStart: number } {
  if ((lines[0] ?? "").trimEnd() !== "---") return { title: null, bodyStart: 0 };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trimEnd();
    if (line === "---" || line === "...") {
      end = i;
      break;
    }
  }
  if (end < 0) return { title: null, bodyStart: 0 };
  let title: string | null = null;
  for (const line of lines.slice(1, end)) {
    const match = /^\s*title:\s*(.*)$/.exec(line);
    if (match) {
      const value = match[1]!
        .trim()
        .replace(/^["']|["']$/g, "")
        .trim();
      if (value) title = stripInline(value);
    }
  }
  return { title, bodyStart: end + 1 };
}

function markdownHeading(line: string): { level: number; inline: InlineResult } | null {
  const trimmed = line.replace(/^ +/, "");
  if (line.startsWith("\t") || line.length - trimmed.length > 3) return null;
  let hashes = 0;
  while (trimmed[hashes] === "#") hashes++;
  if (hashes === 0 || hashes > 6) return null;
  const rest = trimmed.slice(hashes);
  if (rest !== "" && !rest.startsWith(" ") && !rest.startsWith("\t")) return null;
  let content = rest.trim();
  let end = content.length;
  while (end > 0 && content[end - 1] === "#") end--;
  if (
    end < content.length &&
    (end === 0 || content[end - 1] === " " || content[end - 1] === "\t")
  ) {
    content = content.slice(0, end).trimEnd();
  }
  const inline = parseInline(content);
  return inline.text ? { level: hashes, inline } : null;
}

function setextLevel(line: string): 1 | 2 | null {
  const compact = line.replace(/\s+/g, "");
  if (compact.length < 3) return null;
  if (/^=+$/.test(compact)) return 1;
  if (/^-+$/.test(compact)) return 2;
  return null;
}

function openingFence(line: string): { ch: string; len: number } | null {
  const ch = line[0];
  if (ch !== "`" && ch !== "~") return null;
  let len = 0;
  while (line[len] === ch) len++;
  if (len < 3) return null;
  if (ch === "`" && line.slice(len).includes("`")) return null;
  return { ch, len };
}

function isClosingFence(line: string, ch: string, min: number): boolean {
  const trimmed = line.trim();
  let run = 0;
  while (trimmed[run] === ch) run++;
  return run >= min && trimmed.slice(run).trim() === "";
}

function isHorizontalRule(line: string): boolean {
  const compact = line.replace(/\s+/g, "");
  return compact.length >= 3 && /^([-*_])\1+$/.test(compact);
}

function tableCells(line: string): string[] | null {
  if (!line.startsWith("|")) return null;
  let body = line.slice(1);
  if (body.endsWith("|")) body = body.slice(0, -1);
  return body.split("|").map((cell) => cell.trim());
}

function isTableSeparator(cells: string[]): boolean {
  return (
    cells.length > 0 &&
    cells.every((cell) => {
      const trimmed = cell.trim().replace(/^:/, "").replace(/:$/, "");
      return trimmed.length > 0 && /^-+$/.test(trimmed);
    })
  );
}

function stripBlockquote(line: string): string | null {
  if (!line.startsWith(">")) return null;
  let rest = line;
  while (rest.startsWith(">")) {
    rest = rest.slice(1);
    if (rest.startsWith(" ")) rest = rest.slice(1);
  }
  return rest.trim();
}

function listItem(line: string): { marker: string; rest: string } | null {
  const first = line[0];
  if (!first) return null;
  if (first === "-" || first === "*" || first === "+") {
    const after = line.slice(1);
    if (!after.startsWith(" ") && !after.startsWith("\t")) return null;
    const content = after.trim();
    return content ? { marker: "•", rest: content } : null;
  }
  if (/^[0-9]/.test(first)) {
    let digits = 0;
    while (digits < line.length && /[0-9]/.test(line[digits]!)) digits++;
    const marker = line[digits];
    if (marker !== "." && marker !== ")") return null;
    const after = line.slice(digits + 1);
    if (!after.startsWith(" ") && !after.startsWith("\t")) return null;
    const content = after.trim();
    return content ? { marker: `${line.slice(0, digits)}${marker}`, rest: content } : null;
  }
  return null;
}

function taskItem(marker: string, text: string): { marker: string; rest: string } {
  if (text.startsWith("[ ] ")) return { marker: "☐", rest: text.slice(4) };
  if (text.startsWith("[x] ") || text.startsWith("[X] "))
    return { marker: "☑", rest: text.slice(4) };
  return { marker, rest: text };
}

const CJK = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;

function joinSoftLines(lines: string[]): string {
  let out = "";
  for (const line of lines) {
    if (out === "") {
      out = line;
      continue;
    }
    const prev = out[out.length - 1]!;
    const next = line[0]!;
    if (!/\s/.test(prev) && !/\s/.test(next) && !CJK.test(prev) && !CJK.test(next)) {
      out += " ";
    }
    out += line;
  }
  return out;
}

export function parseMarkdown(source: string, fallbackTitle: string): ParsedMarkdown {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const { title: frontTitle, bodyStart } = frontmatter(lines);

  let bookTitle: string | null = frontTitle;
  if (!bookTitle) {
    for (const line of lines.slice(bodyStart)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const heading = markdownHeading(line);
      // Only an H1 names the book: a document that opens on a `##` section
      // reads better under its file name than under one section's heading.
      bookTitle = heading?.level === 1 ? heading.inline.text : null;
      break;
    }
  }

  const chapters: ChapterContent[] = [];
  let currentTitle: string | null = null;
  let paragraphs: string[] = [];
  let styles: ParagraphStyle[] = [];
  let pending: string[] = [];
  let fence: { ch: string; len: number } | null = null;

  function flushPending() {
    if (pending.length === 0) return;
    const joined = joinSoftLines(pending);
    pending = [];
    const inline = parseInline(joined);
    if (inline.text) {
      paragraphs.push(inline.text);
      styles.push({
        kind: "p",
        ...(inline.spans.length > 0 ? { spans: inline.spans } : {}),
      });
    }
  }
  const pushStyled = (inline: InlineResult, kind: string, marker?: string) => {
    flushPending();
    if (!inline.text) return;
    paragraphs.push(inline.text);
    styles.push({
      kind,
      ...(marker ? { marker } : {}),
      ...(inline.spans.length > 0 ? { spans: inline.spans } : {}),
    });
  };
  const pushInline = (raw: string, kind: string, marker?: string) => {
    pushStyled(parseInline(raw), kind, marker);
  };
  const pushCode = (line: string) => {
    flushPending();
    if (line.trim() === "") return;
    paragraphs.push(line);
    styles.push({ kind: "code" });
  };
  const finishChapter = () => {
    if (currentTitle === null) return;
    const title = currentTitle;
    currentTitle = null;
    if (paragraphs.length > 0) {
      chapters.push({ idx: chapters.length, title, paragraphs, styles });
    }
    paragraphs = [];
    styles = [];
  };

  for (const raw of lines.slice(bodyStart)) {
    if (fence) {
      if (isClosingFence(raw, fence.ch, fence.len)) {
        fence = null;
      } else {
        pushCode(raw.trimEnd());
      }
      continue;
    }

    const trimmed = raw.trim();
    if (trimmed === "") {
      flushPending();
      continue;
    }

    const open = openingFence(trimmed);
    if (open) {
      flushPending();
      fence = open;
      continue;
    }

    const setext = setextLevel(trimmed);
    if (setext !== null) {
      if (pending.length > 0) {
        const joined = joinSoftLines(pending);
        pending = [];
        const inline = parseInline(joined);
        if (setext === 1) {
          if (currentTitle !== null) finishChapter();
          currentTitle = inline.text;
        } else {
          pushStyled(inline, "h2");
        }
        continue;
      }
      if (setext === 1) continue;
      // A lone `---` is a horizontal rule and is skipped below.
    }

    const heading = markdownHeading(raw);
    if (heading) {
      if (heading.level === 1) {
        if (currentTitle !== null) finishChapter();
        currentTitle = heading.inline.text;
      } else {
        pushStyled(heading.inline, `h${heading.level}`);
      }
      continue;
    }

    if (isHorizontalRule(trimmed)) {
      flushPending();
      continue;
    }

    const cells = tableCells(trimmed);
    if (cells) {
      flushPending();
      if (!isTableSeparator(cells)) {
        let row: InlineResult = EMPTY_INLINE;
        for (const cell of cells) {
          const parsed = parseInline(cell);
          if (!parsed.text) continue;
          if (row.text !== "") row = appendInline(row.text, row.spans, { text: " | ", spans: [] });
          row = appendInline(row.text, row.spans, parsed);
        }
        pushStyled(row, "table");
      }
      continue;
    }

    const quote = stripBlockquote(trimmed);
    if (quote !== null) {
      if (quote !== "") pushInline(quote, "quote");
      continue;
    }

    const item = listItem(trimmed);
    if (item) {
      const task = taskItem(item.marker, item.rest);
      pushInline(task.rest, "list", task.marker);
      continue;
    }

    pending.push(trimmed);
  }

  flushPending();
  if (currentTitle !== null) {
    const title = currentTitle;
    currentTitle = null;
    if (paragraphs.length > 0 || chapters.length === 0) {
      chapters.push({ idx: chapters.length, title, paragraphs, styles });
    }
  } else if (paragraphs.length > 0) {
    chapters.push({
      idx: chapters.length,
      title: frontTitle ?? fallbackTitle,
      paragraphs,
      styles,
    });
  }
  if (chapters.length === 0) {
    chapters.push({ idx: 0, title: fallbackTitle, paragraphs: [""] });
  }
  return { title: bookTitle ?? fallbackTitle, chapters };
}
