//! PDF: one chapter per page, extracted as text.
//!
//! A PDF is fixed layout, so fidelity is not on offer: what the library stores
//! is the text of each page, which is what full-text search, the reader, the
//! voice and the assistant all consume. Layout, fonts and illustrations are
//! lost — say so rather than pretending otherwise.

use std::path::Path;

use super::{BookMetadata, RawChapter};

use crate::document::plain;
use crate::error::{AppError, AppResult};

pub fn read_metadata(path: &Path) -> AppResult<BookMetadata> {
    let bytes = std::fs::read(path)?;
    // One parse answers all three questions. `load_mem` is the expensive half
    // of this module on a large file (327 ms for 21 MB) and it used to run once
    // per field, so reading a title and an author cost 645 ms.
    //
    // Through `catch`, like every other call into pdf-extract: the parse walks
    // the same font tables the extraction does, so a file that panics one
    // panics the other. Unlike the text pass, though, this parse also supplies
    // the page count that becomes the chapter index. Silently degrading to a
    // file-name title would shelve a book with zero pages — the reader cannot
    // draw those — so a failed parse is an error here, not a fallback.
    let document = catch(|| pdf_extract::Document::load_mem(&bytes))
        .and_then(Result::ok)
        .ok_or_else(|| AppError::Parse("这份 PDF 无法解析，可能已损坏或被加密".into()))?;

    let title = info_field(&document, b"Title").unwrap_or_default();
    // Most PDFs carry no usable Info dictionary; the file name is the honest
    // fallback for this module's own contract (the shelf repeats the guard, but
    // `pdf::read_metadata` is also tested on its own).
    let title = if title.trim().is_empty() { plain::title_from_stem(path) } else { title };
    Ok(BookMetadata {
        title,
        authors: info_field(&document, b"Author").into_iter().collect(),
        // Free from the same parse, and the importer needs it: for a PDF the
        // page count *is* the chapter index.
        page_count: Some(document.get_pages().len()),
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
/// Text is optional. pdf-extract matches each font to Unicode and returns an
/// empty string for fonts it cannot map — measured on a real 413-page book
/// whose every page came back blank while its structure parsed fine — and a
/// malformed file can make it panic outright. Neither may cost the reader its
/// page index: a PDF is fixed layout, so the reader draws the pages with
/// pdf.js and only needs the count. The text, when there is any, feeds search
/// and the assistant; when there is none the book still opens and reads.
///
/// This is the expensive half — a full decode of every content stream, 974 ms
/// on a 756-page file — so the importer does not call it. It writes
/// [`page_index`] instead and `chapters::backfill` comes back for the text.
pub fn read_chapters(path: &Path) -> AppResult<Vec<RawChapter>> {
    let bytes = std::fs::read(path)?;
    let pages = page_texts(&bytes);
    if pages.is_empty() {
        return Err(AppError::Parse("这份 PDF 无法解析，可能已损坏或被加密".into()));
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

/// Per-page text, or one blank entry per page when the text cannot be read.
///
/// Falls back to the structural page count (`Document::get_pages`) so a PDF
/// whose text is unmappable — or whose extraction errored or panicked — still
/// yields the right number of pages and therefore still opens.
fn page_texts(bytes: &[u8]) -> Vec<String> {
    if let Some(Ok(pages)) = catch(|| pdf_extract::extract_text_from_mem_by_pages(bytes))
        && !pages.is_empty()
    {
        return pages;
    }
    tracing::warn!("PDF 文本提取失败，仅按页建立索引");
    let count = catch(|| pdf_extract::Document::load_mem(bytes))
        .and_then(Result::ok)
        .map(|document| document.get_pages().len())
        .unwrap_or(0);
    vec![String::new(); count]
}

/// `catch_unwind` in one line: `None` when the closure panicked. A malformed
/// PDF can make pdf-extract panic, and one bad file must not abort a whole
/// import batch, so every call into it goes through here.
///
/// It only works while unwinding is on: under `panic = "abort"` there is
/// nothing to catch and the process dies instead — which is exactly how one
/// Type0 font with a non-Identity encoding took the app down (SIGABRT) on a
/// release build. Pin the profile here, next to the thing that depends on it.
#[cfg(not(panic = "unwind"))]
compile_error!(
    "release 不能用 panic=\"abort\"：pdf.rs 靠 catch_unwind 兜住 pdf-extract 的 panic，abort 下它不生效"
);
fn catch<T>(f: impl FnOnce() -> T) -> Option<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).ok()
}

/// Splits a page's text into paragraphs.
///
/// pdf-extract emits one line per positioned text run, not one per paragraph:
/// a sentence that wraps across two visual lines arrives as two lines, and a
/// CJK line set with extra tracking arrives with a space between every glyph
/// ("一 觉 醒 来"). Kept as-is, the first splits a sentence at every line end
/// and the second makes the voice read one character at a time. [`reflow`]
/// joins wrapped lines and removes the glyph spacing; this is where a page
/// becomes readable paragraphs.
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
/// * **Folios** — a bare page number at either end of the page is dropped so
///   the voice does not read "3" before the title.
///
/// `ponytail:` layout is gone by the time this runs, so the short-line test is
/// a heuristic (median, not a measured column width). A running header or a
/// long heading can still join the paragraph under it; that only affects the
/// spoken text, never the rendered page.
pub fn reflow(lines: &[String]) -> Vec<String> {
    let clean: Vec<String> = lines
        .iter()
        .map(|line| collapse_glyph_spacing(line))
        .filter(|line| !line.is_empty())
        .collect();
    if clean.is_empty() {
        return Vec::new();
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
    // A page number is drawn as its own text run, often before the title in
    // content-stream order. Left in, the voice opens every page with "3". A
    // lone number at either end of a page is a folio, not prose.
    if out.len() > 1 && out.first().is_some_and(|p| is_page_number(p)) {
        out.remove(0);
    }
    while out.len() > 1 && out.last().is_some_and(|p| is_page_number(p)) {
        out.pop();
    }
    out
}

/// A bare folio: digits only, at most four of them. Roman numerals are left
/// alone — "iv" can be a word, and front matter is rare in the read-aloud path.
fn is_page_number(paragraph: &str) -> bool {
    let text = paragraph.trim();
    !text.is_empty() && text.len() <= 4 && text.chars().all(|c| c.is_ascii_digit())
}

/// Drops the spaces pdf-extract puts between glyphs while keeping real word
/// spaces. A space goes when both neighbours are single-character tokens, or
/// either side is CJK, or the neighbours are Latin letters/digits flanked by
/// CJK ("是：A I越" → "是：AI越") — each is a letter-spaced run, not phrasing.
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

/// Reads a field out of the PDF Info dictionary, when there is one.
///
/// Takes the parsed document rather than its bytes: parsing is the caller's,
/// and one document answers every field.
fn info_field(document: &pdf_extract::Document, key: &[u8]) -> Option<String> {
    // `/Info` is almost always an indirect reference, which has to be followed
    // to reach the dictionary itself.
    let object = document.trailer.get(b"Info").ok()?;
    let info = match object.as_dict() {
        Ok(dictionary) => dictionary,
        Err(_) => document.get_object(object.as_reference().ok()?).ok()?.as_dict().ok()?,
    };
    let value = info.get(key).ok()?;
    let text = pdf_extract::decode_text_string(value).ok()?;
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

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
