//! `search.*` commands: full-text lookup across the library or one book.

use tauri::State;

use crate::db::Library;
use crate::error::AppResult;
use crate::library::{chapters, repository, search, search::SearchHit};
use crate::state::AppState;

/// Default and maximum number of hits returned per query.
const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 200;

/// `search.query` — chapters whose text contains `needle`, best match first.
///
/// Runs on a blocking task: books imported before the reader engine existed get
/// their chapters extracted on first use, which reads the source file.
#[tauri::command]
#[specta::specta]
pub async fn search_query(
    state: State<'_, AppState>,
    needle: String,
    book_id: Option<String>,
    book_ids: Option<Vec<String>>,
    limit: Option<usize>,
) -> AppResult<Vec<SearchHit>> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // `book_id` is the reader's single-book search; `book_ids` is the
        // shelf's scope picker. Prefer the explicit scope, then fall back to
        // the single book, then the whole library.
        let scope: Option<Vec<String>> =
            book_ids.filter(|ids| !ids.is_empty()).or_else(|| book_id.map(|id| vec![id]));
        let scope_ref = scope.as_deref();
        index_missing(&library, scope_ref)?;
        let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
        // The scan is the one query that can run for seconds. It uses the
        // reader connection so a page turn can still write while it runs.
        library.with_read(|conn| {
            // A stripped shelf would otherwise silently answer "no hits" to a
            // whole-library search. Scoped searches rebuild their stripped
            // books in `index_missing` instead.
            if scope_ref.is_none() {
                let stripped = repository::chapter_storage(conn)?.2;
                if stripped > 0 {
                    return Err(crate::error::AppError::Message(format!(
                        "有 {stripped} 本书的正文索引已精简，全书检索不可用；请先重建正文索引，或缩小搜索范围"
                    )));
                }
            }
            search::query(conn, &needle, scope_ref, limit)
        })
    })
    .await
    .map_err(|err| crate::error::AppError::Message(format!("检索被中断：{err}")))?
}

/// Extracts chapters for every book that has none, so their text is searchable.
///
/// For a PDF whose text was deferred at import this runs the full per-page
/// decode — the same cost the importer moved off the import path. Search is
/// the right place for it: the user is asking the question, the shelf isn't.
fn index_missing(library: &Library, book_ids: Option<&[String]>) -> AppResult<()> {
    let mut pending = library.with(|conn| {
        let mut ids = repository::books_needing_chapters(conn, None)?;
        // Only scoped searches rebuild stripped books: doing it on a global
        // query would turn one search into a whole-library re-extraction.
        if book_ids.is_some() {
            ids.extend(chapters::stripped_book_ids(conn)?);
        }
        Ok::<_, crate::error::AppError>(ids)
    })?;
    if let Some(ids) = book_ids {
        pending.retain(|id| ids.contains(id));
    }
    for id in pending {
        // One book whose source file cannot be parsed must not take down every
        // query: the scan below only reads chapters already in SQLite, so the
        // other books are perfectly searchable. Mark the failure so the next
        // query skips this book instead of re-reading and re-decoding it —
        // a re-import clears the mark and gives the book another attempt.
        if let Err(err) = chapters::ensure_text(library, &id) {
            tracing::warn!(book = %id, error = %err, "建立正文索引失败，跳过这本书继续检索");
            if let Err(mark_err) = library
                .with(|conn| repository::mark_chapters_index_failed(conn, &id, &err.to_string()))
            {
                tracing::warn!(book = %id, error = %mark_err, "标记索引失败的书时出错");
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Layout;
    use crate::document::{RawChapter, fixture};
    use crate::library::chapters;
    use rusqlite::params;

    #[test]
    fn one_unparseable_book_does_not_block_searching_the_rest() {
        let dir = fixture::temp_dir("search-bad-pdf");
        Layout::create(dir.clone()).expect("layout");
        let library = Library::open(&dir).expect("open");
        let bad_source = dir.join("bad.pdf");
        std::fs::write(&bad_source, b"definitely not a pdf").expect("write");

        library
            .with_tx(|tx| {
                tx.execute(
                    "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, \
                     file_size, added_at, updated_at, chapters_pending) \
                     VALUES ('bad', '坏书', '坏书', 'pdf', 'h1', ?1, 1, 1, 1, 1)",
                    params![bad_source.to_string_lossy().to_string()],
                )?;
                tx.execute(
                    "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, \
                     file_size, added_at, updated_at) \
                     VALUES ('good', '好书', '好书', 'txt', 'h2', 'p', 1, 1, 1)",
                    [],
                )?;
                chapters::insert(
                    tx,
                    "good",
                    &[RawChapter { title: None, paragraphs: vec!["乔布斯传".into()] }],
                )
            })
            .expect("seed");

        // The bad PDF used to abort here, before the query below ever ran.
        index_missing(&library, None).expect("一本坏书不能阻塞整库检索");

        let hits =
            library.with_read(|conn| search::query(conn, "乔布斯", None, 20)).expect("query");
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].book_id, "good");

        // The failed book is marked, so the next query's queue drops it rather
        // than re-reading and re-decoding the same broken file every time.
        let marked = library
            .with(|conn| {
                Ok(conn.query_row(
                    "SELECT chapters_index_failed IS NOT NULL FROM books WHERE id = 'bad'",
                    [],
                    |row| row.get::<_, bool>(0),
                )?)
            })
            .expect("mark");
        assert!(marked, "解析失败的书必须被标记");
        let queue =
            library.with(|conn| repository::books_needing_chapters(conn, None)).expect("queue");
        assert!(!queue.contains(&"bad".to_string()), "被标记的书不能再进索引队列");
        // A second pass must not see it at all.
        index_missing(&library, None).expect("第二次检索也要成功");

        // A re-import re-flags the book, which clears the mark and gives it one
        // more attempt — a repaired source is picked up without a manual reset.
        library.with(|conn| repository::set_chapters_pending(conn, "bad", true)).expect("re-flag");
        let queue =
            library.with(|conn| repository::books_needing_chapters(conn, None)).expect("queue");
        assert!(queue.contains(&"bad".to_string()), "重新导入后书要回到队列");

        std::fs::remove_dir_all(&dir).ok();
    }
}
