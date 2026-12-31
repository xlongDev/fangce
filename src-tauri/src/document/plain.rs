//! Plain text and Markdown metadata and chapter splitting.
//!
//! There is no embedded metadata in TXT, so the file name is the source of
//! truth. Markdown gets two extra courtesies: a `title` in YAML frontmatter and
//! an H1 heading on the first line both beat a file name like `chapter-01`.
//!
//! Markdown chapter text is extracted by `document::markdown` through comrak —
//! plain paragraphs only, no formatting styles, no image markers. Rendering is
//! `marked` in the webview; this side exists for search, RAG, AI, the graph and
//! notes export. Local images are copied into `<book>.assets` by
//! [`copy_markdown_assets`] and resolved on demand by [`read_markdown_image`].
//!
//! Plain text splits on "第N章"-style chapter markers; when none appear the
//! whole file becomes a single chapter.

use std::io::Read;
use std::path::Path;

use encoding_rs::GB18030;
use sha2::{Digest, Sha256};

use super::markdown::{self, Extracted, MarkdownImage};
use super::{BookFormat, BookMetadata, RawChapter};
use crate::error::{AppError, AppResult};

/// How much of the file to scan for the first H1.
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
        BookFormat::Markdown => markdown_from_text(path, text).chapters,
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

/// Markdown chapters plus the image references the source carries.
pub fn extract_markdown(path: &Path) -> AppResult<Extracted> {
    let bytes = std::fs::read(path)?;
    let decoded = decode_text(&bytes);
    let text = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    Ok(markdown_from_text(path, text))
}

fn markdown_from_text(path: &Path, text: &str) -> Extracted {
    let lines: Vec<&str> = text.lines().collect();
    let front = frontmatter(&lines);
    let body = if front.body_start == 0 {
        text.to_string()
    } else {
        lines[front.body_start.min(lines.len())..].join("\n")
    };
    markdown::extract(&body, &title_from_stem(path), front.title.as_deref())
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

/// Whether an image target is an absolute local path: POSIX (`/Users/...`) or
/// a Windows drive path (`C:\...` / `C:/...`). `//host/...` is a
/// protocol-relative remote URL, not a local path.
///
/// This has to recognise both spellings on every platform: a Markdown file
/// exported on Windows keeps `C:\...` when it is read on macOS, and vice versa.
fn is_absolute_image_path(raw: &str) -> bool {
    if raw.starts_with('/') {
        return !raw.starts_with("//");
    }
    let bytes = raw.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
}

/// Local image path a Markdown image target names, or `None` when the target
/// is remote or not a supported image type. Absolute paths (`/Users/...`,
/// `C:\...`) are kept as-is here and turned into portable book assets at
/// import time.
fn local_image_path(dest: &str) -> Option<String> {
    let trimmed = dest.trim();
    if is_absolute_image_path(trimmed) {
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

/// Copies every local image a Markdown source references into `assets_dir`,
/// keyed by the deterministic asset key of its portable `rel` path. Returns
/// the portable rel paths that were copied or already present, for
/// `book_assets`. Remote URLs, unsupported extensions, out-of-tree relative
/// paths and missing files are skipped.
pub fn copy_markdown_assets(
    images: &[MarkdownImage],
    source: &Path,
    assets_dir: &Path,
) -> AppResult<Vec<String>> {
    let Some(root) = source.parent().and_then(|dir| dir.canonicalize().ok()) else {
        return Ok(Vec::new());
    };
    let mut copied: Vec<String> = Vec::new();
    for image in images {
        let Some(path) = local_image_path(&image.dest) else { continue };
        let absolute = is_absolute_image_path(&path);
        let stored = if absolute { external_asset_rel(&path) } else { Some(path.clone()) };
        let Some(stored) = stored else { continue };
        if copied.contains(&stored) {
            continue;
        }
        let Some(key) = asset_key(&stored) else { continue };
        // Re-extraction of a book already in the library runs with the copied
        // source file, whose folder no longer holds the original sibling
        // images — an asset already present proves the image was copied and
        // stays valid.
        let ok = if assets_dir.join(&key).is_file() {
            true
        } else if absolute {
            // A pack unpacks its assets beside the staged source under `rel`;
            // that copy is preferred over the original (foreign) absolute path.
            let staged = root.join(&stored);
            if staged.is_file() {
                copy_staged_asset(&root, &staged, assets_dir, &key).is_ok()
            } else {
                copy_absolute_asset(Path::new(&path), assets_dir, &key).is_ok()
            }
        } else {
            copy_one_asset(&root, &stored, assets_dir, &key).is_ok()
        };
        if ok {
            copied.push(stored);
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

fn copy_staged_asset(
    root: &Path,
    staged: &Path,
    assets_dir: &Path,
    key: &str,
) -> std::io::Result<()> {
    let canonical = staged.canonicalize()?;
    if !canonical.starts_with(root) || !canonical.is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "outside staged"));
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
    if is_absolute_image_path(&rel) { external_asset_rel(&rel) } else { Some(rel) }
}

/// Reads one Markdown image by the `src` the rendered HTML carries, using the
/// same portable asset path `copy_markdown_assets` wrote it under.
pub fn read_markdown_image(assets_dir: &Path, src: &str) -> AppResult<Vec<u8>> {
    let rel = markdown_asset_rel(src).ok_or_else(|| AppError::Parse("不支持的图片路径".into()))?;
    read_markdown_asset(assets_dir, &rel)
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
                let title = strip_inline_plain(&unquote(value));
                if !title.is_empty() {
                    result.title = Some(title);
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

/// Folds inline Markdown in a frontmatter value to plain text (e.g. a quoted
/// title that happens to carry emphasis markers).
fn strip_inline_plain(raw: &str) -> String {
    let arena = comrak::Arena::new();
    let options = comrak::Options::default();
    let root = comrak::parse_document(&arena, raw, &options);
    fn walk<'a>(node: &'a comrak::nodes::AstNode<'a>, out: &mut String) {
        for child in node.children() {
            let data = child.data();
            match &data.value {
                comrak::nodes::NodeValue::Text(value) => out.push_str(value),
                comrak::nodes::NodeValue::Code(code) => out.push_str(&code.literal),
                _ => {
                    drop(data);
                    walk(child, out);
                }
            }
        }
    }
    let mut text = String::new();
    walk(root, &mut text);
    text.trim().to_string()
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
/// title (frontmatter `title`, else a leading H1) alongside the other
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
    let body = lines[front.body_start.min(lines.len())..].join("\n");
    let title = markdown::first_h1_title(&body);
    (title, front)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::fixture;

    fn texts(raw: &RawChapter) -> Vec<&str> {
        raw.paragraphs.iter().map(String::as_str).collect()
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
        assert_eq!(chapters[1].title.as_deref(), Some("第二章"));
        assert_eq!(texts(&chapters[1]), ["正文丙"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_article_with_one_title_is_a_single_scrollable_chapter() {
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
    fn markdown_folds_syntax_into_plain_text() {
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
                "这是 重点、斜体、code、链接 与 。",
                "第一项",
                "已完成",
                "有序",
                "引用",
                "列 | 值",
                "a | b",
            ]
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_keeps_math_source_in_plain_text() {
        let dir = fixture::temp_dir("md-math");
        let path = dir.join("book.md");
        std::fs::write(
            &path,
            "# 公式\n\n行内 $\\sqrt{12}$ 与价格 $5 and $10。\n\n$$\na = b\n\n*c* 不是强调\n$$\n",
        )
        .expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        assert_eq!(chapters.len(), 1, "{chapters:?}");
        assert_eq!(
            texts(&chapters[0]),
            ["行内 \\sqrt{12} 与价格 $5 and $10。", "a = b\n\n*c* 不是强调"]
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_keeps_code_fences_verbatim_and_unsplit() {
        let dir = fixture::temp_dir("md-fence");
        let path = dir.join("book.md");
        std::fs::write(&path, "# 章\n\n```bash\n# 注释\n  echo **hi**\n\n尾\n```\n\n结束\n")
            .expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        assert_eq!(chapters.len(), 1, "{chapters:?}");
        assert_eq!(texts(&chapters[0]), ["# 注释", "  echo **hi**", "", "尾", "结束"]);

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

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_images_are_collected_and_copied_without_entering_text() {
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

        let extracted = extract_markdown(&md).expect("extract");
        let chapter = &extracted.chapters[0];
        assert_eq!(texts(chapter), ["前文"], "图片不进入正文段落");
        assert_eq!(
            extracted.images.iter().map(|image| image.dest.as_str()).collect::<Vec<_>>(),
            [
                "img/pic.png",
                "img/my%20pic.png",
                "img/missing.png",
                "https://example.com/a.png",
                "../secret.png",
            ]
        );
        assert_eq!(extracted.images[0].alt, "山景");

        let assets = dir.join("assets");
        let copied = copy_markdown_assets(&extracted.images, &md, &assets).expect("copy");
        assert_eq!(copied, ["img/pic.png", "img/my pic.png"]);
        assert_eq!(read_markdown_asset(&assets, "img/pic.png").expect("asset"), bytes);
        assert_eq!(read_markdown_asset(&assets, "img/my pic.png").expect("spaced"), bytes);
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

        let extracted = extract_markdown(&md).expect("extract");
        assert_eq!(extracted.chapters.len(), 1, "{:?}", extracted.chapters);
        let chapter = &extracted.chapters[0];
        assert_eq!(
            texts(chapter),
            ["见 链接、折叠 与 快捷。", "[未定义][nope]", "[site]: https://wrong.example"]
        );
        assert_eq!(extracted.images.len(), 1);
        assert_eq!(extracted.images[0].alt, "山景");
        assert_eq!(extracted.images[0].dest, "img/pic.png");

        let assets = dir.join("assets");
        let copied = copy_markdown_assets(&extracted.images, &md, &assets).expect("copy");
        assert_eq!(copied, ["img/pic.png"]);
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

        let extracted = extract_markdown(&md).expect("extract");
        let chapter = &extracted.chapters[0];
        assert!(
            chapter.paragraphs.is_empty(),
            "只有图片的块不产生正文段落：{:?}",
            chapter.paragraphs
        );
        assert_eq!(
            extracted.images,
            [
                MarkdownImage { alt: "列表图".into(), dest: "img/a.png".into() },
                MarkdownImage { alt: "引用图".into(), dest: "img/b.png".into() },
                MarkdownImage { alt: "标签图".into(), dest: "img/c.png".into() },
                MarkdownImage { alt: "远程图".into(), dest: "https://example.com/x.png".into() },
            ]
        );

        let assets = dir.join("assets");
        let copied = copy_markdown_assets(&extracted.images, &md, &assets).expect("copy");
        assert_eq!(copied, ["img/a.png", "img/b.png", "img/c.png"]);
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

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn markdown_decodes_entities_and_keeps_footnote_definitions() {
        let dir = fixture::temp_dir("md-entities");
        let path = dir.join("book.md");
        std::fs::write(
            &path,
            "# 章\n\nA&nbsp;B &amp; C &#20013; &#x6587; ==重点== 与未闭合 ==\n\n[^1]: 脚注内容\n",
        )
        .expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
        let chapter = &chapters[0];
        assert_eq!(texts(chapter), ["A\u{00A0}B & C 中 文 ==重点== 与未闭合 ==", "脚注内容"]);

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

        let extracted = extract_markdown(&md).expect("extract");
        assert!(extracted.chapters[0].paragraphs.is_empty());
        assert_eq!(extracted.images[0].dest, abs);

        let assets = dir.join("assets");
        let copied = copy_markdown_assets(&extracted.images, &md, &assets).expect("copy");
        assert_eq!(copied.len(), 1);
        let stored = copied[0].clone();
        assert!(stored.starts_with("external/"), "{stored}");
        assert!(is_safe_asset_path(&stored));
        assert_eq!(read_markdown_asset(&assets, &stored).expect("asset"), bytes);

        // Re-extraction from the library's copied source has no sibling image
        // anymore; the already-copied asset keeps the reference valid.
        std::fs::remove_file(&image).expect("remove original");
        let again = copy_markdown_assets(&extracted.images, &md, &assets).expect("copy again");
        assert_eq!(again.len(), 1, "已有资源不得丢失");
        assert_eq!(again[0], stored);
        // The rendered HTML still carries the original absolute `src`; the
        // reader resolves it to the copied external asset.
        assert_eq!(read_markdown_image(&assets, &abs).expect("absolute src"), bytes);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn windows_drive_absolute_image_paths_are_absolute_on_every_platform() {
        // A Markdown file exported on Windows carries `C:\...` even when the
        // library lives on macOS/Linux: it must be copied into the book's
        // assets, not dropped as an unsupported relative path.
        let backslash = r"C:\Users\me\Pictures\pic.png";
        let slash = "C:/Users/me/Pictures/pic.png";
        assert_eq!(local_image_path(backslash).as_deref(), Some(backslash));
        assert_eq!(local_image_path(slash).as_deref(), Some(slash));
        for raw in [backslash, slash] {
            let rel = markdown_asset_rel(raw).expect("rel");
            assert!(rel.starts_with("external/"), "{rel}");
            assert!(rel.ends_with(".png"), "{rel}");
            assert!(is_safe_asset_path(&rel), "{rel}");
        }
        // Remote and drive-relative targets stay rejected.
        assert_eq!(local_image_path("//host/share/pic.png"), None);
        assert_eq!(local_image_path("file:///C:/pic.png"), None);
        assert_eq!(local_image_path("C:pic.png"), None);
        assert_eq!(local_image_path(r"..\..\pic.png"), None);
    }

    #[test]
    fn markdown_staged_assets_are_preferred_for_absolute_images() {
        let dir = fixture::temp_dir("md-staged-image");
        let staged = dir.join("staged");
        let external_dir = staged.join("external");
        std::fs::create_dir_all(&external_dir).expect("dir");
        let bytes = vec![1u8, 1, 2, 3];
        let abs = "/nowhere/on/this/machine/cover.png";
        let stored = external_asset_rel(abs).expect("rel");
        std::fs::write(staged.join(&stored), &bytes).expect("staged asset");
        let md = staged.join("book.md");
        std::fs::write(&md, format!("# 章\n\n![图]({abs})\n")).expect("write");
        let extracted = extract_markdown(&md).expect("extract");
        let assets = dir.join("book.assets");
        let copied = copy_markdown_assets(&extracted.images, &md, &assets).expect("copy");
        assert_eq!(copied.len(), 1);
        assert_eq!(copied[0], stored);
        assert_eq!(read_markdown_asset(&assets, &stored).expect("asset"), bytes);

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
    fn markdown_gb18030_is_decoded_not_blanked() {
        let dir = fixture::temp_dir("md-gb18030");
        let path = dir.join("旧书.md");
        std::fs::write(&path, [0xd6, 0xd0, 0xce, 0xc4]).expect("write");

        let chapters = read_chapters(&path, BookFormat::Markdown).expect("read");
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
