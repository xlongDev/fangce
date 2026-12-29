//! Chapter persistence: the reader engine's working set.
//!
//! Chapters are plain text split at import time. The reader loads one chapter
//! at a time and maps a global progress fraction onto a chapter using the
//! `chars` counts, so no content is ever fetched just to know where to resume.

use std::path::Path;

use rusqlite::{Connection, Transaction, params};
use serde::Serialize;

use crate::db::Library;
use crate::document::{self, BookFormat, RawChapter};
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
}

/// A single chapter's body, returned by the reader.
#[derive(specta::Type, Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterContent {
    pub idx: usize,
    pub title: String,
    pub paragraphs: Vec<String>,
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
        let ngram = crate::library::retrieval::ngram::build(&content);
        tx.execute(
            "INSERT INTO chapters (book_id, idx, title, content, chars, ngram) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                book_id,
                index as i64,
                title,
                crate::db::text::encode(&content)?,
                chars as i64,
                ngram
            ],
        )?;
    }
    // What `insert` writes is the current extraction: PDF paragraphs are
    // already reflowed (see `document::pdf::reflow`), so `content` has nothing
    // left to clean up for this book.
    tx.execute("UPDATE books SET chapters_reflowed = 1 WHERE id = ?1", params![book_id])?;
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
    let mut stmt =
        conn.prepare("SELECT idx, title, chars FROM chapters WHERE book_id = ?1 ORDER BY idx")?;
    let mut rows = stmt.query(params![book_id])?;
    let mut chapters = Vec::new();
    while let Some(row) = rows.next()? {
        chapters.push(ChapterMeta {
            idx: row.get::<_, i64>(0)? as usize,
            title: row.get(1)?,
            chars: row.get::<_, i64>(2)? as usize,
        });
    }
    Ok(chapters)
}

/// Replaces the portable asset paths recorded for a Markdown book.
pub fn set_assets(tx: &Transaction<'_>, book_id: &str, rels: &[String]) -> AppResult<()> {
    tx.execute("DELETE FROM book_assets WHERE book_id = ?1", params![book_id])?;
    for rel in rels {
        tx.execute(
            "INSERT OR IGNORE INTO book_assets (book_id, rel) VALUES (?1, ?2)",
            params![book_id, rel],
        )?;
    }
    Ok(())
}

/// Portable asset paths (`img/pic.png`, `external/<sha256>.<ext>`) for a book.
pub fn assets(conn: &Connection, book_id: &str) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare("SELECT rel FROM book_assets WHERE book_id = ?1 ORDER BY rel")?;
    let rows = stmt.query_map(params![book_id], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<String>>>()?)
}

/// The body of one chapter, split back into paragraphs, or `None` when the
/// book or chapter does not exist.
pub fn content(conn: &Connection, book_id: &str, idx: usize) -> AppResult<Option<ChapterContent>> {
    let found: Option<(String, String, String, bool)> = conn
        .query_row(
            "SELECT c.title, c.content, b.format, b.chapters_reflowed FROM chapters c \
             JOIN books b ON b.id = c.book_id WHERE c.book_id = ?1 AND c.idx = ?2",
            params![book_id, idx as i64],
            |row| {
                Ok((
                    row.get(0)?,
                    crate::db::text::text_of(row, 1)?,
                    row.get(2)?,
                    row.get::<_, i64>(3)? != 0,
                ))
            },
        )
        .ok();
    let Some((title, content, format, reflowed)) = found else { return Ok(None) };
    let mut paragraphs: Vec<String> = content.split('\n').map(str::to_string).collect();
    // PDF rows written before extraction reflowed wrapped lines (migration 42)
    // still hold one visual line per paragraph with glyph spacing. Clean them
    // on the way out; the stored rows stay as they were until a re-extraction.
    if !reflowed && format == BookFormat::Pdf.as_str() {
        let tidy = document::pdf::reflow(&paragraphs);
        if !tidy.is_empty() {
            paragraphs = tidy;
        }
    }
    Ok(Some(ChapterContent { idx, title, paragraphs }))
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
        let content = crate::db::text::text_of(row, 1)?;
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
    // A stripped book has its chapter rows (idx/title/chars) but no bodies; the
    // same re-extraction pays that debt on the first word consumer that touches
    // it, without a bulk rebuild of the whole shelf.
    let owed = library.with(|conn| {
        Ok(repository::chapters_pending(conn, book_id)? || stripped(conn, book_id)?)
    })?;
    if !owed {
        return Ok(());
    }

    let (path, format) = library.with(|conn| repository::source(conn, book_id))?;
    let source = Path::new(&path);
    let (raw, rels) = if format == BookFormat::Markdown {
        let extracted = document::plain::extract_markdown(source)?;
        let assets_dir = library.books_dir().join(format!("{book_id}.assets"));
        let rels = match document::plain::copy_markdown_assets(
            &extracted.images,
            source,
            &assets_dir,
        ) {
            Ok(rels) => rels,
            Err(err) => {
                tracing::warn!(book = %book_id, error = %err, "重建章节时复制 Markdown 图片失败");
                Vec::new()
            }
        };
        (extracted.chapters, rels)
    } else {
        (document::read_chapters(source, format)?, Vec::new())
    };

    library.with_tx(|tx| {
        replace(tx, book_id, &raw)?;
        if format == BookFormat::Markdown {
            set_assets(tx, book_id, &rels)?;
        }
        repository::set_chapters_pending(tx, book_id, false)
    })
}

/// Re-extracts a PDF whose rows still come from the old pdf-extract pipeline.
///
/// Migration 42 marked the column 0 for every book that existed when it ran;
/// `insert` marks 1 on every fresh write. A PDF left at 0 holds the old
/// extractor's lossy text (dropped glyphs, glyph spacing), so the first
/// reader / export / assistant touch pays one decode of its own source and
/// replaces the rows — no shelf-wide re-extraction on upgrade, and search
/// stays responsive for books nobody has opened.
pub fn refresh_pdf_text(library: &Library, book_id: &str) -> AppResult<()> {
    if library.with(|conn| repository::chapters_reflowed(conn, book_id))? {
        return Ok(());
    }
    let (path, format) = library.with(|conn| repository::source(conn, book_id))?;
    if format != BookFormat::Pdf {
        return Ok(());
    }
    let raw = document::read_chapters(Path::new(&path), format)?;
    library.with_tx(|tx| replace(tx, book_id, &raw))?;
    Ok(())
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
    refresh_pdf_text(library, book_id)?;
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

/// Whether a book's chapter bodies were cleared by [`strip`].
///
/// `chars > 0` separates a stripped row from a legitimately empty chapter.
pub fn stripped(conn: &Connection, book_id: &str) -> AppResult<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM chapters WHERE book_id = ?1 AND chars > 0 AND content = '')",
        params![book_id],
        |row| row.get(0),
    )?)
}

/// Ids of every book whose chapter bodies were cleared, in stable order.
pub fn stripped_book_ids(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT book_id FROM chapters WHERE chars > 0 AND content = '' ORDER BY book_id",
    )?;
    let rows = stmt.query_map([], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<String>>>()?)
}

/// Clears every chapter body and n-gram filter, keeping chapter metadata.
///
/// Returns the number of chapter rows cleared. `VACUUM` runs after the commit:
/// SQLite cannot vacuum inside a transaction, and an interrupted vacuum leaves
/// space unreclaimed rather than a half-written database.
pub fn strip(library: &Library) -> AppResult<usize> {
    let changed = library.with_tx(|tx| {
        Ok(tx.execute(
            "UPDATE chapters SET content = '', ngram = NULL \
             WHERE length(content) > 0 OR ngram IS NOT NULL",
            [],
        )?)
    })?;
    library.with(|conn| Ok(conn.execute_batch("VACUUM")?))?;
    Ok(changed)
}

/// Re-extracts one book's chapter bodies from its source file, undoing [`strip`].
pub fn rebuild(library: &Library, book_id: &str) -> AppResult<()> {
    backfill(library, book_id)
}

/// The same as [`ensure`], but pays off a deferred book's text first so the
/// returned index carries the words search, TTS and the assistant read.
///
/// Racing the importer's background pass is harmless: `backfill` is idempotent
/// and whichever call loses the flag simply finds nothing to do.
pub fn ensure_text(library: &Library, book_id: &str) -> AppResult<Vec<ChapterMeta>> {
    backfill(library, book_id)?;
    refresh_pdf_text(library, book_id)?;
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
            RawChapter { title: Some("甲".into()), paragraphs: vec!["一".into(), "二".into()] },
            RawChapter { title: None, paragraphs: vec!["三".into()] },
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
    fn an_old_pdf_is_re_extracted_on_first_touch() {
        // Rows written by the old pdf-extract pipeline are marked 0 by
        // migration 42. The first read/export touch re-decodes the source with
        // PDFium and replaces them; a second touch is a no-op.
        let dir = fixture::temp_dir("refresh-old-pdf");
        let source = fixture::write_pdf(&dir, "old.pdf", &["Text of page one"], None);
        let layout = crate::db::Layout::create(dir.join("data")).expect("layout");
        let library = Library::open(&layout.data_dir).expect("open");
        library
            .with_tx(|tx| {
                tx.execute(
                    "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, \
                     file_size, added_at, updated_at) VALUES ('p', 'P', 'p', 'pdf', 'h', ?1, 1, 1, 1)",
                    params![source.to_string_lossy().to_string()],
                )?;
                tx.execute(
                    "INSERT INTO chapters (book_id, idx, title, content, chars) \
                     VALUES ('p', 0, '第 1 页', '旧 文 字', 5)",
                    [],
                )?;
                Ok(())
            })
            .expect("seed");

        refresh_pdf_text(&library, "p").expect("refresh");
        let body = library.with(|conn| content(conn, "p", 0)).expect("content").expect("some");
        assert!(body.paragraphs.iter().any(|p| p.contains("page one")), "{:?}", body.paragraphs);
        let reflowed: bool = library
            .with(|conn| {
                conn.query_row("SELECT chapters_reflowed FROM books WHERE id = 'p'", [], |row| {
                    row.get::<_, i64>(0)
                })
                .map(|flag| flag != 0)
                .map_err(Into::into)
            })
            .expect("flag");
        assert!(reflowed);
        // Idempotent: the flag is set, so the second call does not re-extract.
        refresh_pdf_text(&library, "p").expect("second refresh");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_old_pdf_row_is_reflowed_on_read() {
        // Rows written before migration 42 hold one visual line per paragraph
        // with the old extractor's glyph spacing. They are cleaned on the way
        // out; the stored row stays as it was until a re-extraction.
        let conn = seed();
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at) VALUES ('p', 'P', 'p', 'pdf', 'hp', 'p.pdf', 1, 1, 1)",
            [],
        )
        .expect("insert pdf");
        conn.execute(
            "INSERT INTO chapters (book_id, idx, title, content, chars) \
             VALUES ('p', 0, '第 1 页', ?1, 1)",
            params!["最 恐 怖 的 事\n我不假思索地回答：“一 觉 醒 来 ， 发 现 现 在 的 A I 只 是 一 场 梦 ， 作 方 式 一 下\n回 到 了 1 0 前 。 ”\n对！没有AI可用。"],
        )
        .expect("insert old row");

        let body = content(&conn, "p", 0).expect("content").expect("some");
        assert_eq!(
            body.paragraphs,
            [
                "最恐怖的事",
                "我不假思索地回答：“一觉醒来，发现现在的AI只是一场梦，作方式一下回到了10前。”",
                "对！没有AI可用。",
            ]
        );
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
            RawChapter { title: Some("第 1 节".into()), paragraphs: vec!["封面".into()] },
            RawChapter { title: Some("第 2 节".into()), paragraphs: vec!["CIP".into()] },
            RawChapter { title: Some("第 3 节".into()), paragraphs: vec!["正文".into()] },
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
            RawChapter { title: Some("第 1 节".into()), paragraphs: vec!["开场白".into()] },
            RawChapter { title: Some("**一篇长文**".into()), paragraphs: vec![] },
            RawChapter { title: Some("**小节**".into()), paragraphs: vec!["正文".into()] },
        ];
        library.with_tx(|tx| insert(tx, "b", &stale)).expect("seed stale");

        let meta = ensure(&library, "b").expect("ensure");
        assert_eq!(meta.len(), 1, "旧的多标题切分要换成整篇一章");
        assert_eq!(meta[0].title, "一篇长文");
        let body = content_ready(&library, "b", 0).expect("body").expect("some");
        assert_eq!(body.paragraphs, ["开场白", "小节", "正文"]);
        let pending = library.with(|conn| repository::chapters_pending(conn, "b")).expect("flag");
        assert!(!pending, "重建完成后要清掉 pending，避免每次开目录都重算");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn backfill_rebuilds_book_assets_without_losing_copied_images() {
        let dir = fixture::temp_dir("markdown-backfill-assets");
        let source = dir.join("book.md");
        std::fs::write(&source, "# 章\n\n正文\n\n![图](img/pic.png)\n").expect("write md");
        let layout = crate::db::Layout::create(dir.join("data")).expect("layout");
        let library = Library::open(&layout.data_dir).expect("open");
        let assets_dir = layout.books_dir.join("b.assets");
        let bytes = fixture::png_bytes();
        std::fs::create_dir_all(&assets_dir).expect("assets dir");
        let key = document::plain::asset_key("img/pic.png").expect("key");
        std::fs::write(assets_dir.join(key), &bytes).expect("old asset");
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
        library
            .with_tx(|tx| {
                insert(
                    tx,
                    "b",
                    &[RawChapter {
                        title: Some("旧".into()),
                        paragraphs: vec!["\u{FFFC}img/pic.png".into()],
                    }],
                )?;
                tx.execute("INSERT INTO book_assets (book_id, rel) VALUES ('b', 'stale.png')", [])?;
                Ok(())
            })
            .expect("seed stale");

        let meta = ensure(&library, "b").expect("ensure");
        assert_eq!(meta.len(), 1);
        let body = content_ready(&library, "b", 0).expect("body").expect("some");
        assert_eq!(body.paragraphs, ["正文"]);
        let recorded = library.with(|conn| assets(conn, "b")).expect("assets");
        assert_eq!(recorded, ["img/pic.png"], "旧资产标记要被重建为 book_assets");
        assert_eq!(
            document::plain::read_markdown_asset(&assets_dir, "img/pic.png").expect("asset"),
            bytes,
            "原图已不在源目录，已复制的资产必须保留"
        );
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
                },
                RawChapter {
                    title: None, paragraphs: vec!["\u{FFFC}b/b.jpg".into(), "二".into()]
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

    #[test]
    fn strip_keeps_chapter_metadata_and_rebuild_restores_the_body() {
        let dir = fixture::temp_dir("chapter-strip");
        let source = dir.join("book.txt");
        std::fs::write(&source, "第一章\n正文一\n\n第二章\n正文二").expect("write");
        let raw = document::read_chapters(&source, BookFormat::Text).expect("chapters");
        let library = Library::open(&dir).expect("open");
        library
            .with_tx(|tx| {
                tx.execute(
                    "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, \
                 file_size, added_at, updated_at) VALUES ('b', 'T', 't', 'txt', 'h', ?1, 1, 1, 1)",
                    params![source.to_string_lossy().to_string()],
                )?;
                insert(tx, "b", &raw)
            })
            .expect("seed library");
        let meta = library.with(|c| list(c, "b")).expect("meta");

        let before = library.with(repository::chapter_storage).expect("storage");
        assert!(before.0 > 0 && before.1 > 0);

        assert!(strip(&library).expect("strip") > 0);
        let after = library.with(repository::chapter_storage).expect("storage");
        assert_eq!((after.0, after.1, after.2), (0, 0, 1));
        assert_eq!(library.with(stripped_book_ids).expect("ids"), ["b"]);
        assert_eq!(library.with(|c| list(c, "b")).expect("meta"), meta, "目录与字数必须保留");

        // A word consumer rebuilds that one book transparently.
        let body = content_ready(&library, "b", 0).expect("body").expect("some");
        assert_eq!(body.paragraphs, raw[0].paragraphs);
        let restored = library.with(repository::chapter_storage).expect("storage");
        assert_eq!(restored.2, 0);
        assert!(restored.0 > 0 && restored.1 > 0);

        // And the explicit per-book path does the same.
        strip(&library).expect("strip again");
        rebuild(&library, "b").expect("rebuild");
        assert!(!library.with(|c| stripped(c, "b")).expect("flag"));
        assert_eq!(
            content_ready(&library, "b", 1).expect("body").expect("some").paragraphs,
            raw[1].paragraphs
        );
    }
}
