//! GFM Markdown → plain-text chapters, via `comrak`.
//!
//! Markdown is rendered by `marked` in the webview (`src/features/markdown`);
//! this module is the backend half: what search, RAG, AI summaries, the graph
//! and notes export read as plain text. It never builds formatting — the old
//! hand-written parser's `styles` are gone — and never puts images into the
//! text: it only collects the references so the importer can copy local files
//! into the book's asset directory (`book_assets`).
//!
//! Chapters split on top-level `#` headings only. Content before the first H1
//! stays in the first chapter; heading-only chapters are dropped. A document
//! with no H1 becomes one chapter named by frontmatter or the file stem.
//!
//! The same rules are mirrored by `src/lib/local/markdown.ts` through marked's
//! lexer; `e2e/fixtures/markdown-corpus/` pins both sides to one expected JSON.

use comrak::nodes::{AstNode, NodeValue};
use comrak::{Arena, Options, parse_document};

use super::RawChapter;

/// One image reference found in the Markdown source (inline, reference or HTML).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkdownImage {
    pub alt: String,
    /// Destination as written in the source: relative path, absolute path or URL.
    pub dest: String,
}

/// Plain-text chapters plus the image references they carry.
#[derive(Debug, Default)]
pub struct Extracted {
    pub chapters: Vec<RawChapter>,
    pub images: Vec<MarkdownImage>,
}

/// Parses `body` (frontmatter already stripped) into chapters and image refs.
pub fn extract(body: &str, fallback_title: &str, frontmatter_title: Option<&str>) -> Extracted {
    let arena = Arena::new();
    let root = parse_document(&arena, body, &options());
    let images = collect_images(root);
    let mut writer = Writer::default();
    let mut footnotes = Vec::new();
    walk_blocks(root, &mut writer, &mut footnotes);
    writer.append_paragraphs(footnotes);
    let chapters = writer.finish(fallback_title, frontmatter_title);
    Extracted { chapters, images }
}

/// The first top-level block's text when it is an H1, for the book title.
pub fn first_h1_title(body: &str) -> Option<String> {
    let arena = Arena::new();
    let root = parse_document(&arena, body, &options());
    let first = root.children().next()?;
    let data = first.data();
    match &data.value {
        NodeValue::Heading(heading) if heading.level == 1 => {
            let title = inline_text(first);
            let title = title.trim();
            (!title.is_empty()).then(|| title.to_string())
        }
        _ => None,
    }
}

fn options() -> Options<'static> {
    let mut options = Options::default();
    options.extension.strikethrough = true;
    options.extension.table = true;
    options.extension.autolink = true;
    options.extension.tasklist = true;
    options.extension.footnotes = true;
    // `$…$` / `$$…$$` math, matching the Pandoc-style rule `math.ts` uses for
    // the rendered view. The block fence form (`$$` on its own lines) keeps
    // blank lines and Markdown syntax literal, like marked-katex-extension.
    options.extension.math_dollars = true;
    options.extension.math_dollars_block = true;
    // Keep definitions where they are written (and keep unreferenced ones),
    // the way marked-footnote emits them as `footnote` tokens in source order.
    options.parse.leave_footnote_definitions = true;
    options
}

#[derive(Default)]
struct Writer {
    chapters: Vec<RawChapter>,
    current_title: Option<String>,
    paragraphs: Vec<String>,
}

impl Writer {
    fn paragraph(&mut self, text: &str) {
        let text = text.trim();
        if !text.is_empty() {
            self.paragraphs.push(text.to_string());
        }
    }

    fn raw_paragraph(&mut self, line: String) {
        self.paragraphs.push(line);
    }

    fn heading(&mut self, level: u8, text: &str) {
        let text = text.trim();
        if level == 1 {
            if !text.is_empty() {
                self.start_chapter(text.to_string());
            }
        } else {
            self.paragraph(text);
        }
    }

    fn start_chapter(&mut self, title: String) {
        if self.current_title.is_some() {
            self.close_chapter(false);
        }
        self.current_title = Some(title);
    }

    fn close_chapter(&mut self, last: bool) {
        let Some(title) = self.current_title.take() else { return };
        let paragraphs = std::mem::take(&mut self.paragraphs);
        if !paragraphs.is_empty() || (last && self.chapters.is_empty()) {
            self.chapters.push(RawChapter { title: Some(title), paragraphs });
        }
    }

    fn append_paragraphs(&mut self, extra: Vec<String>) {
        self.paragraphs.extend(extra);
    }

    fn finish(mut self, fallback_title: &str, frontmatter_title: Option<&str>) -> Vec<RawChapter> {
        if self.current_title.is_some() {
            self.close_chapter(true);
        } else if !self.paragraphs.is_empty() {
            let title = frontmatter_title.unwrap_or(fallback_title).to_string();
            let paragraphs = std::mem::take(&mut self.paragraphs);
            self.chapters.push(RawChapter { title: Some(title), paragraphs });
        }
        if self.chapters.is_empty() {
            self.chapters.push(RawChapter::default());
        }
        self.chapters
    }
}

fn walk_blocks<'a>(node: &'a AstNode<'a>, writer: &mut Writer, footnotes: &mut Vec<String>) {
    for child in node.children() {
        let data = child.data();
        match &data.value {
            NodeValue::Paragraph => {
                let text = inline_text(child);
                writer.paragraph(&text);
            }
            NodeValue::Heading(heading) => {
                let text = inline_text(child);
                writer.heading(heading.level, &text);
            }
            NodeValue::CodeBlock(code) => {
                let body = code.literal.strip_suffix('\n').unwrap_or(&code.literal);
                if !body.is_empty() {
                    for line in body.split('\n') {
                        writer.raw_paragraph(line.strip_suffix('\r').unwrap_or(line).to_string());
                    }
                }
            }
            NodeValue::MathBlock(block) => {
                // Display math is corpus text as its trimmed TeX source — the
                // same string marked's `blockKatex` token carries.
                writer.paragraph(block.literal.trim());
            }
            NodeValue::BlockQuote | NodeValue::List(_) => {
                drop(data);
                walk_blocks(child, writer, footnotes);
            }
            NodeValue::Item(_) | NodeValue::TaskItem(_) => {
                drop(data);
                walk_blocks(child, writer, footnotes);
            }
            NodeValue::Table(_) => {
                for row in child.children() {
                    let mut cells = Vec::new();
                    for cell in row.children() {
                        let text = inline_text(cell);
                        let text = text.trim();
                        if !text.is_empty() {
                            cells.push(text.to_string());
                        }
                    }
                    if !cells.is_empty() {
                        writer.paragraph(&cells.join(" | "));
                    }
                }
            }
            NodeValue::HtmlBlock(html) => {
                let text = html_text(&html.literal);
                writer.paragraph(&text);
            }
            NodeValue::FootnoteDefinition(_) => {
                let mut collected = Vec::new();
                collect_plain_blocks(child, &mut collected);
                footnotes.extend(collected);
            }
            NodeValue::ThematicBreak(_) | NodeValue::FrontMatter(_) => {}
            _ => {
                // Unknown block container: recurse so no text is swallowed.
                drop(data);
                walk_blocks(child, writer, footnotes);
            }
        }
    }
}

/// Paragraph text from blocks inside a footnote definition (no chapter split).
fn collect_plain_blocks<'a>(node: &'a AstNode<'a>, out: &mut Vec<String>) {
    for child in node.children() {
        let data = child.data();
        match &data.value {
            NodeValue::Paragraph | NodeValue::Heading(_) => {
                let text = inline_text(child);
                let text = text.trim();
                if !text.is_empty() {
                    out.push(text.to_string());
                }
            }
            NodeValue::CodeBlock(code) => {
                let body = code.literal.strip_suffix('\n').unwrap_or(&code.literal);
                if !body.is_empty() {
                    for line in body.split('\n') {
                        out.push(line.strip_suffix('\r').unwrap_or(line).to_string());
                    }
                }
            }
            NodeValue::MathBlock(block) => {
                let text = block.literal.trim();
                if !text.is_empty() {
                    out.push(text.to_string());
                }
            }
            NodeValue::Table(_) => {
                for row in child.children() {
                    let mut cells = Vec::new();
                    for cell in row.children() {
                        let text = inline_text(cell);
                        let text = text.trim();
                        if !text.is_empty() {
                            cells.push(text.to_string());
                        }
                    }
                    if !cells.is_empty() {
                        out.push(cells.join(" | "));
                    }
                }
            }
            NodeValue::HtmlBlock(html) => {
                let text = html_text(&html.literal);
                let text = text.trim();
                if !text.is_empty() {
                    out.push(text.to_string());
                }
            }
            _ => {
                drop(data);
                collect_plain_blocks(child, out);
            }
        }
    }
}

#[derive(Default)]
struct InlineBuffer {
    out: String,
    pending_break: bool,
}

impl InlineBuffer {
    fn push_text(&mut self, text: &str) {
        for (index, part) in text.split('\n').enumerate() {
            if index > 0 {
                self.break_line();
            }
            let part = part.strip_suffix('\r').unwrap_or(part);
            self.push_segment(part);
        }
    }

    fn push_segment(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.pending_break {
            let first = text.chars().next();
            let previous = self.out.chars().last();
            if let (Some(previous), Some(first)) = (previous, first)
                && !previous.is_whitespace()
                && !first.is_whitespace()
                && !is_cjk(previous)
                && !is_cjk(first)
            {
                self.out.push(' ');
            }
            self.pending_break = false;
        }
        self.out.push_str(text);
    }

    fn break_line(&mut self) {
        if !self.out.is_empty() {
            self.pending_break = true;
        }
    }

    fn finish(self) -> String {
        self.out
    }
}

fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x2E80..=0x9FFF | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF | 0x20000..=0x2FA1F
    )
}

/// Concatenated plain text of a block/inline node's children.
fn inline_text<'a>(node: &'a AstNode<'a>) -> String {
    let mut buffer = InlineBuffer::default();
    for child in node.children() {
        walk_inline(child, &mut buffer);
    }
    buffer.finish()
}

fn walk_inline<'a>(node: &'a AstNode<'a>, buffer: &mut InlineBuffer) {
    let data = node.data();
    match &data.value {
        NodeValue::Text(text) => buffer.push_text(text),
        NodeValue::Code(code) => buffer.push_segment(&code.literal),
        NodeValue::Math(math) => buffer.push_segment(math.literal.trim()),
        NodeValue::SoftBreak | NodeValue::LineBreak => buffer.break_line(),
        NodeValue::FootnoteReference(reference) => {
            buffer.push_segment(&format!("[{}]", reference.ix));
        }
        NodeValue::HtmlInline(_) | NodeValue::Image(_) => {}
        _ => {
            drop(data);
            for child in node.children() {
                walk_inline(child, buffer);
            }
        }
    }
}

/// All image references in document order: Markdown images, then `<img>` tags
/// inside inline/block HTML (comrak splits those out of the text nodes).
fn collect_images<'a>(root: &'a AstNode<'a>) -> Vec<MarkdownImage> {
    let mut out = Vec::new();
    for node in root.descendants() {
        let data = node.data();
        match &data.value {
            NodeValue::Image(link) => {
                let alt = inline_text(node);
                out.push(MarkdownImage { alt: alt.trim().to_string(), dest: link.url.clone() });
            }
            NodeValue::HtmlInline(raw) => scan_html_images(raw, &mut out),
            NodeValue::HtmlBlock(html) => scan_html_images(&html.literal, &mut out),
            _ => {}
        }
    }
    out
}

fn scan_html_images(html: &str, out: &mut Vec<MarkdownImage>) {
    let lower = html.to_ascii_lowercase();
    let mut cursor = 0;
    while let Some(relative) = lower[cursor..].find("<img") {
        let start = cursor + relative;
        let after = start + 4;
        let boundary = html
            .as_bytes()
            .get(after)
            .is_some_and(|byte| byte.is_ascii_whitespace() || *byte == b'/' || *byte == b'>');
        if !boundary {
            cursor = after;
            continue;
        }
        let Some(end_rel) = html[after..].find('>') else { break };
        let end = after + end_rel;
        let attrs = &html[after..end];
        if let Some(src) = html_attribute(attrs, "src")
            && !src.trim().is_empty()
        {
            let alt = html_attribute(attrs, "alt").unwrap_or_default();
            out.push(MarkdownImage { alt: alt.trim().to_string(), dest: src });
        }
        cursor = end + 1;
    }
}

/// Reads `name="value"`, `name='value'` or `name=value` out of an HTML tag's
/// attribute text. Attribute names match whole words so `data-src` is not
/// mistaken for `src`.
fn html_attribute(attrs: &str, name: &str) -> Option<String> {
    let bytes = attrs.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && !bytes[i].is_ascii_alphabetic() {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-') {
            i += 1;
        }
        if start == i {
            continue;
        }
        let key = &attrs[start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        let value = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let quote = bytes[i];
            i += 1;
            let value_start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let value = &attrs[value_start..i];
            i = (i + 1).min(bytes.len());
            value.to_string()
        } else {
            let value_start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                i += 1;
            }
            attrs[value_start..i].to_string()
        };
        if key.eq_ignore_ascii_case(name) {
            return Some(value);
        }
    }
    None
}

/// Visible text of an HTML block: tags stripped, script/style contents dropped,
/// entities decoded, whitespace collapsed. Mirrors the browser's DOMParser.
fn html_text(raw: &str) -> String {
    let mut text = String::new();
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            let start = i;
            while i < bytes.len() && bytes[i] != b'<' {
                i += 1;
            }
            text.push_str(&raw[start..i]);
            continue;
        }
        if raw[i..].starts_with("<!--") {
            i = raw[i + 4..].find("-->").map_or(bytes.len(), |end| i + 4 + end + 3);
            continue;
        }
        let Some(end_rel) = raw[i..].find('>') else {
            break;
        };
        let tag_end = i + end_rel;
        let inner = &raw[i + 1..tag_end];
        let name: String = inner
            .trim_start_matches('/')
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
            .to_ascii_lowercase();
        i = tag_end + 1;
        if matches!(name.as_str(), "script" | "style") && !inner.starts_with('/') {
            let close = format!("</{name}");
            let lower = raw[i..].to_ascii_lowercase();
            if let Some(found) = lower.find(&close) {
                let after = i + found + close.len();
                i = raw[after..].find('>').map_or(bytes.len(), |end| after + end + 1);
            } else {
                i = bytes.len();
            }
        }
    }
    let decoded = decode_entities(&text);
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn decode_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let Some(semi) = after.find(';').filter(|semi| *semi <= 10) else {
            out.push('&');
            rest = after;
            continue;
        };
        let entity = &after[..semi];
        if let Some(decoded) = decode_entity(entity) {
            out.push(decoded);
            rest = &after[semi + 1..];
        } else {
            out.push('&');
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn decode_entity(entity: &str) -> Option<char> {
    let named = match entity {
        "nbsp" => Some('\u{00A0}'),
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        _ => None,
    };
    if named.is_some() {
        return named;
    }
    let code = entity.strip_prefix('#')?;
    let value = if let Some(hex) = code.strip_prefix('x').or_else(|| code.strip_prefix('X')) {
        u32::from_str_radix(hex, 16).ok()?
    } else {
        code.parse::<u32>().ok()?
    };
    char::from_u32(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn corpus_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../e2e/fixtures/markdown-corpus")
    }

    #[test]
    fn shared_corpus_matches_expected_text_and_images() {
        let dir = corpus_dir();
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .expect("corpus dir")
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.ends_with(".md"))
            .collect();
        names.sort();
        assert!(!names.is_empty(), "corpus must ship fixtures");

        for name in names {
            let path = dir.join(&name);
            let body = std::fs::read_to_string(&path).expect("read md");
            let stem = name.strip_suffix(".md").unwrap_or(&name);
            // Frontmatter is stripped by the plain.rs adapter; mirror that here.
            let (front, body) = split_frontmatter(&body);
            let extracted = extract(&body, stem, front.as_deref());
            let expected_path = dir.join(format!("{stem}.json"));
            let expected = std::fs::read_to_string(&expected_path)
                .unwrap_or_else(|_| panic!("missing expected {expected_path:?}"));
            let expected: serde_json::Value =
                serde_json::from_str(&expected).expect("expected json");
            let actual = serde_json::json!({
                "chapters": extracted.chapters.iter().map(|chapter| serde_json::json!({
                    "title": chapter.title,
                    "paragraphs": chapter.paragraphs,
                })).collect::<Vec<_>>(),
                "images": extracted.images.iter().map(|image| serde_json::json!({
                    "alt": image.alt,
                    "dest": image.dest,
                })).collect::<Vec<_>>(),
            });
            assert_eq!(actual, expected, "corpus fixture {name} disagrees with comrak");
        }
    }

    fn split_frontmatter(text: &str) -> (Option<String>, String) {
        let mut lines = text.lines();
        if lines.next().map(str::trim_end) != Some("---") {
            return (None, text.to_string());
        }
        let rest: Vec<&str> = lines.collect();
        let Some(end) = rest.iter().position(|line| matches!(line.trim_end(), "---" | "..."))
        else {
            return (None, text.to_string());
        };
        let title = rest[..end].iter().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim()
                .eq_ignore_ascii_case("title")
                .then(|| value.trim().trim_matches(|c| c == '"' || c == '\'').to_string())
        });
        (title, rest[end + 1..].join("\n"))
    }
}
