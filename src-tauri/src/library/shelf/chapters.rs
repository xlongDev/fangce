//! Chapter persistence: the reader engine's working set.
//!
//! Chapters are plain text split at import time. The reader loads one chapter
//! at a time and maps a global progress fraction onto a chapter using the
//! `chars` counts, so no content is ever fetched just to know where to resume.

use std::path::Path;

use rusqlite::{Connection, Transaction, params};
use serde::Serialize;

use crate::db::Library;
use crate::document::{self, BookFormat, ParagraphStyle, RawChapter};
use crate::error::AppResult;
use crate::library::repository;

/// One chapter row, ready to hand to the frontend without its body.
#[derive(specta::Type, Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterMeta {
    pub idx: usize,
    pub title: String,
    /// Character count of the whole chapter, used for progress mapping.
    pub chars: usize,
    /// Sub-headings (`##`..`######`) inside a Markdown chapter, in reading
    /// order, so the TOC can offer a section outline without loading bodies.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sections: Vec<ChapterSection>,
}

/// One heading inside a chapter's body.
#[derive(specta::Type, Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterSection {
    pub title: String,
    /// Paragraph index the heading sits at, for jumping within the chapter.
    pub para: usize,
    /// Nesting depth below the chapter: `1` for `##`, `2` for `###`, …
    pub depth: u8,
}

/// A single chapter's body, returned by the reader.
#[derive(specta::Type, Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterContent {
    pub idx: usize,
    pub title: String,
    pub paragraphs: Vec<String>,
    /// Block/inline formatting aligned with `paragraphs`. Empty for formats
    /// with no styles of their own and for rows stored before styles existed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub styles: Vec<ParagraphStyle>,
}

/// One in-book image: the chapter it sits in and its archive entry path.
#[derive(specta::Type, Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookImage {
    pub chapter_idx: usize,
    pub path: String,
}

/// Inserts every extracted chapter for a book. Called inside the import
/// transaction so a book and its chapters are atomic.
pub fn insert(tx: &Transaction<'_>, book_id: &str, chapters: &[RawChapter]) -> AppResult<()> {
    for (index, chapter) in chapters.iter().enumerate() {
        let title = chapter
            .title
            .clone()
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| crate::document::untitled_section(index + 1));
        let content = chapter.paragraphs.join("\n");
        let chars = content.chars().count();
        let styles = if chapter.styles.is_empty() {
            None
        } else {
            Some(serde_json::to_string(&chapter.styles)?)
        };
        tx.execute(
            "INSERT INTO chapters (book_id, idx, title, content, chars, styles) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![book_id, index as i64, title, content, chars as i64, styles],
        )?;
    }
    Ok(())
}

/// Replaces every stored chapter with a fresh extraction of the source file.
///
/// Chapters are derived data, so a re-import of an unchanged file (deduped by
/// content hash) still refreshes them — healing books imported before a parser
/// fix, such as the one that started keeping images.
pub fn replace(tx: &Transaction<'_>, book_id: &str, chapters: &[RawChapter]) -> AppResult<()> {
    tx.execute("DELETE FROM chapters WHERE book_id = ?1", params![book_id])?;
    // A re-extraction can put different text at the same idx with the same
    // length, which is exactly what the graph cache's invalidation key misses.
    tx.execute("DELETE FROM graph_extractions WHERE book_id = ?1", params![book_id])?;
    insert(tx, book_id, chapters)
}

/// Chapter metadata in reading order, without the bodies.
pub fn list(conn: &Connection, book_id: &str) -> AppResult<Vec<ChapterMeta>> {
    // Read the light columns first, then fetch bodies only for chapters that
    // actually carry Markdown styles — a novel's text never has to be pulled
    // into memory just to build the table of contents.
    let raw: Vec<(usize, String, usize, Option<String>)> = {
        let mut stmt = conn.prepare(
            "SELECT idx, title, chars, styles FROM chapters WHERE book_id = ?1 ORDER BY idx",
        )?;
        let mut rows = stmt.query(params![book_id])?;
        let mut raw = Vec::new();
        while let Some(row) = rows.next()? {
            raw.push((
                row.get::<_, i64>(0)? as usize,
                row.get(1)?,
                row.get::<_, i64>(2)? as usize,
                row.get(3)?,
            ));
        }
        raw
    };
    let mut chapters = Vec::with_capacity(raw.len());
    for (idx, title, chars, styles) in raw {
        let sections = match styles.as_deref().map(serde_json::from_str::<Vec<ParagraphStyle>>) {
            Some(Ok(styles)) if styles.iter().any(|style| is_section_kind(&style.kind)) => {
                let content: Option<String> = conn
                    .query_row(
                        "SELECT content FROM chapters WHERE book_id = ?1 AND idx = ?2",
                        params![book_id, idx as i64],
                        |row| row.get(0),
                    )
                    .ok();
                sections_of(&styles, content.as_deref().unwrap_or(""))
            }
            _ => Vec::new(),
        };
        chapters.push(ChapterMeta { idx, title, chars, sections });
    }
    Ok(chapters)
}

fn is_section_kind(kind: &str) -> bool {
    matches!(kind, "h2" | "h3" | "h4" | "h5" | "h6")
}

/// Turns a chapter's style list into the headings the TOC shows.
fn sections_of(styles: &[ParagraphStyle], content: &str) -> Vec<ChapterSection> {
    let paragraphs: Vec<&str> = content.split('\n').collect();
    styles
        .iter()
        .enumerate()
        .filter_map(|(para, style)| {
            let level: u8 = match style.kind.as_str() {
                "h2" => 2,
                "h3" => 3,
                "h4" => 4,
                "h5" => 5,
                "h6" => 6,
                _ => return None,
            };
            let title = paragraphs.get(para).map(|text| text.trim()).unwrap_or("");
            if title.is_empty() {
                return None;
            }
            Some(ChapterSection { title: title.to_string(), para, depth: level - 1 })
        })
        .collect()
}

/// The body of one chapter, split back into paragraphs, or `None` when the
/// book or chapter does not exist.
pub fn content(conn: &Connection, book_id: &str, idx: usize) -> AppResult<Option<ChapterContent>> {
    let found: Option<(String, String, Option<String>)> = conn
        .query_row(
            "SELECT title, content, styles FROM chapters WHERE book_id = ?1 AND idx = ?2",
            params![book_id, idx as i64],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .ok();
    let Some((title, content, styles)) = found else { return Ok(None) };
    let paragraphs = content.split('\n').map(str::to_string).collect();
    // A malformed style blob must never stop the text from being read; the
    // chapter simply falls back to plain paragraphs.
    let styles = styles
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Vec<ParagraphStyle>>(raw).ok())
        .unwrap_or_default();
    Ok(Some(ChapterContent { idx, title, paragraphs, styles }))
}

/// Every image in a book, in reading order: one row per image marker line.
///
/// Powers the lightbox's book-wide browsing; the reader only has the current
/// chapter's body in memory, so this scans the stored chapter text instead.
pub fn images(conn: &Connection, book_id: &str) -> AppResult<Vec<BookImage>> {
    let mut stmt =
        conn.prepare("SELECT idx, content FROM chapters WHERE book_id = ?1 ORDER BY idx")?;
    let mut rows = stmt.query(params![book_id])?;
    let mut images = Vec::new();
    while let Some(row) = rows.next()? {
        let idx = row.get::<_, i64>(0)? as usize;
        let content: String = row.get(1)?;
        for line in content.split('\n') {
            if let Some(path) = line.strip_prefix(document::IMAGE_PARAGRAPH_PREFIX) {
                images.push(BookImage { chapter_idx: idx, path: path.to_string() });
            }
        }
    }
    Ok(images)
}

/// Number of chapters for a book; `0` for books imported before Phase 3.
pub fn count(conn: &Connection, book_id: &str) -> AppResult<usize> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM chapters WHERE book_id = ?1",
        params![book_id],
        |row| row.get(0),
    )?;
    Ok(count as usize)
}

/// Total characters across a book's chapters.
///
/// The cheap invalidation key for anything derived from the whole text: a
/// re-extracted chapter changes the sum, and a derived artifact that outlived
/// the text it describes is worse than none.
pub fn total_chars(conn: &Connection, book_id: &str) -> AppResult<i64> {
    let total: i64 = conn.query_row(
        "SELECT COALESCE(SUM(chars), 0) FROM chapters WHERE book_id = ?1",
        params![book_id],
        |row| row.get(0),
    )?;
    Ok(total)
}

/// Extracts a deferred book's chapter text, then clears the flag that asked
/// for it. A no-op for every book that was not deferred, which is all of them
/// except PDFs.
///
/// The importer stores a PDF's page index but not its text, because the text is
/// one full decode of the document (974 ms on a 756-page file, 98% of the
/// import) and nothing on the shelf needs it yet. This is where it comes back:
/// the importer runs it on a background thread so the book is searchable
/// moments after it lands, and [`content_ready`] / [`ensure_text`] run it again
/// whenever a *consumer of the words* touches a book whose backfill never
/// finished — so the deferral is a delay, never a loss.
///
/// What deliberately does *not* call this: [`ensure`], the reader's TOC. The
/// TOC is only the page index, and the reader asks for it and the first chapter
/// in parallel on mount — routing the backfill through the TOC put a full
/// decode in front of "正在打开…" on a freshly imported PDF, which is the
/// import delay again, moved one click later rather than removed.
pub fn backfill(library: &Library, book_id: &str) -> AppResult<()> {
    if !library.with(|conn| repository::chapters_pending(conn, book_id))? {
        return Ok(());
    }

    let (path, format) = library.with(|conn| repository::source(conn, book_id))?;
    let mut raw = document::read_chapters(Path::new(&path), format)?;
    if format == BookFormat::Markdown {
        let assets_dir = library.books_dir().join(format!("{book_id}.assets"));
        if let Err(err) =
            document::plain::copy_markdown_assets(&mut raw, Path::new(&path), &assets_dir)
        {
            tracing::warn!(book = %book_id, error = %err, "重建章节时复制 Markdown 图片失败");
        }
    }

    library.with_tx(|tx| {
        replace(tx, book_id, &raw)?;
        repository::set_chapters_pending(tx, book_id, false)
    })
}

/// The body of one chapter, with the text guaranteed to be there first.
///
/// `reader.chapter` goes through here rather than straight to [`content`],
/// because the reader asks for the TOC and the current chapter *in parallel*:
/// the TOC is what runs the backfill, so a chapter read can land first and be
/// served the empty index. The reader then caches that blank body for a minute
/// — long enough for TTS to find nothing to read and for a highlight made in
/// the meantime to be anchored at offset 0, which is a wrong position rather
/// than a missing one. Reading the chapter is the moment the text stops being
/// optional, so that is where the debt gets paid.
pub fn content_ready(
    library: &Library,
    book_id: &str,
    idx: usize,
) -> AppResult<Option<ChapterContent>> {
    backfill(library, book_id)?;
    library.with(|conn| content(conn, book_id, idx))
}

/// Chapter metadata for a book, building it from the source file when absent.
///
/// Two promise regimes. This one — the reader's — is the *light* promise:
/// the index is there and the reader can page through it. The text is a
/// separate debt (see [`ensure_text`]): the importer defers it past the import,
/// and the search index is the path that pays it. The reader fetches the TOC
/// and the current chapter in parallel on mount, so a TOC call that blocked on
/// the extraction would put the whole reader behind a multi-second decode on
/// a freshly imported PDF — the very delay the deferral was meant to spare.
pub fn ensure(library: &Library, book_id: &str) -> AppResult<Vec<ChapterMeta>> {
    let (path, format) = library.with(|conn| repository::source(conn, book_id))?;
    // Markdown books imported before the parser stopped splitting on every
    // heading are marked pending by migration 36. The TOC is the first thing
    // the reader opens, so the repair happens here — before the list is
    // returned — instead of waiting for a background import pass that may
    // never run again. `backfill` is a no-op for books not marked pending.
    if format == BookFormat::Markdown {
        backfill(library, book_id)?;
    }
    if library.with(|conn| count(conn, book_id))? > 0 {
        return library.with(|conn| list(conn, book_id));
    }

    let raw = document::read_chapters(Path::new(&path), format)?;

    library.with_tx(|tx| {
        let existing: i64 = tx.query_row(
            "SELECT COUNT(*) FROM chapters WHERE book_id = ?1",
            params![book_id],
            |row| row.get(0),
        )?;
        if existing == 0 {
            insert(tx, book_id, &raw)?;
        }
        Ok(())
    })?;

    library.with(|conn| list(conn, book_id))
}

/// Rebuilds the chapter index from the source file's outline.
///
/// Books imported before the EPUB parser followed the outline kept the spine's
/// sections instead — a table of contents with 11 entries can sit above 17
/// stored chapters whose first rows are a cover and a CIP page. Re-importing
/// the same file already heals this; this is that repair without making the
/// reader hunt the file down again. Only the derived chapter rows are
/// replaced: reading position is a CFI on foliate books and a fraction on the
/// rest, neither of which is an index into this table.
pub fn reindex(library: &Library, book_id: &str) -> AppResult<Vec<ChapterMeta>> {
    let (path, format) = library.with(|conn| repository::source(conn, book_id))?;
    let raw = document::read_chapters(Path::new(&path), format)?;
    library.with_tx(|tx| {
        replace(tx, book_id, &raw)?;
        // Summaries are keyed by chapter index. After a reindex the same idx
        // names a different chapter, so keeping them would label one chapter's
        // summary as another's.
        tx.execute("DELETE FROM chapter_summaries WHERE book_id = ?1", params![book_id])?;
        Ok(())
    })?;
    library.with(|conn| list(conn, book_id))
}

/// The same as [`ensure`], but pays off a deferred book's text first so the
/// returned index carries the words search, TTS and the assistant read.
///
/// Racing the importer's background pass is harmless: `backfill` is idempotent
/// and whichever call loses the flag simply finds nothing to do.
pub fn ensure_text(library: &Library, book_id: &str) -> AppResult<Vec<ChapterMeta>> {
    backfill(library, book_id)?;
    ensure(library, book_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations;
    use crate::document::fixture;

    fn seed() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("pragma");
        migrations::migrate(&mut conn).expect("migrate");
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at) VALUES ('b', 'T', 't', 'txt', 'h', 'p', 1, 1, 1)",
            [],
        )
        .expect("insert book");
        conn
    }

    fn chapters() -> Vec<RawChapter> {
        vec![
            RawChapter {
                title: Some("甲".into()),
                paragraphs: vec!["一".into(), "二".into()],
                styles: Vec::new(),
            },
            RawChapter { title: None, paragraphs: vec!["三".into()], styles: Vec::new() },
        ]
    }

    #[test]
    fn chapters_round_trip_through_the_database() {
        let mut conn = seed();
        let tx = conn.transaction().expect("tx");
        insert(&tx, "b", &chapters()).expect("insert");
        tx.commit().expect("commit");

        let meta = list(&conn, "b").expect("list");
        assert_eq!(meta.len(), 2);
        assert_eq!(meta[0].title, "甲");
        assert_eq!(
            meta[1].title, "第 2 节",
            "缺标题的章节要编号兜底，且不能叫「章」——会和书里真正的章撞名"
        );

        let body = content(&conn, "b", 0).expect("content").expect("some");
        assert_eq!(body.paragraphs, ["一", "二"]);
        assert_eq!(body.idx, 0);
    }

    #[test]
    fn reindex_replaces_spine_sections_with_the_outline_and_drops_stale_derived_rows() {
        // A book imported before the parser followed the outline has one row
        // per spine document (here three "第 N 节"), while its reader-facing
        // table of contents names two. Reindexing must side with the outline.
        let dir = fixture::temp_dir("reindex-from-outline");
        let opf = r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0"
         xmlns:dc="http://purl.org/dc/elements/1.1/">
  <metadata><dc:title>书</dc:title></metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="c1" href="text/c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx"><itemref idref="c1"/></spine>
</package>"#;
        let ncx = r#"<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <docTitle><text>书</text></docTitle>
  <navMap>
    <navPoint playOrder="1"><navLabel><text>序</text></navLabel><content src="text/c1.xhtml"/></navPoint>
    <navPoint playOrder="2"><navLabel><text>忧郁症</text></navLabel><content src="text/c1.xhtml#p2"/></navPoint>
  </navMap>
</ncx>"#;
        let body = r#"<html><body>
<p id="p1"><span class="bold">序</span></p><p>正文甲</p>
<p id="p2"><span class="bold">忧郁症</span></p><p>正文乙</p>
</body></html>"#;
        let source = fixture::write_epub(
            &dir,
            "book.epub",
            opf,
            &[("OEBPS/toc.ncx", ncx.as_bytes()), ("OEBPS/text/c1.xhtml", body.as_bytes())],
        );

        let layout = crate::db::Layout::create(dir.join("data")).expect("layout");
        let library = Library::open(&layout.data_dir).expect("open");
        library
            .with(|conn| {
                conn.execute(
                    "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, \
                     file_size, added_at, updated_at) VALUES ('b', 'T', 't', 'epub', 'h', ?1, 1, 1, 1)",
                    params![source.to_string_lossy().to_string()],
                )?;
                Ok(())
            })
            .expect("insert book");
        let stale = vec![
            RawChapter {
                title: Some("第 1 节".into()),
                paragraphs: vec!["封面".into()],
                styles: Vec::new(),
            },
            RawChapter {
                title: Some("第 2 节".into()),
                paragraphs: vec!["CIP".into()],
                styles: Vec::new(),
            },
            RawChapter {
                title: Some("第 3 节".into()),
                paragraphs: vec!["正文".into()],
                styles: Vec::new(),
            },
        ];
        library
            .with_tx(|tx| {
                insert(tx, "b", &stale)?;
                tx.execute(
                    "INSERT INTO chapter_summaries (book_id, idx, summary, chars, model, created_at) \
                     VALUES ('b', 2, '旧索引的摘要', 2, 'm', 1)",
                    [],
                )?;
                tx.execute(
                    "INSERT INTO graph_extractions (book_id, idx, chars, model, payload) \
                     VALUES ('b', 2, 2, 'm', '{}')",
                    [],
                )?;
                Ok(())
            })
            .expect("seed stale rows");

        let meta = reindex(&library, "b").expect("reindex");
        assert_eq!(meta.len(), 2, "目录两项就是两章");
        assert_eq!(meta[0].title, "序");
        assert_eq!(meta[1].title, "忧郁症");
        let summaries: i64 = library
            .with(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM chapter_summaries WHERE book_id='b'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .expect("count summaries");
        assert_eq!(summaries, 0, "索引换了语义，旧摘要必须清掉");
        let extractions: i64 = library
            .with(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM graph_extractions WHERE book_id='b'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .expect("count extractions");
        assert_eq!(extractions, 0, "索引换了语义，旧图抽取缓存也必须清掉");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn ensure_heals_pending_markdown_chapters() {
        // Migration 36 marks Markdown books pending because the old parser
        // split on every heading. Opening the TOC must re-extract them before
        // returning the list, so the reader never sees the stale 17-chapter
        // index (and its blank heading-only chapters) one more time.
        let dir = fixture::temp_dir("markdown-reparse");
        let source = dir.join("article.md");
        std::fs::write(&source, "# **一篇长文**\n\n开场白\n\n## 小节\n\n正文\n").expect("write");
        let layout = crate::db::Layout::create(dir.join("data")).expect("layout");
        let library = Library::open(&layout.data_dir).expect("open");
        library
            .with(|conn| {
                conn.execute(
                    "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, \
                     file_size, added_at, updated_at, chapters_pending) \
                     VALUES ('b', 'T', 't', 'markdown', 'h', ?1, 1, 1, 1, 1)",
                    params![source.to_string_lossy().to_string()],
                )?;
                Ok(())
            })
            .expect("insert book");
        let stale = vec![
            RawChapter {
                title: Some("第 1 节".into()),
                paragraphs: vec!["开场白".into()],
                styles: Vec::new(),
            },
            RawChapter {
                title: Some("**一篇长文**".into()),
                paragraphs: vec![],
                styles: Vec::new(),
            },
            RawChapter {
                title: Some("**小节**".into()),
                paragraphs: vec!["正文".into()],
                styles: Vec::new(),
            },
        ];
        library.with_tx(|tx| insert(tx, "b", &stale)).expect("seed stale");

        let meta = ensure(&library, "b").expect("ensure");
        assert_eq!(meta.len(), 1, "旧的多标题切分要换成整篇一章");
        assert_eq!(meta[0].title, "一篇长文");
        let body = content_ready(&library, "b", 0).expect("body").expect("some");
        assert_eq!(body.paragraphs, ["开场白", "小节", "正文"]);
        assert_eq!(
            body.styles.iter().map(|style| style.kind.as_str()).collect::<Vec<_>>(),
            ["p", "h2", "p"],
            "重建后的 Markdown 要带上块级样式"
        );
        let pending = library.with(|conn| repository::chapters_pending(conn, "b")).expect("flag");
        assert!(!pending, "重建完成后要清掉 pending，避免每次开目录都重算");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn replace_swaps_stale_chapters_for_a_fresh_extraction() {
        let mut conn = seed();
        let tx = conn.transaction().expect("tx");
        insert(&tx, "b", &chapters()).expect("insert");
        tx.commit().expect("commit");

        let fresh = vec![RawChapter {
            title: Some("新".into()),
            paragraphs: vec!["\u{FFFC}images/p.png".into()],
            styles: Vec::new(),
        }];
        let tx = conn.transaction().expect("tx");
        replace(&tx, "b", &fresh).expect("replace");
        tx.commit().expect("commit");

        let meta = list(&conn, "b").expect("list");
        assert_eq!(meta.len(), 1);
        assert_eq!(meta[0].title, "新");
        let body = content(&conn, "b", 0).expect("content").expect("some");
        assert_eq!(body.paragraphs, ["\u{FFFC}images/p.png"]);
    }

    #[test]
    fn chapter_meta_lists_markdown_sections_with_paragraph_indices() {
        let mut conn = seed();
        let styles = vec![
            ParagraphStyle { kind: "h2".into(), ..Default::default() },
            ParagraphStyle { kind: "p".into(), ..Default::default() },
            ParagraphStyle { kind: "h3".into(), ..Default::default() },
        ];
        let tx = conn.transaction().expect("tx");
        insert(
            &tx,
            "b",
            &[RawChapter {
                title: Some("甲".into()),
                paragraphs: vec!["小节一".into(), "正文".into(), "子节".into()],
                styles,
            }],
        )
        .expect("insert");
        tx.commit().expect("commit");

        let meta = list(&conn, "b").expect("list");
        assert_eq!(
            meta[0].sections,
            [
                ChapterSection { title: "小节一".into(), para: 0, depth: 1 },
                ChapterSection { title: "子节".into(), para: 2, depth: 2 },
            ]
        );
    }

    #[test]
    fn styles_round_trip_through_the_database() {
        use crate::document::InlineSpan;

        let mut conn = seed();
        let styles = vec![ParagraphStyle {
            kind: "list".into(),
            marker: Some("•".into()),
            alt: None,
            lang: None,
            depth: Some(1),
            spans: vec![InlineSpan { start: 0, end: 2, kind: "strong".into(), href: None }],
        }];
        let tx = conn.transaction().expect("tx");
        insert(
            &tx,
            "b",
            &[RawChapter {
                title: Some("甲".into()),
                paragraphs: vec!["重点".into()],
                styles: styles.clone(),
            }],
        )
        .expect("insert");
        tx.commit().expect("commit");

        let body = content(&conn, "b", 0).expect("content").expect("some");
        assert_eq!(body.paragraphs, ["重点"]);
        assert_eq!(body.styles, styles);
    }

    #[test]
    fn images_lists_every_marker_line_in_reading_order() {
        let mut conn = seed();
        let tx = conn.transaction().expect("tx");
        insert(
            &tx,
            "b",
            &[
                RawChapter {
                    title: Some("甲".into()),
                    paragraphs: vec!["一".into(), "\u{FFFC}a.png".into()],
                    styles: Vec::new(),
                },
                RawChapter {
                    title: None,
                    paragraphs: vec!["\u{FFFC}b/b.jpg".into(), "二".into()],
                    styles: Vec::new(),
                },
            ],
        )
        .expect("insert");
        tx.commit().expect("commit");

        let images = images(&conn, "b").expect("images");
        assert_eq!(
            images,
            [
                BookImage { chapter_idx: 0, path: "a.png".into() },
                BookImage { chapter_idx: 1, path: "b/b.jpg".into() },
            ]
        );
    }

    #[test]
    fn a_missing_chapter_is_none() {
        let conn = seed();
        assert!(content(&conn, "b", 42).expect("query").is_none());
    }

    #[test]
    fn chars_reflects_the_joined_content() {
        let mut conn = seed();
        let tx = conn.transaction().expect("tx");
        insert(&tx, "b", &chapters()).expect("insert");
        tx.commit().expect("commit");

        let meta = list(&conn, "b").expect("list");
        // Chapter 0 content is "一\n二" = 3 chars.
        assert_eq!(meta[0].chars, 3);
    }
}
