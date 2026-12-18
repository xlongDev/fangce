//! Plain text and Markdown metadata and chapter splitting.
//!
//! There is no embedded metadata in these formats, so the file name is the
//! source of truth. Markdown gets two extra courtesies: a `title` in YAML
//! frontmatter and an ATX heading on the first line both beat a file name like
//! `chapter-01`.
//!
//! Markdown is normalised here, at import time. The prose reader stores plain
//! text paragraphs and paints them as body text, so syntax is folded into
//! readable lines — emphasis markers stripped, lists turned into list items,
//! tables flattened, code fences kept verbatim — instead of putting `**` and
//! `| --- |` on the page, into search snippets and into read-aloud. Formatting
//! itself is not thrown away: block kinds (`h2`, `quote`, `code`, `list`,
//! `table`) and inline spans (`strong`, `em`, `code`, `strike`, `link`) ride
//! alongside the plain text in `RawChapter::styles`, measured in UTF-16
//! offsets, so the reader can paint Markdown without changing the text that
//! annotations, search and TTS address.
//!
//! Chapters split on level-one headings (`#`) only. `##` and below are
//! sections inside a chapter, not chapters of their own: splitting every
//! heading turned a 5,000-character article into 17 one-screen chapters, which
//! left 滚动排版 with nothing to scroll (and blank chapters for headings with
//! no body). Plain text splits on "第N章"-style chapter markers; when neither
//! yields a break, the whole file becomes a single chapter.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;

use encoding_rs::GB18030;
use sha2::{Digest, Sha256};

use super::{
    BookFormat, BookMetadata, IMAGE_PARAGRAPH_PREFIX, InlineSpan, ParagraphStyle, RawChapter,
};
use crate::error::{AppError, AppResult};

/// Link reference definitions (`[label]: destination`), keyed by the
/// normalised label (whitespace collapsed, case folded).
type LinkRefs = HashMap<String, String>;

fn normalize_ref_label(label: &str) -> String {
    label.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// How much of the file to scan for a Markdown heading.
const HEADING_SCAN_BYTES: u64 = 8 * 1024;

/// A chapter marker line longer than this is prose, not a heading.
const MAX_HEADING_CHARS: usize = 60;

pub fn read_metadata(path: &Path, format: BookFormat) -> AppResult<BookMetadata> {
    if format == BookFormat::Markdown {
        let (title, front) = markdown_head(path);
        return Ok(BookMetadata {
            title: title.unwrap_or_else(|| title_from_stem(path)),
            description: front.description,
            language: front.language,
            authors: front.authors,
            ..BookMetadata::default()
        });
    }
    Ok(BookMetadata { title: title_from_stem(path), ..BookMetadata::default() })
}

/// Splits a plain text or Markdown file into chapters.
pub fn read_chapters(path: &Path, format: BookFormat) -> AppResult<Vec<RawChapter>> {
    // Decoded with the same UTF-8 → GB18030 fallback the browser importer uses:
    // `BufRead::lines()` yielded `Err` on the first invalid UTF-8 byte and the
    // old `unwrap_or_default()` turned every line of a GB18030 file into an
    // empty string — the book imported blank.
    let bytes = std::fs::read(path)?;
    let decoded = decode_text(&bytes);
    let text = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    let chapters = match format {
        BookFormat::Markdown => markdown_chapters(text, &title_from_stem(path)),
        BookFormat::Text => text_chapters(text),
        BookFormat::Epub
        | BookFormat::Pdf
        | BookFormat::Mobi
        | BookFormat::Azw
        | BookFormat::Azw3
        | BookFormat::Prc
        | BookFormat::Fb2
        | BookFormat::Cbz => unreachable!("只有纯文本与 Markdown 走这条分章路径"),
    };
    Ok(chapters)
}

/// Decodes text bytes the way `src/lib/local/import.ts::decodeText` does: UTF-8
/// when it fits, GB18030 when the result is littered with replacement
/// characters. Chinese `.txt` / `.md` files are as often GBK as UTF-8.
fn decode_text(bytes: &[u8]) -> String {
    let utf8 = String::from_utf8_lossy(bytes);
    let broken = utf8.chars().filter(|c| *c == '\u{FFFD}').count();
    if broken < 2.max(utf8.chars().count() / 2000) {
        return utf8.into_owned();
    }
    GB18030.decode(bytes).0.into_owned()
}

fn text_chapters(text: &str) -> Vec<RawChapter> {
    let mut chapters: Vec<RawChapter> = Vec::new();
    let mut current = RawChapter::default();

    for line in text.lines() {
        let trimmed = line.trim();

        // A heading line opens a new chapter; everything before it already sits
        // in `current`.
        if let Some(title) = text_heading(trimmed) {
            if !current.paragraphs.is_empty() || current.title.is_some() {
                chapters.push(std::mem::take(&mut current));
            }
            current.title = Some(title);
            continue;
        }

        if trimmed.is_empty() {
            continue;
        }

        current.paragraphs.push(trimmed.to_string());
    }

    if !current.paragraphs.is_empty() || current.title.is_some() {
        chapters.push(current);
    }

    // A file with no headings at all still reads as one chapter.
    if chapters.is_empty() {
        return vec![RawChapter::default()];
    }
    chapters
}

/// The plain text of one inline run plus the formatting spans over it.
#[derive(Debug, Default)]
struct InlineResult {
    text: String,
    spans: Vec<InlineSpan>,
}

/// Accumulates inline text while tracking UTF-16 offsets (what JavaScript
/// `String#slice` and annotation offsets use).
#[derive(Debug, Default)]
struct InlineBuild {
    text: String,
    utf16_len: usize,
    spans: Vec<InlineSpan>,
}

impl InlineBuild {
    fn push_char(&mut self, c: char) {
        self.text.push(c);
        self.utf16_len += c.len_utf16();
    }

    fn push_str(&mut self, s: &str) {
        self.text.push_str(s);
        self.utf16_len += s.encode_utf16().count();
    }

    fn append(&mut self, inline: InlineResult) {
        let base = self.utf16_len;
        self.text.push_str(&inline.text);
        self.utf16_len += inline.text.encode_utf16().count();
        for mut span in inline.spans {
            span.start += base;
            span.end += base;
            self.spans.push(span);
        }
    }

    fn wrap(&mut self, inner: InlineResult, kind: &str, href: Option<String>) {
        let start = self.utf16_len;
        self.append(inner);
        let end = self.utf16_len;
        if end > start {
            self.spans.push(InlineSpan { start, end, kind: kind.to_string(), href });
        }
    }

    fn finish(self) -> InlineResult {
        InlineResult { text: self.text, spans: self.spans }
    }
}

/// Folds inline Markdown into plain text and formatting spans.
///
/// Strips emphasis (`**`, `__`, `*`, `_`, `~~`), code spans, link/image
/// destinations (keeping their visible text / alt text), autolink brackets and
/// simple HTML tags, and honours backslash escapes. Unterminated markers stay
/// literal, so a stray `*` in prose never swallows the rest of the line.
fn parse_inline(text: &str, refs: &LinkRefs) -> InlineResult {
    let mut out = InlineBuild::default();
    let mut i = 0;
    while i < text.len() {
        let rest = &text[i..];
        let Some(ch) = rest.chars().next() else { break };
        match ch {
            '\\' => {
                let mut chars = rest.chars();
                chars.next();
                if let Some(next) = chars.next()
                    && next.is_ascii_punctuation()
                {
                    out.push_char(next);
                    i += 1 + next.len_utf8();
                    continue;
                }
                out.push_char('\\');
                i += 1;
            }
            '!' if rest.starts_with("![") => {
                if let Some((label, _dest, consumed)) = parse_link(&rest[1..], refs) {
                    out.append(parse_inline(&label, refs));
                    i += 1 + consumed;
                } else {
                    out.push_char('!');
                    i += 1;
                }
            }
            '[' => {
                if let Some((label, dest, consumed)) = parse_link(rest, refs) {
                    let inner = parse_inline(&label, refs);
                    match sanitize_href(&dest) {
                        Some(href) => out.wrap(inner, "link", Some(href)),
                        None => out.append(inner),
                    }
                    i += consumed;
                } else {
                    out.push_char('[');
                    i += 1;
                }
            }
            '`' => {
                let ticks = rest.bytes().take_while(|byte| *byte == b'`').count();
                let marker = &rest[..ticks];
                if let Some(pos) = rest[ticks..].find(marker) {
                    let code = rest[ticks..ticks + pos].trim();
                    out.wrap(
                        InlineResult { text: code.to_string(), spans: Vec::new() },
                        "code",
                        None,
                    );
                    i += ticks + pos + ticks;
                } else {
                    out.push_str(marker);
                    i += ticks;
                }
            }
            '<' => {
                if let Some(end) = rest.find('>') {
                    let inner = &rest[1..end];
                    if inner.starts_with("http://")
                        || inner.starts_with("https://")
                        || inner.starts_with("mailto:")
                    {
                        let display = inner.strip_prefix("mailto:").unwrap_or(inner);
                        let href = inner.to_string();
                        out.wrap(
                            InlineResult { text: display.to_string(), spans: Vec::new() },
                            "link",
                            Some(href),
                        );
                        i += end + 1;
                        continue;
                    }
                    if looks_like_html_tag(inner) {
                        i += end + 1;
                        continue;
                    }
                }
                out.push_char('<');
                i += 1;
            }
            '=' if rest.starts_with("==") => {
                let after = &rest[2..];
                if after.is_empty() || after.chars().next().is_some_and(char::is_whitespace) {
                    out.push_char('=');
                    i += 1;
                } else if let Some(pos) = find_closing_marker(after, "==") {
                    let inner = parse_inline(&after[..pos], refs);
                    out.wrap(inner, "mark", None);
                    i += 2 + pos + 2;
                } else {
                    out.push_char('=');
                    i += 1;
                }
            }
            '&' => {
                if let Some(semi) = rest[1..].find(';')
                    && semi <= 10
                    && rest[1..1 + semi].is_ascii()
                    && let Some(decoded) = decode_entity(&rest[1..1 + semi])
                {
                    out.push_char(decoded);
                    i += semi + 2;
                    continue;
                }
                out.push_char('&');
                i += 1;
            }
            '*' | '_' | '~' => {
                let double = match ch {
                    '*' => rest.starts_with("**"),
                    '_' => rest.starts_with("__"),
                    '~' => rest.starts_with("~~"),
                    _ => false,
                };
                if ch == '~' && !double {
                    out.push_char('~');
                    i += 1;
                    continue;
                }
                let marker = match (ch, double) {
                    ('*', true) => "**",
                    ('_', true) => "__",
                    ('~', true) => "~~",
                    ('*', false) => "*",
                    _ => "_",
                };
                if ch == '_'
                    && !double
                    && text[..i].chars().last().is_some_and(|prev| prev.is_alphanumeric())
                {
                    out.push_char('_');
                    i += 1;
                    continue;
                }
                let after = &rest[marker.len()..];
                if after.is_empty() || after.chars().next().is_some_and(char::is_whitespace) {
                    out.push_char(ch);
                    i += ch.len_utf8();
                    continue;
                }
                if let Some(pos) = find_closing_marker(after, marker) {
                    let inner = parse_inline(&after[..pos], refs);
                    let kind = match (ch, double) {
                        ('~', true) => "strike",
                        (_, true) => "strong",
                        _ => "em",
                    };
                    out.wrap(inner, kind, None);
                    i += marker.len() + pos + marker.len();
                } else {
                    out.push_char(ch);
                    i += ch.len_utf8();
                }
            }
            _ => {
                out.push_char(ch);
                i += ch.len_utf8();
            }
        }
    }
    out.finish()
}

/// Inline syntax folded to plain text only (headings, book titles).
fn strip_inline(text: &str) -> String {
    parse_inline(text, &LinkRefs::new()).text
}

/// A standalone HTML `<img src="..." alt="...">` line. Markdown files exported
/// from editors occasionally use the tag instead of `![alt](src)`; only the
/// two attributes the reader needs are extracted.
fn html_image(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    if trimmed.len() < 5 || !trimmed.starts_with('<') || !trimmed.ends_with('>') {
        return None;
    }
    let inner = &trimmed[1..trimmed.len() - 1];
    let tag_end = inner.find(|c: char| c.is_whitespace() || c == '/').unwrap_or(inner.len());
    if !inner[..tag_end].eq_ignore_ascii_case("img") {
        return None;
    }
    let attrs = &inner[tag_end..];
    let src = html_attribute(attrs, "src")?;
    let alt = html_attribute(attrs, "alt").unwrap_or_default();
    (!src.is_empty()).then_some((alt, src))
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

/// A line that is exactly one Markdown image: `![alt](destination)` or a
/// reference image `![alt][ref]`.
fn standalone_image(line: &str, refs: &LinkRefs) -> Option<(String, String)> {
    let trimmed = line.trim();
    if !trimmed.starts_with("![") {
        return None;
    }
    let (label, dest, consumed) = parse_link(&trimmed[1..], refs)?;
    if 1 + consumed != trimmed.len() {
        return None;
    }
    Some((parse_inline(&label, refs).text, dest))
}

/// Extensions the reader can paint as a book image asset.
fn image_extension(path: &str) -> Option<&'static str> {
    let ext = path.rsplit_once('.')?.1.to_ascii_lowercase();
    ["png", "jpg", "jpeg", "gif", "webp", "svg"].into_iter().find(|known| *known == ext)
}

/// Normalises a relative Markdown image path: percent-decoded, `/` separators,
/// `.`/`..` folded. Anything that escapes the document's directory (or looks
/// absolute) is rejected.
fn normalize_relative_path(raw: &str) -> Option<String> {
    let decoded = super::percent_decode(raw.trim()).replace('\\', "/");
    if decoded.starts_with('/') {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for segment in decoded.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join("/");
    // A colon is either a URL scheme (`https:`, `data:`) or a Windows drive.
    if joined.contains(':') {
        return None;
    }
    Some(joined)
}

/// Local image path a Markdown image target names, or `None` when the target
/// is remote or not a supported image type. Absolute paths (`/Users/...`) are
/// kept as-is here and turned into portable book assets at import time.
fn local_image_path(dest: &str) -> Option<String> {
    let trimmed = dest.trim();
    if trimmed.starts_with('/') && !trimmed.starts_with("//") {
        let path = super::percent_decode(trimmed);
        image_extension(&path)?;
        return Some(path);
    }
    let path = normalize_relative_path(dest)?;
    image_extension(&path)?;
    Some(path)
}

/// Safe, portable asset path for an image referenced by absolute path. The
/// chapter stores this instead of `/Users/...`, so packs and backups carry the
/// copied image without leaking or depending on the exporter's filesystem.
fn external_asset_rel(abs: &str) -> Option<String> {
    let ext = image_extension(abs)?;
    let digest = Sha256::digest(abs.as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    Some(format!("external/{hex}.{ext}"))
}

/// Deterministic asset file name for one relative image path. Re-extraction
/// can compute it again without a mapping table.
pub(crate) fn asset_key(rel: &str) -> Option<String> {
    let ext = image_extension(rel)?;
    let digest = Sha256::digest(rel.as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    Some(format!("{hex}.{ext}"))
}

/// Whether `rel` is a clean relative asset path a book pack may write back to
/// disk: no absolute root, no drive/URL colon, no `.`/`..` segment and no
/// backslash separator.
pub(crate) fn is_safe_asset_path(rel: &str) -> bool {
    !rel.is_empty()
        && !rel.starts_with('/')
        && !rel.contains('\\')
        && !rel.contains(':')
        && rel.split('/').all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

/// Copies every local image referenced by a Markdown chapter set into
/// `assets_dir`, keyed by the relative path stored in the paragraph. Images
/// that cannot be read (missing, outside the source directory, too large) fall
/// back to their alt text so the chapter never points at nothing.
pub fn copy_markdown_assets(
    chapters: &mut [RawChapter],
    source: &Path,
    assets_dir: &Path,
) -> AppResult<usize> {
    let Some(root) = source.parent().and_then(|dir| dir.canonicalize().ok()) else {
        return Ok(0);
    };
    let mut copied = 0usize;
    for chapter in chapters.iter_mut() {
        for index in 0..chapter.paragraphs.len() {
            let Some(rel) =
                chapter.paragraphs[index].strip_prefix(IMAGE_PARAGRAPH_PREFIX).map(str::to_string)
            else {
                continue;
            };
            let absolute = Path::new(&rel).is_absolute();
            let stored = if absolute { external_asset_rel(&rel) } else { Some(rel.clone()) };
            let ok = stored.as_deref().is_some_and(|stored| {
                asset_key(stored).is_some_and(|key| {
                    // Re-extraction of a book already in the library runs with
                    // the copied source file, whose folder no longer holds the
                    // original sibling images — an asset already present is
                    // proof the image was copied and stays valid.
                    if assets_dir.join(&key).is_file() {
                        return true;
                    }
                    if absolute {
                        copy_absolute_asset(Path::new(&rel), assets_dir, &key).is_ok()
                    } else {
                        copy_one_asset(&root, &rel, assets_dir, &key).is_ok()
                    }
                })
            });
            if ok {
                // Rewrite an absolute reference to the portable asset path so
                // the chapter, pack and backup never point outside the library.
                if let Some(stored) = stored {
                    chapter.paragraphs[index] = format!("{IMAGE_PARAGRAPH_PREFIX}{stored}");
                }
                copied += 1;
            } else {
                let alt = chapter
                    .styles
                    .get(index)
                    .and_then(|style| style.alt.clone())
                    .unwrap_or_default();
                chapter.paragraphs[index] = alt;
                if let Some(style) = chapter.styles.get_mut(index) {
                    *style = ParagraphStyle { kind: "p".to_string(), ..Default::default() };
                }
            }
        }
    }
    Ok(copied)
}

fn copy_one_asset(root: &Path, rel: &str, assets_dir: &Path, key: &str) -> std::io::Result<()> {
    let canonical = root.join(rel).canonicalize()?;
    if !canonical.starts_with(root) || !canonical.is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "outside source"));
    }
    copy_asset_file(&canonical, assets_dir, key)
}

/// Copies an image the document referenced by absolute path. There is no
/// document folder to confine it to — the path is the reader's own, the same
/// way Typora resolves it — but it must still be a regular image file within
/// the asset size limit.
fn copy_absolute_asset(source: &Path, assets_dir: &Path, key: &str) -> std::io::Result<()> {
    let canonical = source.canonicalize()?;
    if !canonical.is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a file"));
    }
    copy_asset_file(&canonical, assets_dir, key)
}

fn copy_asset_file(canonical: &Path, assets_dir: &Path, key: &str) -> std::io::Result<()> {
    let meta = std::fs::metadata(canonical)?;
    if meta.len() > super::MAX_ASSET_BYTES {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "image too large"));
    }
    std::fs::create_dir_all(assets_dir)?;
    std::fs::copy(canonical, assets_dir.join(key))?;
    Ok(())
}

/// Reads one Markdown image asset previously copied by [`copy_markdown_assets`].
pub fn read_markdown_asset(assets_dir: &Path, rel: &str) -> AppResult<Vec<u8>> {
    let normalized =
        normalize_relative_path(rel).ok_or_else(|| AppError::Parse("非法的图片路径".into()))?;
    let key = asset_key(&normalized).ok_or_else(|| AppError::Parse("不支持的图片格式".into()))?;
    let path = assets_dir.join(key);
    let meta = std::fs::metadata(&path)
        .map_err(|_| AppError::NotFound(format!("图片资源不存在：{rel}")))?;
    if meta.len() > super::MAX_ASSET_BYTES {
        return Err(AppError::Parse("图片文件过大".into()));
    }
    Ok(std::fs::read(path)?)
}

/// Stored asset path a Markdown image `src` names: relative paths stay inside
/// the document folder, absolute ones map to `external/<sha256>.<ext>`.
pub(crate) fn markdown_asset_rel(dest: &str) -> Option<String> {
    let rel = local_image_path(dest)?;
    if rel.starts_with('/') { external_asset_rel(&rel) } else { Some(rel) }
}

/// Reads one Markdown image by the `src` the rendered HTML carries, using the
/// same portable asset path `copy_markdown_assets` wrote it under.
pub fn read_markdown_image(assets_dir: &Path, src: &str) -> AppResult<Vec<u8>> {
    let rel = markdown_asset_rel(src).ok_or_else(|| AppError::Parse("不支持的图片路径".into()))?;
    read_markdown_asset(assets_dir, &rel)
}

/// Decodes the HTML entities that show up in Markdown prose: the common named
/// ones plus decimal/hex numeric references. Unknown names stay literal.
fn decode_entity(entity: &str) -> Option<char> {
    let named = match entity {
        "nbsp" => Some('\u{00A0}'),
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "hellip" => Some('…'),
        "mdash" => Some('—'),
        "ndash" => Some('–'),
        "copy" => Some('©'),
        "reg" => Some('®'),
        "trade" => Some('™'),
        "laquo" => Some('«'),
        "raquo" => Some('»'),
        "ldquo" => Some('“'),
        "rdquo" => Some('”'),
        "lsquo" => Some('‘'),
        "rsquo" => Some('’'),
        "middot" => Some('·'),
        "times" => Some('×'),
        "divide" => Some('÷'),
        _ => None,
    };
    if named.is_some() {
        return named;
    }
    let code = entity
        .strip_prefix("#x")
        .or_else(|| entity.strip_prefix("#X"))
        .and_then(|hex| u32::from_str_radix(hex, 16).ok())
        .or_else(|| entity.strip_prefix('#').and_then(|dec| dec.parse::<u32>().ok()))?;
    char::from_u32(code)
}

/// Parses `[label](destination)` / `[label][ref]` / `[label][]` / `[label]`
/// starting at `s[0] == '['`. Returns the label, destination and how many
/// bytes the whole link spans. Reference links resolve through `refs`;
/// an undefined reference is not a link at all, so its brackets stay literal.
fn parse_link(s: &str, refs: &LinkRefs) -> Option<(String, String, usize)> {
    if !s.starts_with('[') {
        return None;
    }
    let close = s[1..].find(']')? + 1;
    let label = s[1..close].to_string();
    let rest = &s[close + 1..];
    if rest.starts_with('(') {
        let mut depth = 0usize;
        let mut end = None;
        for (offset, ch) in rest.char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        end = Some(offset);
                        break;
                    }
                }
                _ => {}
            }
        }
        let end = end?;
        let destination = rest[1..end].trim();
        // Drop an optional title: `[a](url "title")` → `url`.
        let destination = if destination.starts_with('<') {
            destination
                .strip_prefix('<')
                .and_then(|value| value.split('>').next())
                .unwrap_or(destination)
                .to_string()
        } else {
            destination.split_whitespace().next().unwrap_or("").to_string()
        };
        return Some((label, destination, close + 1 + end + 1));
    }
    if let Some(rest) = rest.strip_prefix('[') {
        let ref_end = rest.find(']')?;
        let reference = &rest[..ref_end];
        let key = normalize_ref_label(if reference.trim().is_empty() { &label } else { reference });
        let dest = refs.get(&key)?.clone();
        return Some((label, dest, close + 1 + ref_end + 2));
    }
    // Shortcut reference: `[label]` when a definition names it. A `(` or `[`
    // right after the bracket is an inline link or a broken reference instead.
    let key = normalize_ref_label(&label);
    let dest = refs.get(&key)?.clone();
    Some((label, dest, close + 1))
}

/// Parses a link reference definition line: `[label]: destination "title"`.
/// Returns the normalised label and the destination. Titles are dropped:
/// nothing in the reader paints link tooltips.
fn ref_definition(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim_start_matches(' ');
    if line.starts_with('\t') || line.len() - trimmed.len() > 3 {
        return None;
    }
    let rest = trimmed.strip_prefix('[')?;
    let close = rest.find("]:")?;
    let label = &rest[..close];
    // `[^1]: …` is a footnote definition, not a link reference definition;
    // swallowing it would silently drop the note's text from the book.
    if label.trim().is_empty() || label.trim_start().starts_with('^') {
        return None;
    }
    let after = rest[close + 2..].trim_start();
    if after.is_empty() {
        return None;
    }
    let dest = if let Some(angled) = after.strip_prefix('<') {
        angled.split('>').next()?.to_string()
    } else {
        after.split_whitespace().next()?.to_string()
    };
    if dest.is_empty() {
        return None;
    }
    Some((normalize_ref_label(label), dest))
}

/// Collects link reference definitions outside code fences, plus the line
/// indices they occupy so the body pass can skip them.
fn collect_references(lines: &[&str], body_start: usize) -> (LinkRefs, HashSet<usize>) {
    let mut refs = LinkRefs::new();
    let mut consumed = HashSet::new();
    let mut fence: Option<(char, usize)> = None;
    for (index, raw) in lines.iter().enumerate().skip(body_start) {
        let trimmed = raw.trim();
        if let Some((ch, len)) = fence {
            if is_closing_fence(raw, ch, len) {
                fence = None;
            }
            continue;
        }
        if let Some(open) = opening_fence(trimmed) {
            fence = Some(open);
            continue;
        }
        if let Some((label, dest)) = ref_definition(raw) {
            // The first definition for a label wins, as CommonMark says.
            refs.entry(label).or_insert(dest);
            consumed.insert(index);
        }
    }
    (refs, consumed)
}

/// Only http(s) and mailto links are kept; a `javascript:` or `file:` target
/// in an imported document never becomes a clickable anchor.
fn sanitize_href(dest: &str) -> Option<String> {
    let trimmed = dest.trim();
    let lower = trimmed.to_ascii_lowercase();
    (lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:"))
        .then(|| trimmed.to_string())
}

fn find_closing_marker(haystack: &str, marker: &str) -> Option<usize> {
    let mut from = 0;
    while let Some(rel) = haystack[from..].find(marker) {
        let pos = from + rel;
        let before_ok = haystack[..pos].chars().last().is_some_and(|c| !c.is_whitespace());
        let after = &haystack[pos + marker.len()..];
        // A single `*` must not close on the first half of a `**`.
        let after_ok = marker.len() > 1 || !after.starts_with(marker);
        if before_ok && after_ok {
            return Some(pos);
        }
        from = pos + marker.len();
    }
    None
}

fn looks_like_html_tag(inner: &str) -> bool {
    let trimmed = inner.trim_start_matches('/');
    !inner.contains('<') && trimmed.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
}

/// Accumulates Markdown lines into chapters, plain paragraphs and styles.
struct MarkdownChapters {
    chapters: Vec<RawChapter>,
    /// H1 chapter currently open. `None` before the first H1, where paragraphs
    /// are opening matter and join the first chapter when one starts.
    title: Option<String>,
    paragraphs: Vec<String>,
    styles: Vec<ParagraphStyle>,
    /// Consecutive plain lines of one soft-wrapped paragraph, not yet flushed.
    pending: Vec<String>,
}

impl MarkdownChapters {
    fn new() -> Self {
        Self {
            chapters: Vec::new(),
            title: None,
            paragraphs: Vec::new(),
            styles: Vec::new(),
            pending: Vec::new(),
        }
    }

    fn flush_pending(&mut self, refs: &LinkRefs) {
        if self.pending.is_empty() {
            return;
        }
        let joined = join_soft_lines(&self.pending);
        self.pending.clear();
        let inline = parse_inline(&joined, refs);
        self.push_styled(inline, "p", None, refs);
    }

    fn push_styled(
        &mut self,
        inline: InlineResult,
        kind: &str,
        marker: Option<String>,
        refs: &LinkRefs,
    ) {
        self.flush_pending(refs);
        if inline.text.is_empty() {
            return;
        }
        self.paragraphs.push(inline.text);
        self.styles.push(ParagraphStyle {
            kind: kind.to_string(),
            marker,
            alt: None,
            lang: None,
            depth: None,
            spans: inline.spans,
        });
    }

    /// A Markdown image paragraph: the marker carries the normalised relative
    /// path the reader asks `book_asset` for; alt text rides in the style.
    fn push_image(&mut self, src: String, alt: String, refs: &LinkRefs) {
        self.flush_pending(refs);
        self.paragraphs.push(format!("{IMAGE_PARAGRAPH_PREFIX}{src}"));
        self.styles.push(ParagraphStyle {
            kind: "image".to_string(),
            alt: (!alt.is_empty()).then_some(alt),
            ..Default::default()
        });
    }

    fn push_inline(&mut self, raw: &str, kind: &str, marker: Option<String>, refs: &LinkRefs) {
        let inline = parse_inline(raw, refs);
        self.push_styled(inline, kind, marker, refs);
    }

    /// A list item carrying its nesting depth (`None` at top level).
    fn push_list(&mut self, raw: &str, marker: String, depth: u8, refs: &LinkRefs) {
        let inline = parse_inline(raw, refs);
        self.flush_pending(refs);
        if inline.text.is_empty() {
            return;
        }
        self.paragraphs.push(inline.text);
        self.styles.push(ParagraphStyle {
            kind: "list".to_string(),
            marker: Some(marker),
            depth: (depth > 0).then_some(depth),
            spans: inline.spans,
            ..Default::default()
        });
    }

    /// Folds an indented continuation line into the list item above it.
    /// Returns `false` when the last block is not a list item, so the caller
    /// can treat the line as an ordinary paragraph.
    fn append_to_last_list(&mut self, extra: &str, refs: &LinkRefs) -> bool {
        let Some(style) = self.styles.last() else { return false };
        if style.kind != "list" {
            return false;
        }
        let marker = style.marker.clone();
        let depth = style.depth;
        let Some(prev) = self.paragraphs.last().cloned() else { return false };
        let joined = join_soft_lines(&[prev, extra.to_string()]);
        let inline = parse_inline(&joined, refs);
        if inline.text.is_empty() {
            return true;
        }
        if let Some(last) = self.paragraphs.last_mut() {
            *last = inline.text;
        }
        if let Some(last) = self.styles.last_mut() {
            *last = ParagraphStyle {
                kind: "list".to_string(),
                marker,
                depth,
                spans: inline.spans,
                ..Default::default()
            };
        }
        true
    }

    /// Code lines are literal: no inline parsing, and no pending paragraph
    /// should merge with them. `lang` is set only on the block's first line.
    fn push_code(&mut self, line: String, lang: Option<String>, refs: &LinkRefs) {
        self.flush_pending(refs);
        if line.trim().is_empty() {
            return;
        }
        self.paragraphs.push(line);
        self.styles.push(ParagraphStyle { kind: "code".to_string(), lang, ..Default::default() });
    }

    fn start_chapter(&mut self, title: String, refs: &LinkRefs) {
        self.flush_pending(refs);
        if self.title.is_some() {
            self.finish_chapter();
        }
        self.title = Some(title);
    }

    /// Pushes the open chapter, dropping a heading that has no body: a
    /// document title followed by a section heading used to become a blank
    /// page between two real ones.
    fn finish_chapter(&mut self) {
        let Some(title) = self.title.take() else { return };
        let paragraphs = std::mem::take(&mut self.paragraphs);
        let styles = std::mem::take(&mut self.styles);
        if !paragraphs.is_empty() {
            self.chapters.push(RawChapter { title: Some(title), paragraphs, styles });
        }
    }

    fn finish(
        mut self,
        fallback_title: &str,
        frontmatter_title: Option<String>,
        refs: &LinkRefs,
    ) -> Vec<RawChapter> {
        self.flush_pending(refs);
        if self.title.is_some() {
            let title = self.title.take().unwrap_or_default();
            let paragraphs = std::mem::take(&mut self.paragraphs);
            let styles = std::mem::take(&mut self.styles);
            // A file holding nothing but a heading still keeps that heading.
            if !paragraphs.is_empty() || self.chapters.is_empty() {
                self.chapters.push(RawChapter { title: Some(title), paragraphs, styles });
            }
        } else if !self.paragraphs.is_empty() {
            let paragraphs = std::mem::take(&mut self.paragraphs);
            let styles = std::mem::take(&mut self.styles);
            let title = frontmatter_title.unwrap_or_else(|| fallback_title.to_string());
            self.chapters.push(RawChapter { title: Some(title), paragraphs, styles });
        }
        if self.chapters.is_empty() {
            self.chapters.push(RawChapter::default());
        }
        self.chapters
    }
}

/// Parses a Markdown document into chapters whose paragraphs are clean text
/// plus their formatting styles.
fn markdown_chapters(text: &str, fallback_title: &str) -> Vec<RawChapter> {
    let lines: Vec<&str> = text.lines().collect();
    let front = frontmatter(&lines);
    let frontmatter_title = front.title.clone();
    let body_start = front.body_start;
    let (refs, definitions) = collect_references(&lines, body_start);
    let mut builder = MarkdownChapters::new();
    let mut fence: Option<(char, usize)> = None;
    // Language of the open fence, waiting for the block's first non-empty line.
    let mut code_lang: Option<String> = None;
    // Indent columns of the list levels currently open, outermost first, and
    // the indent of the list item a following indented line may continue.
    let mut list_stack: Vec<usize> = Vec::new();
    let mut list_indent: Option<usize> = None;

    for (index, raw) in lines.iter().enumerate().skip(body_start) {
        if definitions.contains(&index) {
            builder.flush_pending(&refs);
            list_stack.clear();
            list_indent = None;
            continue;
        }
        let raw = *raw;
        if let Some((ch, len)) = fence {
            if is_closing_fence(raw, ch, len) {
                fence = None;
                code_lang = None;
            } else {
                // Code is kept verbatim: `#` inside a fence is a comment, not
                // a chapter boundary, and emphasis markers are real text.
                let lang = if raw.trim().is_empty() { None } else { code_lang.take() };
                builder.push_code(raw.trim_end().to_string(), lang, &refs);
            }
            continue;
        }

        let trimmed = raw.trim();
        if trimmed.is_empty() {
            builder.flush_pending(&refs);
            continue;
        }

        if let Some(open) = opening_fence(trimmed) {
            builder.flush_pending(&refs);
            fence = Some(open);
            code_lang = fence_language(trimmed);
            list_stack.clear();
            list_indent = None;
            continue;
        }

        // Setext heading: the line above `===` / `---` is the heading.
        if let Some(level) = setext_level(trimmed) {
            if !builder.pending.is_empty() {
                let joined = join_soft_lines(&builder.pending);
                builder.pending.clear();
                let inline = parse_inline(&joined, &refs);
                if level == 1 {
                    builder.start_chapter(inline.text, &refs);
                } else {
                    builder.push_styled(inline, "h2", None, &refs);
                }
                list_stack.clear();
                list_indent = None;
                continue;
            }
            if level == 1 {
                continue;
            }
            // A lone `---` is a horizontal rule and is skipped below.
        }

        if let Some((level, inline)) = markdown_heading(raw, &refs) {
            if level == 1 {
                builder.start_chapter(inline.text, &refs);
            } else {
                builder.push_styled(inline, &format!("h{level}"), None, &refs);
            }
            list_stack.clear();
            list_indent = None;
            continue;
        }

        if is_horizontal_rule(trimmed) {
            builder.flush_pending(&refs);
            list_stack.clear();
            list_indent = None;
            continue;
        }

        // A standalone Markdown image (or `<img>` tag): local relative paths
        // become image paragraphs (the import copies the file into the
        // library's asset directory); remote or unsafe targets keep their alt
        // text.
        if let Some((alt, dest)) = standalone_image(trimmed, &refs).or_else(|| html_image(trimmed))
        {
            match local_image_path(&dest) {
                Some(src) => builder.push_image(src, alt, &refs),
                None => builder.push_inline(&alt, "p", None, &refs),
            }
            list_stack.clear();
            list_indent = None;
            continue;
        }

        if let Some(cells) = table_cells(trimmed) {
            builder.flush_pending(&refs);
            if !is_table_separator(&cells) {
                // A row immediately above the `---` separator is the header.
                let is_header = lines
                    .get(index + 1)
                    .and_then(|next| table_cells(next.trim()))
                    .is_some_and(|next| is_table_separator(&next));
                let mut row = InlineBuild::default();
                let mut first = true;
                for cell in &cells {
                    let parsed = parse_inline(cell, &refs);
                    if parsed.text.is_empty() {
                        continue;
                    }
                    if !first {
                        row.push_str(" | ");
                    }
                    first = false;
                    row.append(parsed);
                }
                builder.push_styled(
                    row.finish(),
                    if is_header { "table-head" } else { "table" },
                    None,
                    &refs,
                );
            }
            list_stack.clear();
            list_indent = None;
            continue;
        }

        if let Some(rest) = strip_blockquote(trimmed) {
            if !rest.is_empty() {
                if let Some((alt, dest)) = standalone_image(rest, &refs) {
                    match local_image_path(&dest) {
                        Some(src) => builder.push_image(src, alt, &refs),
                        None => builder.push_inline(&alt, "quote", None, &refs),
                    }
                } else {
                    builder.push_inline(rest, "quote", None, &refs);
                }
            }
            list_stack.clear();
            list_indent = None;
            continue;
        }

        if let Some((marker, rest)) = list_item(trimmed) {
            let indent = leading_columns(raw);
            while list_stack.last().is_some_and(|top| indent < *top) {
                list_stack.pop();
            }
            if list_stack.last().is_none_or(|top| indent > *top) {
                list_stack.push(indent);
            }
            let depth = (list_stack.len().saturating_sub(1) as u8).min(8);
            let (marker, rest) = task_item(marker, rest);
            if let Some((alt, dest)) = standalone_image(rest, &refs)
                && let Some(src) = local_image_path(&dest)
            {
                builder.push_image(src, alt, &refs);
                list_indent = Some(indent);
                continue;
            }
            builder.push_list(rest, marker, depth, &refs);
            list_indent = Some(indent);
            continue;
        }

        // An indented line under a list item continues that item instead of
        // starting a separate paragraph.
        if let Some(indent) = list_indent
            && leading_columns(raw) > indent
            && builder.append_to_last_list(trimmed, &refs)
        {
            continue;
        }

        list_stack.clear();
        list_indent = None;
        builder.pending.push(trimmed.to_string());
    }

    builder.finish(fallback_title, frontmatter_title, &refs)
}

/// ATX heading (`# `, `## `, ...) → its level and cleaned inline run, or
/// `None` for a normal line.
fn markdown_heading(line: &str, refs: &LinkRefs) -> Option<(u8, InlineResult)> {
    // CommonMark allows up to three spaces of indent; a tab or four spaces is
    // an indented code block, not a heading.
    let trimmed = line.trim_start_matches(' ');
    if line.starts_with('\t') || line.len() - trimmed.len() > 3 {
        return None;
    }
    let hashes = trimmed.bytes().take_while(|byte| *byte == b'#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &trimmed[hashes..];
    // CommonMark requires whitespace between the hashes and the text; `#tag` is
    // a tag, not a heading.
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let mut content = rest.trim();
    // Optional closing sequence: `## Title ##`.
    let bytes = content.as_bytes();
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1] == b'#' {
        end -= 1;
    }
    if end < bytes.len() && (end == 0 || bytes[end - 1] == b' ' || bytes[end - 1] == b'\t') {
        content = content[..end].trim_end();
    }
    let inline = parse_inline(content, refs);
    if inline.text.is_empty() {
        return None;
    }
    Some((hashes as u8, inline))
}

/// Setext underline: `===` is an H1, `---` an H2 (when a paragraph precedes it).
fn setext_level(line: &str) -> Option<u8> {
    let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.len() < 3 {
        return None;
    }
    if compact.chars().all(|c| c == '=') {
        Some(1)
    } else if compact.chars().all(|c| c == '-') {
        Some(2)
    } else {
        None
    }
}

/// YAML frontmatter fields the shelf can show. Only the scalar fields a
/// Markdown book commonly carries are read; nested YAML is out of scope.
#[derive(Debug, Default)]
struct Frontmatter {
    title: Option<String>,
    authors: Vec<String>,
    description: Option<String>,
    language: Option<String>,
    body_start: usize,
}

/// YAML frontmatter at the very top of the file. Unclosed `---` is a
/// horizontal rule, not frontmatter.
fn frontmatter(lines: &[&str]) -> Frontmatter {
    let mut result = Frontmatter::default();
    if lines.first().map(|line| line.trim_end()) != Some("---") {
        return result;
    }
    let Some(end) = lines
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, line)| matches!(line.trim_end(), "---" | "..."))
        .map(|(index, _)| index)
    else {
        return result;
    };
    result.body_start = end + 1;
    let unquote =
        |value: &str| value.trim().trim_matches(|c| c == '"' || c == '\'').trim().to_string();

    let mut i = 1;
    while i < end {
        let line = lines[i];
        i += 1;
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((key, value)) = trimmed.split_once(':') else { continue };
        let key = key.trim().to_ascii_lowercase();
        let value = value.trim();
        match key.as_str() {
            "title" => {
                let title = unquote(value);
                if !title.is_empty() {
                    result.title = Some(strip_inline(&title));
                }
            }
            "author" | "authors" => {
                let mut names = parse_frontmatter_list(value, &unquote);
                // Block list form: `authors:` followed by `- 甲` lines.
                if names.is_empty() {
                    while i < end {
                        let next = lines[i].trim();
                        let Some(item) = next.strip_prefix("- ") else { break };
                        let item = unquote(item);
                        if !item.is_empty() {
                            names.push(item);
                        }
                        i += 1;
                    }
                }
                if !names.is_empty() {
                    result.authors = names;
                }
            }
            "description" | "summary" => {
                let text = unquote(value);
                if !text.is_empty() {
                    result.description = Some(text);
                }
            }
            "language" | "lang" => {
                let text = unquote(value);
                if !text.is_empty() {
                    result.language = Some(text);
                }
            }
            _ => {}
        }
    }
    result
}

/// Parses an inline frontmatter list (`["甲", "乙"]` or `[甲, 乙]`) or a
/// single scalar value.
fn parse_frontmatter_list(value: &str, unquote: &impl Fn(&str) -> String) -> Vec<String> {
    let value = value.trim();
    if value.is_empty() {
        return Vec::new();
    }
    if let Some(inner) = value.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')) {
        return inner.split(',').map(unquote).filter(|item| !item.is_empty()).collect();
    }
    let single = unquote(value);
    (!single.is_empty()).then_some(single).into_iter().collect()
}

fn opening_fence(line: &str) -> Option<(char, usize)> {
    let ch = line.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let len = line.chars().take_while(|c| *c == ch).count();
    if len < 3 {
        return None;
    }
    // A backtick fence's info string cannot contain another backtick.
    if ch == '`' && line[len..].contains('`') {
        return None;
    }
    Some((ch, len))
}

/// The language tag on an opening fence line (` ```rust ` → `rust`).
fn fence_language(line: &str) -> Option<String> {
    let ch = line.chars().next()?;
    let len = line.chars().take_while(|c| *c == ch).count();
    let info = line[len..].trim();
    let token = info.split_whitespace().next()?.trim_matches(|c| c == '{' || c == '}');
    if token.is_empty() || token.chars().count() > 24 {
        return None;
    }
    Some(token.to_string())
}

fn is_closing_fence(line: &str, ch: char, min: usize) -> bool {
    let trimmed = line.trim();
    let run = trimmed.chars().take_while(|c| *c == ch).count();
    run >= min && trimmed[run..].trim().is_empty()
}

fn is_horizontal_rule(line: &str) -> bool {
    let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.len() < 3 {
        return false;
    }
    let first = compact.chars().next().unwrap_or(' ');
    matches!(first, '-' | '*' | '_') && compact.chars().all(|c| c == first)
}

fn table_cells(line: &str) -> Option<Vec<String>> {
    let body = line.strip_prefix('|')?;
    let body = body.strip_suffix('|').unwrap_or(body);
    Some(body.split('|').map(|cell| cell.trim().to_string()).collect())
}

fn is_table_separator(cells: &[String]) -> bool {
    !cells.is_empty()
        && cells.iter().all(|cell| {
            let cell = cell.trim();
            let cell = cell.strip_prefix(':').unwrap_or(cell);
            let cell = cell.strip_suffix(':').unwrap_or(cell);
            !cell.is_empty() && cell.chars().all(|c| c == '-')
        })
}

fn strip_blockquote(line: &str) -> Option<&str> {
    if !line.starts_with('>') {
        return None;
    }
    let mut rest = line;
    while let Some(after) = rest.strip_prefix('>') {
        rest = after.strip_prefix(' ').unwrap_or(after);
    }
    Some(rest.trim())
}

/// `- item` / `1. item` → its marker (`•`, `1.`) and item text.
fn list_item(line: &str) -> Option<(String, &str)> {
    let first = line.chars().next()?;
    if matches!(first, '-' | '*' | '+') {
        let rest = &line[first.len_utf8()..];
        let after = rest.strip_prefix(' ').or_else(|| rest.strip_prefix('\t'))?;
        let content = after.trim();
        if content.is_empty() {
            return None;
        }
        return Some(("•".to_string(), content));
    }
    if first.is_ascii_digit() {
        let digits = line.chars().take_while(|c| c.is_ascii_digit()).count();
        let rest = &line[digits..];
        let mut chars = rest.chars();
        let marker = chars.next()?;
        if marker != '.' && marker != ')' {
            return None;
        }
        let after =
            chars.as_str().strip_prefix(' ').or_else(|| chars.as_str().strip_prefix('\t'))?;
        let content = after.trim();
        if content.is_empty() {
            return None;
        }
        return Some((format!("{}{marker}", &line[..digits]), content));
    }
    None
}

fn task_item(marker: String, text: &str) -> (String, &str) {
    if let Some(rest) = text.strip_prefix("[ ] ") {
        ("☐".to_string(), rest)
    } else if let Some(rest) = text.strip_prefix("[x] ").or_else(|| text.strip_prefix("[X] ")) {
        ("☑".to_string(), rest)
    } else {
        (marker, text)
    }
}

/// Joins soft-wrapped lines of one paragraph: a space between Latin words,
/// nothing between Han characters (which have no word spaces).
fn join_soft_lines(lines: &[String]) -> String {
    let mut out = String::new();
    for line in lines {
        if out.is_empty() {
            out.push_str(line);
            continue;
        }
        if let (Some(prev), Some(next)) = (out.chars().last(), line.chars().next())
            && !prev.is_whitespace()
            && !next.is_whitespace()
            && !is_cjk(prev)
            && !is_cjk(next)
        {
            out.push(' ');
        }
        out.push_str(line);
    }
    out
}

fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x2E80..=0x9FFF | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF | 0x20000..=0x2FA1F
    )
}

/// Leading indentation width in columns (a tab counts as four).
fn leading_columns(line: &str) -> usize {
    let mut columns = 0;
    for ch in line.chars() {
        match ch {
            ' ' => columns += 1,
            '\t' => columns += 4,
            _ => break,
        }
    }
    columns
}

/// Detects "第N章 / Chapter N"-style chapter markers.
fn text_heading(line: &str) -> Option<String> {
    if line.chars().count() > MAX_HEADING_CHARS {
        return None;
    }
    let is_chinese = line.starts_with('第')
        && line.chars().nth(1).is_some_and(|c| c.is_ascii_digit() || is_chinese_numeral(c))
        && ['章', '节', '卷', '回', '部', '集'].iter().any(|marker| line.contains(*marker));
    let is_english = {
        let lower = line.to_ascii_lowercase();
        lower.starts_with("chapter")
            && lower["chapter".len()..].trim_start().starts_with(|c: char| c.is_ascii_digit())
    };
    (is_chinese || is_english).then(|| line.to_string())
}

/// Chinese numerals used in chapter numbering.
fn is_chinese_numeral(c: char) -> bool {
    matches!(
        c,
        '〇' | '零'
            | '一'
            | '二'
            | '三'
            | '四'
            | '五'
            | '六'
            | '七'
            | '八'
            | '九'
            | '十'
            | '百'
            | '千'
            | '万'
    )
}

/// File name without extension, used as the title of last resort.
pub fn title_from_stem(path: &Path) -> String {
    path.file_stem()
        .and_then(|stem| stem.to_str())
        .map(str::trim)
        .filter(|stem| !stem.is_empty())
        .unwrap_or("未命名")
        .to_string()
}

/// Reads the first few kilobytes of a Markdown file and returns its book
/// title (frontmatter `title`, else the first H1) alongside the other
/// frontmatter fields.
fn markdown_head(path: &Path) -> (Option<String>, Frontmatter) {
    let Ok(file) = std::fs::File::open(path) else {
        return (None, Frontmatter::default());
    };
    let mut buffer = Vec::new();
    if file.take(HEADING_SCAN_BYTES).read_to_end(&mut buffer).is_err() {
        return (None, Frontmatter::default());
    }

    let head = decode_text(&buffer);
    let head = head.strip_prefix('\u{feff}').unwrap_or(&head);
    let lines: Vec<&str> = head.lines().collect();
    let front = frontmatter(&lines);
    if front.title.is_some() {
        return (front.title.clone(), front);
    }
    let title = lines[front.body_start..]
        .iter()
        .map(|line| line.trim())
        .find(|line| !line.is_empty())
        .and_then(|line| {
            let (level, inline) = markdown_heading(line, &LinkRefs::new())?;
            // Only an H1 names the book: a document that opens on a `##`
            // section reads better under its file name than under one
            // section's heading.
            (level == 1 && !inline.text.is_empty()).then_some(inline.text)
        });
    (title, front)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::fixture;

    fn texts(raw: &RawChapter) -> Vec<&str> {
        raw.paragraphs.iter().map(String::as_str).collect()
    }

    fn kinds(raw: &RawChapter) -> Vec<&str> {
        raw.styles.iter().map(|style| style.kind.as_str()).collect()
    }

    /// The UTF-16 slice one span covers, decoded back to a string.
    fn span_text(raw: &RawChapter, paragraph: usize, kind: &str) -> Vec<String> {
        let units: Vec<u16> = raw.paragraphs[paragraph].encode_utf16().collect();
        raw.styles[paragraph]
            .spans
            .iter()
            .filter(|span| span.kind == kind)
            .map(|span| String::from_utf16_lossy(&units[span.start..span.end]))
            .collect()
    }

    #[test]
    fn txt_titles_come_from_the_file_name() {
        let dir = fixture::temp_dir("plain");
        let path = dir.join("三体.txt");
        std::fs::write(&path, "正文").expect("write");

        let metadata = read_metadata(&path, BookFormat::Text).expect("read");
        assert_eq!(metadata.title, "三体");
        assert!(metadata.authors.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_prefers_the_first_heading() {
        let dir = fixture::temp_dir("md");
        let path = dir.join("chapter-01.md");
        std::fs::write(&path, "# 第一章\n\n正文").expect("write");

        let metadata = read_metadata(&path, BookFormat::Markdown).expect("read");
        assert_eq!(metadata.title, "第一章");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_without_a_heading_falls_back_to_the_file_name() {
        let dir = fixture::temp_dir("md2");
        let path = dir.join("notes.md");
        std::fs::write(&path, "随便一段话").expect("write");

        let metadata = read_metadata(&path, BookFormat::Markdown).expect("read");
        assert_eq!(metadata.title, "notes");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_nameless_path_still_gets_a_title() {
        assert_eq!(title_from_stem(Path::new("/")), "未命名");
    }

    #[test]
    fn markdown_splits_on_h1_only() {
        let dir = fixture::temp_dir("md-chapters");
        let path = dir.join("book.md");
        std::fs::write(
            &path,
            "# 第一章\n\n正文甲\n\n## 第一节\n\n正文乙\n\n没有井号的行\n\n# 第二章\n\n正文丙\n",
        )
        .expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        assert_eq!(chapters.len(), 2, "{chapters:?}");
        assert_eq!(chapters[0].title.as_deref(), Some("第一章"));
        assert_eq!(texts(&chapters[0]), ["正文甲", "第一节", "正文乙", "没有井号的行"]);
        assert_eq!(kinds(&chapters[0]), ["p", "h2", "p", "p"]);
        assert_eq!(chapters[1].title.as_deref(), Some("第二章"));
        assert_eq!(texts(&chapters[1]), ["正文丙"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_article_with_one_title_is_a_single_scrollable_chapter() {
        // The shape that broke 滚动排版: one H1 title and many short H2
        // sections used to become 17 chapters of ~200 characters each, none of
        // them taller than the viewport.
        let dir = fixture::temp_dir("md-article");
        let path = dir.join("article.md");
        std::fs::write(
            &path,
            "开场白\n\n# **一篇长文**\n\n## 第一节\n\n正文甲\n\n## 第二节\n\n正文乙\n",
        )
        .expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        assert_eq!(chapters.len(), 1, "{chapters:?}");
        assert_eq!(chapters[0].title.as_deref(), Some("一篇长文"));
        assert_eq!(texts(&chapters[0]), ["开场白", "第一节", "正文甲", "第二节", "正文乙"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_drops_heading_only_chapters() {
        let dir = fixture::temp_dir("md-empty-heading");
        let path = dir.join("book.md");
        std::fs::write(&path, "# 书名\n\n# 第一章\n\n正文\n").expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        assert_eq!(chapters.len(), 1, "{chapters:?}");
        assert_eq!(chapters[0].title.as_deref(), Some("第一章"));
        assert_eq!(texts(&chapters[0]), ["正文"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_folds_syntax_and_records_styles() {
        let dir = fixture::temp_dir("md-inline");
        let path = dir.join("book.md");
        std::fs::write(
            &path,
            "# **粗体** 标题 ##\n\n这是 **重点**、*斜体*、`code`、[链接](https://example.com/a_(b)) 与 ![图](a.png)。\n\n- 第一项\n- [x] 已完成\n\n1. 有序\n\n> 引用\n\n| 列 | 值 |\n| --- | --- |\n| a | b |\n",
        )
        .expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        assert_eq!(chapters.len(), 1, "{chapters:?}");
        let chapter = &chapters[0];
        assert_eq!(chapter.title.as_deref(), Some("粗体 标题"));
        assert_eq!(
            texts(chapter),
            [
                "这是 重点、斜体、code、链接 与 图。",
                "第一项",
                "已完成",
                "有序",
                "引用",
                "列 | 值",
                "a | b",
            ]
        );
        assert_eq!(kinds(chapter), ["p", "list", "list", "list", "quote", "table-head", "table"]);
        assert_eq!(chapter.styles[1].marker.as_deref(), Some("•"));
        assert_eq!(chapter.styles[2].marker.as_deref(), Some("☑"));
        assert_eq!(chapter.styles[3].marker.as_deref(), Some("1."));
        assert_eq!(span_text(chapter, 0, "strong"), ["重点"]);
        assert_eq!(span_text(chapter, 0, "em"), ["斜体"]);
        assert_eq!(span_text(chapter, 0, "code"), ["code"]);
        assert_eq!(span_text(chapter, 0, "link"), ["链接"]);
        let link = chapter.styles[0].spans.iter().find(|span| span.kind == "link").expect("link");
        assert_eq!(link.href.as_deref(), Some("https://example.com/a_(b)"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_inline_spans_use_utf16_offsets() {
        let dir = fixture::temp_dir("md-utf16");
        let path = dir.join("book.md");
        std::fs::write(&path, "# 章\n\n**😀重点**尾巴\n").expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        let chapter = &chapters[0];
        assert_eq!(chapter.paragraphs, ["😀重点尾巴"]);
        let span = chapter.styles[0].spans.first().expect("strong span");
        // Emoji is one scalar but two UTF-16 code units, the unit JS slices by.
        assert_eq!((span.start, span.end), (0, 4));
        assert_eq!(span_text(chapter, 0, "strong"), ["😀重点"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_keeps_code_fences_verbatim_and_unsplit() {
        let dir = fixture::temp_dir("md-fence");
        let path = dir.join("book.md");
        std::fs::write(&path, "# 章\n\n```bash\n# 注释\n  echo **hi**\n```\n\n尾\n")
            .expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        assert_eq!(chapters.len(), 1, "{chapters:?}");
        assert_eq!(texts(&chapters[0]), ["# 注释", "  echo **hi**", "尾"]);
        assert_eq!(kinds(&chapters[0]), ["code", "code", "p"]);
        assert_eq!(chapters[0].styles[0].lang.as_deref(), Some("bash"));
        assert_eq!(chapters[0].styles[1].lang, None, "语言标签只挂在代码块首行");
        assert!(chapters[0].styles[1].spans.is_empty(), "代码里的 ** 不是强调");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_recognises_setext_headings() {
        let dir = fixture::temp_dir("md-setext");
        let path = dir.join("book.md");
        std::fs::write(&path, "第一章\n===\n\n正文\n\n第二节\n---\n\n更多\n").expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        assert_eq!(chapters.len(), 1, "{chapters:?}");
        assert_eq!(chapters[0].title.as_deref(), Some("第一章"));
        assert_eq!(texts(&chapters[0]), ["正文", "第二节", "更多"]);
        assert_eq!(kinds(&chapters[0]), ["p", "h2", "p"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_reads_frontmatter_title_and_skips_it_in_the_body() {
        let dir = fixture::temp_dir("md-frontmatter");
        let path = dir.join("notes.md");
        std::fs::write(&path, "---\ntitle: \"我的书\"\ntags: [a, b]\n---\n\n## 小节\n\n正文\n")
            .expect("write");

        let metadata = read_metadata(&path, BookFormat::Markdown).expect("read");
        assert_eq!(metadata.title, "我的书");
        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        assert_eq!(chapters.len(), 1, "{chapters:?}");
        assert_eq!(chapters[0].title.as_deref(), Some("我的书"));
        assert_eq!(texts(&chapters[0]), ["小节", "正文"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_reads_author_description_and_language_from_frontmatter() {
        let dir = fixture::temp_dir("md-frontmatter-meta");
        let path = dir.join("notes.md");
        std::fs::write(
            &path,
            "---\ntitle: 书名\nauthors:\n  - 甲\n  - \"乙\"\ndescription: '一段简介'\nlanguage: zh-CN\n---\n\n正文\n",
        )
        .expect("write");

        let metadata = read_metadata(&path, BookFormat::Markdown).expect("read");
        assert_eq!(metadata.title, "书名");
        assert_eq!(metadata.authors, ["甲", "乙"]);
        assert_eq!(metadata.description.as_deref(), Some("一段简介"));
        assert_eq!(metadata.language.as_deref(), Some("zh-CN"));

        let inline = dir.join("inline.md");
        std::fs::write(&inline, "---\nauthor: [甲, 乙]\nsummary: 摘要\nlang: en\n---\n\n正文\n")
            .expect("write");
        let metadata = read_metadata(&inline, BookFormat::Markdown).expect("read");
        assert_eq!(metadata.authors, ["甲", "乙"]);
        assert_eq!(metadata.description.as_deref(), Some("摘要"));
        assert_eq!(metadata.language.as_deref(), Some("en"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_joins_soft_wrapped_lines() {
        let dir = fixture::temp_dir("md-softwrap");
        let path = dir.join("book.md");
        std::fs::write(&path, "# 章\n\n第一行\n第二行\n\nEnglish line\nwrapped\n").expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        assert_eq!(texts(&chapters[0]), ["第一行第二行", "English line wrapped"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_without_h1_is_one_chapter_named_by_the_file() {
        let dir = fixture::temp_dir("md-no-h1");
        let path = dir.join("笔记.md");
        std::fs::write(&path, "## 小节一\n\n正文一\n\n## 小节二\n\n正文二\n").expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        assert_eq!(chapters.len(), 1, "{chapters:?}");
        assert_eq!(chapters[0].title.as_deref(), Some("笔记"));
        assert_eq!(texts(&chapters[0]), ["小节一", "正文一", "小节二", "正文二"]);
        assert_eq!(kinds(&chapters[0]), ["h2", "p", "h2", "p"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_images_copy_local_files_and_fall_back_to_alt() {
        let dir = fixture::temp_dir("md-images");
        let md = dir.join("book.md");
        std::fs::create_dir_all(dir.join("img")).expect("dir");
        let bytes = vec![1u8, 2, 3, 4];
        std::fs::write(dir.join("img/pic.png"), &bytes).expect("write image");
        std::fs::write(dir.join("img/my pic.png"), &bytes).expect("write spaced image");
        std::fs::write(
            &md,
            "# 章\n\n前文\n\n![山景](img/pic.png)\n\n![带空格](img/my%20pic.png)\n\n![不存在](img/missing.png)\n\n![远程](https://example.com/a.png)\n\n![越界](../secret.png)\n",
        )
        .expect("write md");

        let mut chapters = read_chapters(&md, BookFormat::Markdown).expect("read");
        assert_eq!(
            texts(&chapters[0]),
            [
                "前文",
                "\u{FFFC}img/pic.png",
                "\u{FFFC}img/my pic.png",
                "\u{FFFC}img/missing.png",
                "远程",
                "越界"
            ]
        );
        assert_eq!(kinds(&chapters[0]), ["p", "image", "image", "image", "p", "p"]);
        assert_eq!(chapters[0].styles[1].alt.as_deref(), Some("山景"));

        let assets = dir.join("assets");
        let copied = copy_markdown_assets(&mut chapters, &md, &assets).expect("copy");
        assert_eq!(copied, 2);
        assert_eq!(read_markdown_asset(&assets, "img/pic.png").expect("asset"), bytes);
        assert_eq!(read_markdown_asset(&assets, "img/my pic.png").expect("spaced"), bytes);
        assert_eq!(texts(&chapters[0])[3], "不存在", "缺失的图片退回 alt 文本");
        assert_eq!(kinds(&chapters[0])[3], "p");
        assert!(read_markdown_asset(&assets, "../secret.png").is_err());
        assert!(read_markdown_asset(&assets, "img/missing.png").is_err());
        // The reader asks by the src the rendered HTML carries — percent-encoded
        // spaces included — and gets the same bytes.
        assert_eq!(read_markdown_image(&assets, "img/pic.png").expect("by src"), bytes);
        assert_eq!(read_markdown_image(&assets, "img/my%20pic.png").expect("by src"), bytes);
        assert!(read_markdown_image(&assets, "img/missing.png").is_err());
        assert!(read_markdown_image(&assets, "https://example.com/a.png").is_err());
        assert!(read_markdown_image(&assets, "../secret.png").is_err());
        assert!(read_markdown_image(&assets, "data:image/png;base64,AAAA").is_err());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_resolves_reference_links_and_images() {
        let dir = fixture::temp_dir("md-refs");
        let md = dir.join("book.md");
        std::fs::create_dir_all(dir.join("img")).expect("dir");
        let bytes = vec![9u8, 8, 7];
        std::fs::write(dir.join("img/pic.png"), &bytes).expect("image");
        std::fs::write(
            &md,
            "# 章\n\n见 [链接][site]、[折叠][] 与 [快捷]。\n\n![山景][pic]\n\n[未定义][nope]\n\n[site]: https://example.com/a\n[折叠]: <https://example.com/b> \"标题\"\n[快捷]: https://example.com/c\n[pic]: img/pic.png\n\n```\n[site]: https://wrong.example\n```\n",
        )
        .expect("write");

        let mut chapters = read_chapters(&md, BookFormat::Markdown).expect("read");
        assert_eq!(chapters.len(), 1, "{chapters:?}");
        let chapter = &chapters[0];
        assert_eq!(
            texts(chapter),
            [
                "见 链接、折叠 与 快捷。",
                "\u{FFFC}img/pic.png",
                "[未定义][nope]",
                "[site]: https://wrong.example",
            ]
        );
        assert_eq!(kinds(chapter), ["p", "image", "p", "code"]);
        assert_eq!(
            span_text(chapter, 0, "link"),
            ["链接", "折叠", "快捷"],
            "引用式链接要解析成可点击链接"
        );
        let hrefs: Vec<&str> = chapter.styles[0]
            .spans
            .iter()
            .filter(|span| span.kind == "link")
            .filter_map(|span| span.href.as_deref())
            .collect();
        assert_eq!(
            hrefs,
            ["https://example.com/a", "https://example.com/b", "https://example.com/c"]
        );
        assert_eq!(chapter.styles[1].alt.as_deref(), Some("山景"));

        let assets = dir.join("assets");
        let copied = copy_markdown_assets(&mut chapters, &md, &assets).expect("copy");
        assert_eq!(copied, 1);
        assert_eq!(read_markdown_asset(&assets, "img/pic.png").expect("asset"), bytes);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_images_inside_lists_quotes_and_img_tags_are_recognised() {
        let dir = fixture::temp_dir("md-image-blocks");
        let md = dir.join("book.md");
        std::fs::create_dir_all(dir.join("img")).expect("dir");
        let bytes = vec![4u8, 5, 6];
        for name in ["a.png", "b.png", "c.png"] {
            std::fs::write(dir.join("img").join(name), &bytes).expect("image");
        }
        std::fs::write(
            &md,
            "# 章\n\n- ![列表图](img/a.png)\n\n> ![引用图](img/b.png)\n\n<img src=\"img/c.png\" alt=\"标签图\">\n\n<img src='https://example.com/x.png' alt='远程图'>\n",
        )
        .expect("write");

        let mut chapters = read_chapters(&md, BookFormat::Markdown).expect("read");
        let chapter = &chapters[0];
        assert_eq!(
            texts(chapter),
            ["\u{FFFC}img/a.png", "\u{FFFC}img/b.png", "\u{FFFC}img/c.png", "远程图",]
        );
        assert_eq!(kinds(chapter), ["image", "image", "image", "p"]);
        assert_eq!(chapter.styles[0].alt.as_deref(), Some("列表图"));
        assert_eq!(chapter.styles[1].alt.as_deref(), Some("引用图"));
        assert_eq!(chapter.styles[2].alt.as_deref(), Some("标签图"));

        let assets = dir.join("assets");
        let copied = copy_markdown_assets(&mut chapters, &md, &assets).expect("copy");
        assert_eq!(copied, 3);
        assert_eq!(read_markdown_asset(&assets, "img/c.png").expect("asset"), bytes);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_nests_lists_and_joins_continuation_lines() {
        let dir = fixture::temp_dir("md-nested-list");
        let path = dir.join("book.md");
        std::fs::write(
            &path,
            "# 章\n\n- 第一项\n  续行一\n  - 子项甲\n  - 子项乙\n    - 孙项\n- 第二项\n\n普通段落\n",
        )
        .expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        let chapter = &chapters[0];
        assert_eq!(
            texts(chapter),
            ["第一项续行一", "子项甲", "子项乙", "孙项", "第二项", "普通段落"]
        );
        assert_eq!(kinds(chapter), ["list", "list", "list", "list", "list", "p"]);
        assert_eq!(chapter.styles[0].depth, None);
        assert_eq!(chapter.styles[1].depth, Some(1));
        assert_eq!(chapter.styles[2].depth, Some(1));
        assert_eq!(chapter.styles[3].depth, Some(2));
        assert_eq!(chapter.styles[4].depth, None);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_decodes_entities_and_highlights_but_keeps_footnote_definitions() {
        let dir = fixture::temp_dir("md-entities");
        let path = dir.join("book.md");
        std::fs::write(
            &path,
            "# 章\n\nA&nbsp;B &amp; C &#20013; &#x6587; ==重点== 与未闭合 ==\n\n[^1]: 脚注内容\n",
        )
        .expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        let chapter = &chapters[0];
        assert_eq!(texts(chapter), ["A\u{00A0}B & C 中 文 重点 与未闭合 ==", "[^1]: 脚注内容"]);
        assert_eq!(span_text(chapter, 0, "mark"), ["重点"]);
        assert_eq!(kinds(chapter), ["p", "p"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_absolute_image_paths_are_copied_and_rewritten() {
        let dir = fixture::temp_dir("md-abs-image");
        let elsewhere = dir.join("wallpapers");
        std::fs::create_dir_all(&elsewhere).expect("dir");
        let bytes = vec![7u8, 8, 9];
        let image = elsewhere.join("pic.jpg");
        std::fs::write(&image, &bytes).expect("image");
        let md = dir.join("book.md");
        let abs = image.to_string_lossy().to_string();
        std::fs::write(&md, format!("# 章\n\n![绝对图]({abs})\n")).expect("write");

        let mut chapters = read_chapters(&md, BookFormat::Markdown).expect("read");
        assert_eq!(texts(&chapters[0]), [format!("{IMAGE_PARAGRAPH_PREFIX}{abs}")]);
        assert_eq!(kinds(&chapters[0]), ["image"]);

        let assets = dir.join("assets");
        let copied = copy_markdown_assets(&mut chapters, &md, &assets).expect("copy");
        assert_eq!(copied, 1);
        let stored = texts(&chapters[0])[0]
            .strip_prefix(IMAGE_PARAGRAPH_PREFIX)
            .expect("marker")
            .to_string();
        assert!(stored.starts_with("external/"), "{stored}");
        assert!(is_safe_asset_path(&stored));
        assert_eq!(read_markdown_asset(&assets, &stored).expect("asset"), bytes);

        // Re-extraction from the library's copied source has no sibling image
        // anymore; the already-copied asset keeps the marker valid.
        std::fs::remove_file(&image).expect("remove original");
        let again = copy_markdown_assets(&mut chapters, &md, &assets).expect("copy again");
        assert_eq!(again, 1);
        assert_eq!(
            texts(&chapters[0])[0],
            format!("{IMAGE_PARAGRAPH_PREFIX}{stored}"),
            "已有资源不得退回 alt 文本"
        );
        // The rendered HTML still carries the original absolute `src`; the
        // reader resolves it to the copied external asset.
        assert_eq!(read_markdown_image(&assets, &abs).expect("absolute src"), bytes);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn gb18030_text_is_decoded_not_blanked() {
        let dir = fixture::temp_dir("plain-gb18030");
        let path = dir.join("旧书.txt");
        // GBK bytes for 「中文」.
        std::fs::write(&path, [0xd6, 0xd0, 0xce, 0xc4]).expect("write");

        let chapters = read_chapters(&path, BookFormat::Text).expect("read");
        assert_eq!(chapters.len(), 1);
        assert_eq!(texts(&chapters[0]), ["中文"]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn text_splits_on_chapter_markers() {
        let dir = fixture::temp_dir("txt-chapters");
        let path = dir.join("book.txt");
        std::fs::write(&path, "第一章 开始\n\n正文甲\n\n第二章 继续\n\n正文乙\n").expect("write");

        let chapters = read_chapters(&path, BookFormat::Text).expect("read");
        assert_eq!(chapters.len(), 2);
        assert_eq!(chapters[0].title.as_deref(), Some("第一章 开始"));
        assert_eq!(chapters[1].title.as_deref(), Some("第二章 继续"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn text_without_markers_is_a_single_chapter() {
        let dir = fixture::temp_dir("txt-flat");
        let path = dir.join("book.txt");
        std::fs::write(&path, "第一行\n\n第二行\n").expect("write");

        let chapters = read_chapters(&path, BookFormat::Text).expect("read");
        assert_eq!(chapters.len(), 1);
        assert_eq!(chapters[0].title, None);
        assert_eq!(texts(&chapters[0]), ["第一行", "第二行"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_prose_line_starting_with_di_is_not_a_heading() {
        let dir = fixture::temp_dir("txt-false-positive");
        let path = dir.join("book.txt");
        // Starts with "第一" but carries no chapter marker, so it is prose.
        std::fs::write(&path, "第一缕阳光洒在窗台上，新的一天开始了。\n").expect("write");

        let chapters = read_chapters(&path, BookFormat::Text).expect("read");
        assert_eq!(chapters.len(), 1, "无标记的普通句不应被拆章");
        assert_eq!(chapters[0].title, None);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_overlong_marker_line_is_prose_not_a_heading() {
        let dir = fixture::temp_dir("txt-long");
        let path = dir.join("book.txt");
        let long = format!("第一章{}", "长".repeat(80));
        std::fs::write(&path, long).expect("write");

        let chapters = read_chapters(&path, BookFormat::Text).expect("read");
        assert_eq!(chapters.len(), 1, "超长行不应被当成分章标题");
        assert_eq!(chapters[0].title, None);

        std::fs::remove_dir_all(&dir).ok();
    }
}
