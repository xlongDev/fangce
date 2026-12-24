//! PDF: one chapter per page, extracted as text.
//!
//! A PDF is fixed layout, so fidelity is not on offer: what the library stores
//! is the text of each page, which is what full-text search, the reader, the
//! voice and the assistant all consume. Layout, fonts and illustrations are
//! lost — say so rather than pretending otherwise.
//!
//! The parser is Chromium's PDFium, loaded at runtime from the shared library
//! `scripts/fetch-pdfium.mjs` fetches. The pure-Rust `pdf-extract` it replaced
//! (0.12.1, the latest) dropped CJK glyphs — 「序」「工」「年」 in a real book —
//! and left glyph spacing between characters, which broke search, summaries and
//! read-aloud.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use pdfium_render::prelude::{
    PdfDocument, PdfDocumentMetadataTagType, PdfPage, PdfPageTextChar, Pdfium, PdfiumError,
};

use super::{BookMetadata, RawChapter};

use crate::document::plain;
use crate::error::{AppError, AppResult};

/// `Pdfium` owns raw pointers (the platform font provider), so it is neither
/// `Send` nor `Sync`. The `thread_safe` crate feature wraps every FFI call in
/// one process-wide mutex, which is what makes a single shared instance sound
/// across the blocking worker threads that extract books.
struct SharedPdfium(Pdfium);
unsafe impl Send for SharedPdfium {}
unsafe impl Sync for SharedPdfium {}

/// Bound once: `pdfium-render` keeps its loaded library in a process-wide
/// cell, so `bind_to_library` succeeds exactly once per process.
static PDFIUM: OnceLock<Result<SharedPdfium, String>> = OnceLock::new();
/// The Tauri resource directory, registered from `lib.rs`'s setup hook so the
/// bundled library is found once the app is packaged.
static RESOURCE_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Records where the bundled PDFium library lives. Called once from Tauri
/// setup; tests and dev runs fall back to the vendored copy.
pub fn set_resource_dir(dir: PathBuf) {
    let _ = RESOURCE_DIR.set(dir);
}

/// The library file name inside the resource directory / vendor directory.
///
/// macOS ships one dylib per architecture under an arch-suffixed name because
/// the two release targets are both built on the same arm64 runner and both
/// land in the same resources map.
fn bundled_library_name() -> String {
    #[cfg(target_os = "macos")]
    {
        if cfg!(target_arch = "aarch64") {
            "libpdfium-arm64.dylib".into()
        } else {
            "libpdfium-x64.dylib".into()
        }
    }
    #[cfg(target_os = "windows")]
    {
        "pdfium.dll".into()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        "libpdfium.so".into()
    }
}

/// The name the downloaded vendor copy and non-macOS bundles use.
fn platform_library_name() -> String {
    #[cfg(target_os = "macos")]
    {
        "libpdfium.dylib".into()
    }
    #[cfg(target_os = "windows")]
    {
        "pdfium.dll".into()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        "libpdfium.so".into()
    }
}

fn dev_library_path() -> PathBuf {
    let key = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "mac-arm64",
        ("macos", _) => "mac-x64",
        ("windows", _) => "win-x64",
        _ => "linux-x64",
    };
    Path::new(env!("CARGO_MANIFEST_DIR")).join("vendor").join("pdfium").join(key)
}

fn library_path() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("FANGCE_PDFIUM_LIB") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Some(path);
        }
    }
    let bundled = bundled_library_name();
    let plain = platform_library_name();
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = RESOURCE_DIR.get() {
        candidates.push(dir.join("pdfium").join(&bundled));
        candidates.push(dir.join(&bundled));
        candidates.push(dir.join("pdfium").join(&plain));
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        candidates.push(dir.join("pdfium").join(&bundled));
        candidates.push(dir.join(&bundled));
        candidates.push(dir.join(&plain));
        // The `--mcp` CLI runs without Tauri setup, so on macOS it has to find
        // the resource bundle the way the app layout puts it next to the exe.
        candidates.push(dir.join("..").join("Resources").join("pdfium").join(&bundled));
    }
    candidates.push(dev_library_path().join(&plain));
    candidates.into_iter().find(|path| path.is_file())
}

fn pdfium() -> AppResult<&'static Pdfium> {
    let cell = PDFIUM.get_or_init(|| {
        let Some(path) = library_path() else {
            return Err(
                "找不到 PDF 引擎（libpdfium），请先运行 node scripts/fetch-pdfium.mjs".into()
            );
        };
        let bindings = Pdfium::bind_to_library(&path)
            .map_err(|err| format!("无法加载 PDF 引擎 {}：{err}", path.display()))?;
        Ok(SharedPdfium(Pdfium::new(bindings)))
    });
    match cell {
        Ok(shared) => Ok(&shared.0),
        Err(message) => Err(AppError::Message(message.clone())),
    }
}

const UNREADABLE: &str = "这份 PDF 无法解析，可能已损坏或被加密";

fn load(bytes: &[u8]) -> AppResult<PdfDocument<'_>> {
    let pdfium = pdfium()?;
    let opened = catch(|| pdfium.load_pdf_from_byte_slice(bytes, None))
        .ok_or_else(|| AppError::Parse(UNREADABLE.into()))?;
    opened.map_err(|err| {
        tracing::warn!(error = %err, "PDF 加载失败");
        AppError::Parse(UNREADABLE.into())
    })
}

pub fn read_metadata(path: &Path) -> AppResult<BookMetadata> {
    let bytes = std::fs::read(path)?;
    // One parse answers title, author and page count. Unlike the text pass,
    // this one supplies the page count that becomes the chapter index, so a
    // failed parse is an error here, not a fallback: degrading to a file-name
    // title would shelve a book with zero pages, which the reader cannot draw.
    let document = load(&bytes)?;
    let metadata = document.metadata();
    let field = |tag| {
        metadata
            .get(tag)
            .map(|value| value.value().trim().to_string())
            .filter(|value| !value.is_empty())
    };
    let title =
        field(PdfDocumentMetadataTagType::Title).unwrap_or_else(|| plain::title_from_stem(path));
    Ok(BookMetadata {
        title,
        authors: field(PdfDocumentMetadataTagType::Author).into_iter().collect(),
        page_count: Some(document.pages().len() as usize),
        ..Default::default()
    })
}

/// The chapter index for a fixed-layout book: one empty chapter per page.
///
/// Titles and nothing else. This is what the importer stores, because the
/// index is what the reader pages through and the page count is already in
/// hand; the text is what [`read_chapters`] adds, and that is the one part of
/// the import that is not cheap.
pub fn page_index(pages: usize) -> Vec<RawChapter> {
    (0..pages)
        .map(|index| RawChapter { title: Some(page_title(index)), paragraphs: Vec::new() })
        .collect()
}

fn page_title(index: usize) -> String {
    format!("第 {} 页", index + 1)
}

/// Turns every page into a chapter, keeping page numbers honest.
///
/// Blank pages are kept: dropping them would make the reader's page N differ
/// from the document's page N, which is the one thing a PDF reader must not do.
///
/// Text is optional. A page whose text cannot be read (an image-only page, a
/// font PDFium cannot map) becomes an empty paragraph list, not an error: a
/// PDF is fixed layout, so the reader draws the pages with pdf.js and only
/// needs the count. The text, when there is any, feeds search and the
/// assistant; when there is none the book still opens and reads.
///
/// This is the expensive half — a full decode of every content stream — so the
/// importer does not call it. It writes [`page_index`] instead and
/// `chapters::backfill` comes back for the text.
pub fn read_chapters(path: &Path) -> AppResult<Vec<RawChapter>> {
    let bytes = std::fs::read(path)?;
    let document = load(&bytes)?;
    let pages: Vec<String> = document.pages().iter().map(|page| page_text(&page)).collect();
    if pages.is_empty() {
        return Err(AppError::Parse(UNREADABLE.into()));
    }

    Ok(pages
        .into_iter()
        .enumerate()
        .map(|(index, page)| RawChapter {
            title: Some(page_title(index)),
            paragraphs: paragraphs_of(&page),
        })
        .collect())
}

/// One positioned glyph on a page, in PDF points (origin bottom-left).
struct Glyph {
    ch: char,
    x: f32,
    y: f32,
    left: f32,
    right: f32,
    size: f32,
}

/// One page's text as visual lines, top to bottom.
///
/// `PdfPageText::all()` returns characters in content-stream order and without
/// line structure: a footer drawn first lands before the title, and every line
/// runs into the next. Walking the characters instead gives each glyph's
/// origin and size, so [`lines_from_glyphs`] can rebuild lines in reading
/// order; [`reflow`] then turns those lines into paragraphs.
fn page_text(page: &PdfPage<'_>) -> String {
    let glyphs = match catch(|| collect_glyphs(page)) {
        Some(Ok(glyphs)) => glyphs,
        Some(Err(err)) => {
            tracing::warn!(error = %err, "PDF 页面文本读取失败，按空白页处理");
            return String::new();
        }
        None => {
            tracing::warn!("PDF 页面文本读取 panic，按空白页处理");
            return String::new();
        }
    };
    lines_from_glyphs(glyphs).join("\n")
}

fn collect_glyphs(page: &PdfPage<'_>) -> Result<Vec<Glyph>, PdfiumError> {
    let text = page.text()?;
    let mut glyphs = Vec::new();
    for item in text.chars().iter() {
        collect_glyph(&item, &mut glyphs);
    }
    Ok(glyphs)
}

fn collect_glyph(item: &PdfPageTextChar<'_>, out: &mut Vec<Glyph>) {
    let Some(ch) = item.unicode_char() else { return };
    if ch == '\r' || ch == '\n' || ch == '\t' {
        return;
    }
    let Ok((x, y)) = item.origin() else { return };
    let size = item.scaled_font_size().value.max(1.0);
    let (left, right) = match item.loose_bounds() {
        Ok(bounds) => (bounds.left().value, bounds.right().value),
        Err(_) => (x.value, x.value + size),
    };
    out.push(Glyph { ch, x: x.value, y: y.value, left, right, size });
}

/// Rebuilds printed lines from positioned glyphs.
///
/// Lines run top to bottom (PDF y grows upward), glyphs within a line left to
/// right. A glyph joins the current line while its baseline is within half an
/// em of the line's; a horizontal gap wider than a quarter em between glyph
/// bounds is restored as a space (some PDFs position words with `TJ` offsets
/// and never draw a space glyph). CJK tracking spaces this introduces are
/// removed later by [`collapse_glyph_spacing`].
fn lines_from_glyphs(mut glyphs: Vec<Glyph>) -> Vec<String> {
    glyphs.sort_by(|a, b| b.y.total_cmp(&a.y).then_with(|| a.x.total_cmp(&b.x)));
    let mut groups: Vec<Vec<Glyph>> = Vec::new();
    for glyph in glyphs {
        let joins = groups.last().is_some_and(|line| {
            let baseline = line[0].y;
            let size = line.iter().map(|g| g.size).fold(glyph.size, f32::max);
            (glyph.y - baseline).abs() <= 0.5 * size
        });
        if joins {
            groups.last_mut().expect("checked above").push(glyph);
        } else {
            groups.push(vec![glyph]);
        }
    }
    groups
        .into_iter()
        .map(|mut line| {
            line.sort_by(|a, b| a.x.total_cmp(&b.x));
            let mut text = String::new();
            let mut last_right = f32::NAN;
            let mut last_size = 0f32;
            for glyph in line {
                if last_right.is_finite()
                    && glyph.left - last_right > 0.25 * glyph.size.min(last_size)
                    && !text.ends_with(' ')
                    && glyph.ch != ' '
                {
                    text.push(' ');
                }
                text.push(glyph.ch);
                last_right = glyph.right.max(glyph.x);
                last_size = glyph.size;
            }
            text
        })
        .filter(|line| !line.trim().is_empty())
        .collect()
}

/// `catch_unwind` in one line: `None` when the closure panicked. PDFium is C++
/// and should not panic, but a bug in the wrapper or an unexpected parser state
/// must not take a whole import batch down with it.
///
/// It only works while unwinding is on: under `panic = "abort"` there is
/// nothing to catch and the process dies instead. Pin the profile here, next to
/// the thing that depends on it.
#[cfg(not(panic = "unwind"))]
compile_error!(
    "release 不能用 panic=\"abort\"：pdf.rs 靠 catch_unwind 兜住提取过程的 panic，abort 下它不生效"
);
fn catch<T>(f: impl FnOnce() -> T) -> Option<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).ok()
}

/// Splits a page's text into paragraphs.
///
/// The extractor hands over printed lines, not paragraphs: a sentence that
/// wraps across two visual lines arrives as two lines, and a CJK line set with
/// extra tracking arrives with a space between every glyph ("一 觉 醒 来").
/// Kept as-is, the first splits a sentence at every line end and the second
/// makes the voice read one character at a time. [`reflow`] joins wrapped
/// lines and removes the glyph spacing; this is where a page becomes readable
/// paragraphs.
fn paragraphs_of(page: &str) -> Vec<String> {
    let lines: Vec<String> = page.lines().map(str::to_string).collect();
    reflow(&lines)
}

/// Turns a page's extracted lines into paragraphs.
///
/// Two cleanups, both lossless for reading order:
///
/// * **Glyph spacing** — a space between single-character tokens ("最 恐 怖 的
///   事", "A I", "1 0") or beside a CJK character is layout, not a word break,
///   and is dropped. Word spaces between Latin words survive.
/// * **Wrapped lines** — a line that is not short (compared with the page's
///   median line) and does not end a sentence continues into the next line.
///   Short lines are headings or the last line of a paragraph and start their
///   own; a line ending in 。！？!?… closes its paragraph.
/// * **Folios** — a bare page number at either end of the page is dropped
///   before lines are joined, so the voice neither opens the page with "3"
///   nor has it swallowed by the wrapped last line.
///
/// `ponytail:` layout is gone by the time this runs, so the short-line test is
/// a heuristic (median, not a measured column width). A running header or a
/// long heading can still join the paragraph under it; that only affects the
/// spoken text, never the rendered page.
pub fn reflow(lines: &[String]) -> Vec<String> {
    let mut clean: Vec<String> = lines
        .iter()
        .map(|line| collapse_glyph_spacing(line))
        .filter(|line| !line.is_empty())
        .collect();
    if clean.is_empty() {
        return Vec::new();
    }
    // A page number is drawn as its own text run at the top or bottom of the
    // page. Drop it before joining lines, or a wrapped last line swallows it
    // ("…后台工作，3"). A lone number at either end is a folio, not prose.
    if clean.len() > 1 && clean.first().is_some_and(|line| is_page_number(line)) {
        clean.remove(0);
    }
    while clean.len() > 1 && clean.last().is_some_and(|line| is_page_number(line)) {
        clean.pop();
    }
    let mut lengths: Vec<usize> = clean.iter().map(|line| line.chars().count()).collect();
    lengths.sort_unstable();
    let median = lengths[lengths.len() / 2];
    // `max(…, 16)` keeps a title or a name ("最恐怖的事", "伍水良") its own
    // paragraph even on a page of long paragraphs.
    let floor = (median * 6 / 10).max(16);
    let mut out: Vec<String> = Vec::new();
    let mut current: Option<String> = None;
    let mut last_len = 0usize;
    for line in clean {
        let len = line.chars().count();
        match current.as_mut() {
            None => current = Some(line),
            Some(acc) => {
                if !ends_sentence(acc) && last_len >= floor {
                    let a = acc.chars().next_back().unwrap_or(' ');
                    let b = line.chars().next().unwrap_or(' ');
                    if !is_cjk(a) && !is_cjk(b) {
                        acc.push(' ');
                    }
                    acc.push_str(&line);
                } else {
                    out.push(std::mem::replace(acc, line));
                }
            }
        }
        last_len = len;
    }
    if let Some(acc) = current {
        out.push(acc);
    }
    out
}

/// A bare folio: digits only, at most four of them. Roman numerals are left
/// alone — "iv" can be a word, and front matter is rare in the read-aloud path.
fn is_page_number(paragraph: &str) -> bool {
    let text = paragraph.trim();
    !text.is_empty() && text.len() <= 4 && text.chars().all(|c| c.is_ascii_digit())
}

/// Drops the spaces a letter-spaced PDF line arrives with while keeping real
/// word spaces. A space goes when both neighbours are single-character tokens,
/// or either side is CJK, or the neighbours are Latin letters/digits flanked
/// by CJK ("是：A I越" → "是：AI越") — each is a letter-spaced run, not
/// phrasing.
fn collapse_glyph_spacing(line: &str) -> String {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    let Some(first) = tokens.first() else { return String::new() };
    let mut out = String::from(*first);
    for pair in tokens.windows(2) {
        let (prev, cur) = (pair[0], pair[1]);
        let (Some(a), Some(b)) = (prev.chars().next_back(), cur.chars().next()) else {
            continue;
        };
        let both_single = prev.chars().count() == 1 && cur.chars().count() == 1;
        let mut drop = both_single || is_cjk(a) || is_cjk(b);
        if !drop && a.is_ascii_alphanumeric() && b.is_ascii_alphanumeric() {
            let before = prev.chars().rev().nth(1);
            let after = cur.chars().nth(1);
            drop = before.is_some_and(is_cjk) || after.is_some_and(is_cjk);
        }
        if !drop {
            out.push(' ');
        }
        out.push_str(cur);
    }
    out
}

/// CJK scripts and their punctuation: the characters whose spacing is layout.
fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x2010..=0x2027 | 0x3000..=0x303F | 0x3040..=0x30FF | 0x3400..=0x9FFF
            | 0xF900..=0xFAFF | 0xFF00..=0xFFEF
    )
}

fn is_terminal(c: char) -> bool {
    matches!(c, '。' | '！' | '？' | '!' | '?' | '…')
}

/// Whether a line closes its sentence — a terminal mark, optionally followed
/// by a closing quote or bracket (so a quote ending on its own line stays with
/// the sentence it belongs to).
fn ends_sentence(line: &str) -> bool {
    let mut chars = line.chars().rev();
    let Some(last) = chars.next() else { return true };
    if matches!(last, '”' | '’' | '」' | '』' | '）' | ')' | '》' | '】' | '"') {
        return chars.next().is_some_and(is_terminal);
    }
    is_terminal(last)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_are_rebuilt_top_to_bottom_and_restore_word_gaps() {
        // Two printed lines; the lower line (smaller PDF y) is read second
        // even though it was painted first, and the gap between "Hello" and
        // "world" is a TJ offset with no space glyph.
        let glyph =
            |ch: char, x: f32, y: f32| Glyph { ch, x, y, left: x, right: x + 8.0, size: 10.0 };
        let mut glyphs: Vec<Glyph> = Vec::new();
        // Painted out of order on purpose.
        for (i, ch) in "world".chars().enumerate() {
            glyphs.push(glyph(ch, 60.0 + i as f32 * 8.0, 100.0));
        }
        for (i, ch) in "Hello".chars().enumerate() {
            glyphs.push(glyph(ch, 0.0 + i as f32 * 8.0, 100.0));
        }
        for (i, ch) in "second line".chars().enumerate() {
            glyphs.push(glyph(ch, i as f32 * 8.0, 80.0));
        }
        assert_eq!(lines_from_glyphs(glyphs), ["Hello world", "second line"]);
    }

    #[test]
    fn blank_lines_become_paragraph_breaks() {
        assert_eq!(
            paragraphs_of("第一段\n\n  第二段  \n\n\n第三段\n"),
            ["第一段", "第二段", "第三段"]
        );
    }

    #[test]
    fn a_page_of_only_whitespace_has_no_paragraphs() {
        assert!(paragraphs_of("\n\n   \n").is_empty());
    }

    #[test]
    fn glyph_spacing_is_dropped_but_word_spaces_survive() {
        assert_eq!(collapse_glyph_spacing("最 恐 怖 的 事"), "最恐怖的事");
        assert_eq!(
            collapse_glyph_spacing("一 觉 醒 来 ， 发 现 现 在 的 A I 只 是 一 场 梦"),
            "一觉醒来，发现现在的AI只是一场梦"
        );
        assert_eq!(
            collapse_glyph_spacing("回到咱们的工作里，值得追问的是：A I越来越能"),
            "回到咱们的工作里，值得追问的是：AI越来越能"
        );
        assert_eq!(
            collapse_glyph_spacing("2026年4月底的一个周末，我把3台Mac mini带回了家"),
            "2026年4月底的一个周末，我把3台Mac mini带回了家"
        );
        assert_eq!(
            collapse_glyph_spacing("甘犁（Li Gan）在一篇论文中"),
            "甘犁（Li Gan）在一篇论文中"
        );
    }

    #[test]
    fn wrapped_lines_join_into_one_paragraph_and_quotes_stay_with_their_sentence() {
        // A real page from a CJK PDF: the quote ends on a line of its own, and
        // the old one-line-per-paragraph split left the closing "”" as a
        // separate utterance — Edge returns no audio for punctuation alone.
        let page = "3\n言\n最 恐 怖 的 事\n\
            不久前，有朋友问我：“你现在能想到的最恐怖的事情是什么？”\n\
            我不假思索地回答：“一 觉 醒 来 ， 发 现 现 在 的 A I 只 是 一 场 梦 ， 作 方 式 一 下\n\
            回 到 了 1 0 前 。 ”\n\
            对！没有AI可用，是现在的我能想到的世界上最恐怖的事情。";
        assert_eq!(
            paragraphs_of(page),
            [
                "言",
                "最恐怖的事",
                "不久前，有朋友问我：“你现在能想到的最恐怖的事情是什么？”",
                "我不假思索地回答：“一觉醒来，发现现在的AI只是一场梦，作方式一下回到了10前。”",
                "对！没有AI可用，是现在的我能想到的世界上最恐怖的事情。",
            ]
        );
    }

    #[test]
    fn a_page_number_at_either_end_is_dropped_but_body_numbers_stay() {
        assert_eq!(
            paragraphs_of("12\n标题\n\n正文第一段。\n\n结尾一段。\n\n13"),
            ["标题", "正文第一段。", "结尾一段。"]
        );
        // A number that is part of the prose is untouched.
        assert_eq!(paragraphs_of("正文第一段。\n\n3年前的我。"), ["正文第一段。", "3年前的我。"]);
    }

    #[test]
    fn latin_lines_joined_across_a_wrap_keep_their_word_space() {
        let lines: Vec<String> =
            ["the quick brown fox jumps over", "the lazy dog in the yard today"]
                .iter()
                .map(|line| line.to_string())
                .collect();
        assert_eq!(
            reflow(&lines),
            ["the quick brown fox jumps over the lazy dog in the yard today"]
        );
    }

    #[test]
    fn every_page_becomes_a_numbered_chapter() {
        // Latin text only: a hand-written string literal has no ToUnicode map,
        // so anything outside the font's single-byte encoding comes back as
        // noise. Real CJK PDFs ship that map and extract correctly.
        let dir = crate::document::fixture::temp_dir("pdf-pages");
        let path = crate::document::fixture::write_pdf(
            &dir,
            "book.pdf",
            &["Text of page one", "Text of page two"],
            Some("PDF Title"),
        );

        let chapters = read_chapters(&path).expect("chapters");
        assert_eq!(chapters.len(), 2, "{chapters:?}");
        assert_eq!(chapters[0].title.as_deref(), Some("第 1 页"));
        assert!(
            chapters[0].paragraphs.iter().any(|p| p.contains("page one")),
            "{:?}",
            chapters[0].paragraphs
        );
        assert!(
            chapters[1].paragraphs.iter().any(|p| p.contains("page two")),
            "{:?}",
            chapters[1].paragraphs
        );

        let metadata = read_metadata(&path).expect("metadata");
        assert_eq!(metadata.title, "PDF Title");
        assert_eq!(metadata.authors, ["fixture"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_pdf_without_an_info_dictionary_falls_back_to_the_file_name() {
        let dir = crate::document::fixture::temp_dir("pdf-noinfo");
        let path = crate::document::fixture::write_pdf(&dir, "报告.pdf", &["正文"], None);

        assert_eq!(read_metadata(&path).expect("metadata").title, "报告");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_pdf_without_extractable_text_still_indexes_every_page() {
        // The regression this guards: a real 413-page book whose every page
        // extracts to an empty string — unmappable fonts — used to be rejected
        // as "probably a scan", which left the book shelved with no chapters and
        // unopenable. A fixed-layout book only needs its page count to open.
        let dir = crate::document::fixture::temp_dir("pdf-blank");
        let path = crate::document::fixture::write_pdf(&dir, "blank.pdf", &["", "", ""], None);

        let chapters = read_chapters(&path).expect("chapters");
        assert_eq!(chapters.len(), 3, "{chapters:?}");
        assert!(chapters.iter().all(|chapter| chapter.paragraphs.is_empty()));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_file_that_is_not_a_pdf_fails_with_a_parse_error() {
        let dir = crate::document::fixture::temp_dir("pdf-bad");
        let path = dir.join("book.pdf");
        std::fs::write(&path, b"definitely not a pdf").expect("write");

        let err = read_chapters(&path).expect_err("必须报错");
        assert!(err.to_string().starts_with("parse error:"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_file_that_is_not_a_pdf_fails_metadata_read_too() {
        let dir = crate::document::fixture::temp_dir("pdf-bad-meta");
        let path = dir.join("book.pdf");
        std::fs::write(&path, b"definitely not a pdf").expect("write");

        let err = read_metadata(&path).expect_err("必须报错");
        assert!(err.to_string().starts_with("parse error:"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_missing_pdf_reports_source_missing_from_the_shared_reader() {
        let dir = crate::document::fixture::temp_dir("pdf-missing-meta");
        let path = dir.join("gone.pdf");

        let err = crate::document::read_metadata(&path, crate::document::BookFormat::Pdf)
            .expect_err("必须报错");
        assert!(err.to_string().contains("源文件缺失"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }
}
