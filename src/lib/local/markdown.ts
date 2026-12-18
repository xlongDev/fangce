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
  /** Frontmatter `author` / `authors`, empty when absent. */
  authors: string[];
  /** Frontmatter `description` / `summary`, or `null`. */
  description: string | null;
  /** Frontmatter `language` / `lang`, or `null`. */
  language: string | null;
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

/** Link reference definitions (`[label]: destination`), keyed by the
 *  normalised label (whitespace collapsed, case folded). */
type LinkRefs = Map<string, string>;

const EMPTY_REFS: LinkRefs = new Map();

function normalizeRefLabel(label: string): string {
  return label.trim().split(/\s+/).join(" ").toLowerCase();
}

/** Folds inline Markdown into plain text and formatting spans. */
export function parseInline(text: string, refs: LinkRefs = EMPTY_REFS): InlineResult {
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
      const link = parseLink(rest.slice(1), refs);
      if (link) {
        out = appendInline(out.text, out.spans, parseInline(link.label, refs));
        i += 1 + link.consumed;
      } else {
        push("!");
        i += 1;
      }
      continue;
    }
    if (ch === "[") {
      const link = parseLink(rest, refs);
      if (link) {
        const inner = parseInline(link.label, refs);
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
    if (ch === "=" && rest.startsWith("==")) {
      const after = rest.slice(2);
      if (after === "" || /^\s/.test(after)) {
        push("=");
        i += 1;
      } else {
        const pos = findClosingMarker(after, "==");
        if (pos >= 0) {
          out = appendInline(
            out.text,
            out.spans,
            wrapInline(parseInline(after.slice(0, pos), refs), "mark"),
          );
          i += 2 + pos + 2;
        } else {
          push("=");
          i += 1;
        }
      }
      continue;
    }
    if (ch === "&") {
      const semi = rest.indexOf(";", 1);
      if (semi > 1 && semi <= 11) {
        const entity = rest.slice(1, semi);
        if (/^[A-Za-z0-9#]+$/.test(entity)) {
          const decoded = decodeEntity(entity);
          if (decoded !== null) {
            push(decoded);
            i += semi + 1;
            continue;
          }
        }
      }
      push("&");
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
        out = appendInline(
          out.text,
          out.spans,
          wrapInline(parseInline(after.slice(0, pos), refs), kind),
        );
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

function parseLink(
  s: string,
  refs: LinkRefs,
): { label: string; dest: string; consumed: number } | null {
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
    const reference = rest.slice(1, refEnd);
    const key = normalizeRefLabel(reference.trim() === "" ? label : reference);
    const dest = refs.get(key);
    if (dest === undefined) return null;
    return { label, dest, consumed: close + 1 + refEnd + 1 };
  }
  // Shortcut reference: `[label]` when a definition names it.
  const dest = refs.get(normalizeRefLabel(label));
  if (dest === undefined) return null;
  return { label, dest, consumed: close + 1 };
}

/** Parses a link reference definition line: `[label]: destination "title"`. */
function refDefinition(line: string): { label: string; dest: string } | null {
  const trimmed = line.replace(/^ +/, "");
  if (line.startsWith("\t") || line.length - trimmed.length > 3) return null;
  if (!trimmed.startsWith("[")) return null;
  const close = trimmed.indexOf("]:", 1);
  if (close < 0) return null;
  const label = trimmed.slice(1, close);
  // `[^1]: …` is a footnote definition, not a link reference definition.
  if (label.trim() === "" || label.trimStart().startsWith("^")) return null;
  const after = trimmed.slice(close + 2).trimStart();
  if (after === "") return null;
  let dest: string;
  if (after.startsWith("<")) {
    const end = after.indexOf(">", 1);
    if (end < 0) return null;
    dest = after.slice(1, end);
  } else {
    dest = after.split(/\s+/)[0] ?? "";
  }
  if (dest === "") return null;
  return { label: normalizeRefLabel(label), dest };
}

/** Collects link reference definitions outside code fences, plus the line
 *  indices they occupy so the body pass can skip them. */
function collectReferences(
  lines: string[],
  bodyStart: number,
): { refs: LinkRefs; consumed: Set<number> } {
  const refs: LinkRefs = new Map();
  const consumed = new Set<number>();
  let fence: { ch: string; len: number } | null = null;
  for (let index = bodyStart; index < lines.length; index++) {
    const raw = lines[index]!;
    if (fence) {
      if (isClosingFence(raw, fence.ch, fence.len)) fence = null;
      continue;
    }
    const open = openingFence(raw.trim());
    if (open) {
      fence = open;
      continue;
    }
    const def = refDefinition(raw);
    if (def) {
      if (!refs.has(def.label)) refs.set(def.label, def.dest);
      consumed.add(index);
    }
  }
  return { refs, consumed };
}

/** A standalone `<img src="..." alt="...">` line: the browser build cannot
 *  copy sibling image files, so only its alt text is kept. */
function htmlImage(line: string): { alt: string; src: string } | null {
  const trimmed = line.trim();
  if (!/^<img[\s/>]/i.test(trimmed) || !trimmed.endsWith(">")) return null;
  const attr = (name: string) => {
    const match = new RegExp(
      `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
      "i",
    ).exec(trimmed);
    return match ? (match[1] ?? match[2] ?? match[3] ?? "") : null;
  };
  const src = attr("src");
  if (!src) return null;
  return { alt: attr("alt") ?? "", src };
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: "\u00A0",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  copy: "©",
  reg: "®",
  trade: "™",
  laquo: "«",
  raquo: "»",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  middot: "·",
  times: "×",
  divide: "÷",
};

function decodeEntity(entity: string): string | null {
  const named = NAMED_ENTITIES[entity];
  if (named !== undefined) return named;
  const numeric = /^#(?:x([0-9a-fA-F]+)|([0-9]+))$/.exec(entity);
  if (!numeric) return null;
  const code = numeric[1] !== undefined ? Number.parseInt(numeric[1], 16) : Number(numeric[2]);
  if (!Number.isFinite(code) || code > 0x10ffff) return null;
  return String.fromCodePoint(code);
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

function unquoteFrontmatter(value: string): string {
  return value
    .trim()
    .replace(/^["']|["']$/g, "")
    .trim();
}

function parseFrontmatterList(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed === "") return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map(unquoteFrontmatter)
      .filter((item) => item !== "");
  }
  const single = unquoteFrontmatter(trimmed);
  return single ? [single] : [];
}

function frontmatter(lines: string[]): {
  title: string | null;
  authors: string[];
  description: string | null;
  language: string | null;
  bodyStart: number;
} {
  const empty: {
    title: string | null;
    authors: string[];
    description: string | null;
    language: string | null;
    bodyStart: number;
  } = {
    title: null,
    authors: [],
    description: null,
    language: null,
    bodyStart: 0,
  };
  if ((lines[0] ?? "").trimEnd() !== "---") return empty;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trimEnd();
    if (line === "---" || line === "...") {
      end = i;
      break;
    }
  }
  if (end < 0) return empty;
  const result = { ...empty, authors: [] as string[], bodyStart: end + 1 };
  for (let i = 1; i < end; i++) {
    const line = lines[i]!.trim();
    if (line === "" || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "title") {
      const title = unquoteFrontmatter(value);
      if (title) result.title = stripInline(title);
    } else if (key === "author" || key === "authors") {
      const names = parseFrontmatterList(value);
      // Block list form: `authors:` followed by `- 甲` lines.
      if (names.length === 0) {
        while (i + 1 < end) {
          const next = lines[i + 1]!.trim();
          if (!next.startsWith("- ")) break;
          const item = unquoteFrontmatter(next.slice(2));
          if (item) names.push(item);
          i += 1;
        }
      }
      if (names.length > 0) result.authors = names;
    } else if (key === "description" || key === "summary") {
      const text = unquoteFrontmatter(value);
      if (text) result.description = text;
    } else if (key === "language" || key === "lang") {
      const text = unquoteFrontmatter(value);
      if (text) result.language = text;
    }
  }
  return result;
}

function markdownHeading(
  line: string,
  refs: LinkRefs,
): { level: number; inline: InlineResult } | null {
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
  const inline = parseInline(content, refs);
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

/** The language tag on an opening fence line (` ```rust ` → `rust`). */
function fenceLanguage(line: string): string | null {
  const ch = line[0]!;
  let len = 0;
  while (line[len] === ch) len++;
  const info = line.slice(len).trim();
  const token = (info.split(/\s+/)[0] ?? "").replace(/^\{|\}$/g, "");
  if (token === "" || [...token].length > 24) return null;
  return token;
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

/** Leading indentation width in columns (a tab counts as four). */
function leadingColumns(line: string): number {
  let columns = 0;
  for (const ch of line) {
    if (ch === " ") columns += 1;
    else if (ch === "\t") columns += 4;
    else break;
  }
  return columns;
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
  const {
    title: frontTitle,
    authors: frontAuthors,
    description: frontDescription,
    language: frontLanguage,
    bodyStart,
  } = frontmatter(lines);
  const { refs, consumed } = collectReferences(lines, bodyStart);

  let bookTitle: string | null = frontTitle;
  if (!bookTitle) {
    for (const line of lines.slice(bodyStart)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const heading = markdownHeading(line, refs);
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
  let codeLang: string | null = null;
  let listStack: number[] = [];
  let listIndent: number | null = null;
  const resetList = () => {
    listStack = [];
    listIndent = null;
  };

  function flushPending() {
    if (pending.length === 0) return;
    const joined = joinSoftLines(pending);
    pending = [];
    const inline = parseInline(joined, refs);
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
    pushStyled(parseInline(raw, refs), kind, marker);
  };
  const pushCode = (line: string, lang?: string) => {
    flushPending();
    if (line.trim() === "") return;
    paragraphs.push(line);
    styles.push({ kind: "code", ...(lang ? { lang } : {}) });
  };
  const pushList = (raw: string, marker: string, depth: number) => {
    const inline = parseInline(raw, refs);
    flushPending();
    if (!inline.text) return;
    paragraphs.push(inline.text);
    styles.push({
      kind: "list",
      marker,
      ...(depth > 0 ? { depth } : {}),
      ...(inline.spans.length > 0 ? { spans: inline.spans } : {}),
    });
  };
  /** Folds an indented continuation line into the list item above it. */
  const appendToLastList = (extra: string): boolean => {
    const style = styles[styles.length - 1];
    if (!style || style.kind !== "list") return false;
    const prev = paragraphs[paragraphs.length - 1]!;
    const inline = parseInline(joinSoftLines([prev, extra]), refs);
    if (!inline.text) return true;
    paragraphs[paragraphs.length - 1] = inline.text;
    styles[styles.length - 1] = {
      kind: "list",
      ...(style.marker ? { marker: style.marker } : {}),
      ...(style.depth ? { depth: style.depth } : {}),
      ...(inline.spans.length > 0 ? { spans: inline.spans } : {}),
    };
    return true;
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

  for (let index = bodyStart; index < lines.length; index++) {
    const raw = lines[index]!;
    if (consumed.has(index)) {
      flushPending();
      resetList();
      continue;
    }
    if (fence) {
      if (isClosingFence(raw, fence.ch, fence.len)) {
        fence = null;
        codeLang = null;
      } else {
        const lang = raw.trim() === "" ? undefined : (codeLang ?? undefined);
        if (lang) codeLang = null;
        pushCode(raw.trimEnd(), lang);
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
      codeLang = fenceLanguage(trimmed);
      resetList();
      continue;
    }

    const setext = setextLevel(trimmed);
    if (setext !== null) {
      if (pending.length > 0) {
        const joined = joinSoftLines(pending);
        pending = [];
        const inline = parseInline(joined, refs);
        if (setext === 1) {
          if (currentTitle !== null) finishChapter();
          currentTitle = inline.text;
        } else {
          pushStyled(inline, "h2");
        }
        resetList();
        continue;
      }
      if (setext === 1) continue;
      // A lone `---` is a horizontal rule and is skipped below.
    }

    const heading = markdownHeading(raw, refs);
    if (heading) {
      if (heading.level === 1) {
        if (currentTitle !== null) finishChapter();
        currentTitle = heading.inline.text;
      } else {
        pushStyled(heading.inline, `h${heading.level}`);
      }
      resetList();
      continue;
    }

    if (isHorizontalRule(trimmed)) {
      flushPending();
      resetList();
      continue;
    }

    const htmlImg = htmlImage(trimmed);
    if (htmlImg) {
      if (htmlImg.alt) pushInline(htmlImg.alt, "p");
      resetList();
      continue;
    }

    const cells = tableCells(trimmed);
    if (cells) {
      flushPending();
      if (!isTableSeparator(cells)) {
        // A row immediately above the `---` separator is the header.
        const nextLine = lines[index + 1];
        const nextCells = nextLine === undefined ? null : tableCells(nextLine.trim());
        const isHeader = nextCells !== null && isTableSeparator(nextCells);
        let row: InlineResult = EMPTY_INLINE;
        for (const cell of cells) {
          const parsed = parseInline(cell, refs);
          if (!parsed.text) continue;
          if (row.text !== "") row = appendInline(row.text, row.spans, { text: " | ", spans: [] });
          row = appendInline(row.text, row.spans, parsed);
        }
        pushStyled(row, isHeader ? "table-head" : "table");
      }
      resetList();
      continue;
    }

    const quote = stripBlockquote(trimmed);
    if (quote !== null) {
      if (quote !== "") pushInline(quote, "quote");
      resetList();
      continue;
    }

    const item = listItem(trimmed);
    if (item) {
      const indent = leadingColumns(raw);
      while (listStack.length > 0 && indent < listStack[listStack.length - 1]!) {
        listStack.pop();
      }
      if (listStack.length === 0 || indent > listStack[listStack.length - 1]!) {
        listStack.push(indent);
      }
      const depth = Math.min(listStack.length - 1, 8);
      const task = taskItem(item.marker, item.rest);
      pushList(task.rest, task.marker, depth);
      listIndent = indent;
      continue;
    }

    // An indented line under a list item continues that item.
    if (listIndent !== null && leadingColumns(raw) > listIndent && appendToLastList(trimmed)) {
      continue;
    }

    resetList();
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
  return {
    title: bookTitle ?? fallbackTitle,
    authors: frontAuthors,
    description: frontDescription,
    language: frontLanguage,
    chapters,
  };
}
