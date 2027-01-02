//! `book.*` commands: shelf queries, import and mutations.
//!
//! Shelf-scale reads (list, stats, facets) use the library's separate reader
//! connection on a blocking task, so a big shelf cannot stall the UI thread or
//! queue a page turn behind it. Point reads and mutations stay on the writer.
//! Anything that hashes or unlinks files moves to a blocking task as well.

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::db::Library;
use crate::document::{self, CoverImage, epub::EpubMetaPatch};
use crate::error::{AppError, AppResult};
use crate::library::chapters;
use crate::library::import::{self, ImportOutcome};
use crate::library::repository::{
    self, BookInfoSummary, BookQuery, BookSourceStatus, BookSummary, LibraryFacets, LibraryStats,
    StorageSummary,
};
use crate::library::{self, ops};
use crate::state::AppState;

use super::backup::progress_of;

/// Emitted once per file while an import batch runs.
pub const IMPORT_PROGRESS_EVENT: &str = "book://import-progress";

/// Emitted once per book while a batch delete runs. Same shape and purpose as
/// [`IMPORT_PROGRESS_EVENT`]: a long batch is a counter, not a frozen shelf.
pub const DELETE_PROGRESS_EVENT: &str = "book://delete-progress";

/// Emitted once per book while a copy-into-library or copy-out-of-library
/// batch runs. Same reason as import/delete: hundreds of files are minutes of
/// copying, and a frozen dialog reads as a hang.
pub const LIBRARY_MIGRATION_PROGRESS_EVENT: &str = "book://migration-progress";

/// Progress of one migration batch, correlated by `request_id` so a late event
/// from an older run cannot move the current pill.
#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryMigrationProgress {
    pub request_id: String,
    pub done: usize,
    pub total: usize,
    /// Title of the book whose copy just finished, for the pill's live line.
    pub title: String,
}

/// `book.list`
#[tauri::command]
#[specta::specta]
pub async fn book_list(
    state: State<'_, AppState>,
    query: BookQuery,
) -> AppResult<Vec<BookSummary>> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || {
        library.with_read(|conn| crate::library::repository::list(conn, &query))
    })
    .await
    .map_err(|err| AppError::Message(format!("书架查询被中断：{err}")))?
}

/// `book.get`
#[tauri::command]
#[specta::specta]
pub fn book_get(state: State<'_, AppState>, id: String) -> AppResult<Option<BookSummary>> {
    state.library.with(|conn| crate::library::repository::get(conn, &id))
}

/// `book.stats`
#[tauri::command]
#[specta::specta]
pub async fn book_stats(state: State<'_, AppState>) -> AppResult<LibraryStats> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || {
        library.with_read(crate::library::repository::stats)
    })
    .await
    .map_err(|err| AppError::Message(format!("统计查询被中断：{err}")))?
}

/// `book.info` — per-book facts for the info sheet: file size, chapter/word
/// counts and highlight/note counts. One indexed lookup plus four correlated
/// subqueries, so it stays synchronous like the shelf reads.
#[tauri::command]
#[specta::specta]
pub fn book_info(state: State<'_, AppState>, id: String) -> AppResult<Option<BookInfoSummary>> {
    state.library.with(|conn| crate::library::repository::book_info(conn, &id))
}

/// Sum of the lengths of every regular file inside `dir`, including
/// subdirectories (a Markdown book's copied images live in `<id>.assets/`).
/// An unreadable or vanished entry is skipped rather than failing the whole
/// report — a stale cover file the OS won't stat is not reason to show nothing.
fn directory_bytes(dir: &std::path::Path) -> i64 {
    fn walk(dir: &std::path::Path) -> i64 {
        std::fs::read_dir(dir)
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .map(|entry| {
                        let path = entry.path();
                        entry
                            .metadata()
                            .ok()
                            .map(|meta| {
                                if meta.is_dir() {
                                    walk(&path)
                                } else if meta.is_file() {
                                    meta.len() as i64
                                } else {
                                    0
                                }
                            })
                            .unwrap_or(0)
                    })
                    .sum()
            })
            .unwrap_or(0)
    }
    walk(dir)
}

/// Size of the covers this app downloaded from a catalogue (Douban / NeoDB),
/// never the picture embedded in a book's own file. 目录补充/换封面 writes
/// `{id}.dl.{ext}` (see `metadata_apply` and `write_update`); imported covers
/// are `{id}.{ext}` and undo backups `{id}.prev.{ext}`.
///
/// We size the paths the database actually references, not every `.dl.` file
/// in the directory: an undo that replaced a cover used to leave its old file
/// behind, and that orphan is no book's cover. `covers_dir` is only a safety
/// boundary — a path out of the database is not leave to stat files elsewhere.
fn downloaded_cover_bytes(covers_dir: &std::path::Path, referenced: &[String]) -> i64 {
    referenced
        .iter()
        .filter_map(|path| {
            let path = std::path::Path::new(path);
            if !path.starts_with(covers_dir) {
                return None;
            }
            std::fs::metadata(path).ok().filter(|meta| meta.is_file()).map(|meta| meta.len() as i64)
        })
        .sum()
}

/// `book.storage` — whole-library footprint: source files, covers and the
/// SQLite database, summed and broken down by format. The directory walks are
/// the slow part, so they run on a blocking task; SQLite's half is read inside
/// the same task. Every query here is a pure read, so they go through the
/// shared read connection (`with_read`): the chapter-byte sums alone scan
/// gigabytes and would otherwise hold the writer connection, stalling every
/// other command that touches the library for the whole scan.
#[tauri::command]
#[specta::specta]
pub async fn book_storage(state: State<'_, AppState>) -> AppResult<StorageSummary> {
    let library = state.library.clone();
    let layout = state.layout.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let by_format = library.with_read(crate::library::repository::storage)?;
        let top_books = library.with_read(crate::library::repository::storage_top_books)?;
        let cover_paths = library.with_read(crate::library::repository::downloaded_cover_paths)?;
        let books_bytes = directory_bytes(&layout.books_dir);
        let covers_bytes = downloaded_cover_bytes(&layout.covers_dir, &cover_paths);
        let (chapter_bytes, ngram_bytes, stripped_books) =
            library.with_read(repository::chapter_storage)?;
        let database_bytes = std::fs::metadata(layout.data_dir.join(crate::db::DB_FILE))
            .map(|meta| meta.len() as i64)
            .unwrap_or(0);
        // Orphans are deliberately outside the total — they are not any book's
        // cover — but surfacing them lets the reader clean up what the scan
        // found. One more short read inside the same connection acquisition.
        let (orphan_covers_bytes, orphan_covers_count) = library
            .with_read(|conn| crate::library::covers::orphan_stats(conn, &layout.covers_dir))
            .unwrap_or((0, 0));
        let total_bytes = books_bytes + covers_bytes + database_bytes;
        Ok(StorageSummary {
            books_bytes,
            covers_bytes,
            database_bytes,
            total_bytes,
            by_format,
            top_books,
            orphan_covers_bytes,
            orphan_covers_count,
            chapter_bytes,
            ngram_bytes,
            stripped_books,
        })
    })
    .await
    .map_err(|err| AppError::Message(format!("统计书架占用被中断：{err}")))?
}

/// `book.facets` — the counts behind the shelf's filter panel.
///
/// Takes the same `BookQuery` the shelf is showing, because a facet is only
/// honest next to the filters it is counted against.
#[tauri::command]
#[specta::specta]
pub async fn book_facets(state: State<'_, AppState>, query: BookQuery) -> AppResult<LibraryFacets> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || {
        library.with_read(|conn| crate::library::repository::facets(conn, &query))
    })
    .await
    .map_err(|err| AppError::Message(format!("筛选查询被中断：{err}")))?
}

/// `book.images` — every image in the book, in reading order, with the
/// chapter each one sits in. Powers the lightbox's book-wide browsing.
#[tauri::command]
#[specta::specta]
pub fn book_images(
    state: State<'_, AppState>,
    id: String,
) -> AppResult<Vec<crate::library::chapters::BookImage>> {
    state.library.with(|conn| crate::library::chapters::images(conn, &id))
}

/// `book.asset` — raw bytes of one image inside a book's source file.
///
/// Chapters reference images by archive entry path (see
/// `IMAGE_PARAGRAPH_PREFIX`), or by `#<id>` for FB2's inlined binaries. The
/// reader calls this lazily so a chapter with no images never touches the
/// container. Returns over the binary IPC channel.
#[tauri::command]
pub async fn book_asset(
    state: State<'_, AppState>,
    id: String,
    path: String,
) -> AppResult<tauri::ipc::Response> {
    let library = state.library.clone();
    // Markdown has no container: its local images were copied next to the
    // library's book copies, keyed by the relative path the chapter stores.
    let markdown_assets = state.layout.books_dir.join(format!("{id}.assets"));
    tauri::async_runtime::spawn_blocking(move || {
        if path.split('/').any(|segment| segment == "..") {
            return Err(AppError::Parse("非法的资源路径".into()));
        }
        let (file_path, format) = library.with(|conn| library::repository::source(conn, &id))?;
        let bytes = if format == crate::document::BookFormat::Markdown {
            crate::document::plain::read_markdown_asset(&markdown_assets, &path)?
        } else {
            crate::document::read_asset(std::path::Path::new(&file_path), format, &path)?
        };
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|err| AppError::Message(format!("读取资源任务被中断：{err}")))?
}

/// `book.markdown_image` — raw bytes of one local image a Markdown book
/// references (relative to the document folder or an absolute source path).
///
/// The rendered HTML carries the original `src`; resolution mirrors
/// `copy_markdown_assets`, so the bytes land on the asset copied at import.
#[tauri::command]
pub async fn book_markdown_image(
    state: State<'_, AppState>,
    book_id: String,
    src: String,
) -> AppResult<tauri::ipc::Response> {
    let library = state.library.clone();
    let assets_dir = state.layout.books_dir.join(format!("{book_id}.assets"));
    tauri::async_runtime::spawn_blocking(move || {
        let (_, format) = library.with(|conn| library::repository::source(conn, &book_id))?;
        if format != document::BookFormat::Markdown {
            return Err(AppError::InvalidArgument("只有 Markdown 书有本地图片".into()));
        }
        let bytes = crate::document::plain::read_markdown_image(&assets_dir, &src)?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|err| AppError::Message(format!("读取 Markdown 图片被中断：{err}")))?
}

/// `book.source_file` — the whole stored source file, for clients that render
/// it themselves (the PDF reader hands the bytes to pdf.js). Returns over the
/// binary IPC channel.
#[tauri::command]
pub async fn book_source_file(
    state: State<'_, AppState>,
    id: String,
) -> AppResult<tauri::ipc::Response> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (file_path, _) = library.with(|conn| library::repository::source(conn, &id))?;
        // Same re-labelling as `document::read_*`: a PDF the reader cannot open
        // because its file is gone should say so, not report an errno.
        let bytes = std::fs::read(&file_path).map_err(|err| {
            AppError::missing_source(std::path::Path::new(&file_path), err.into())
        })?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|err| AppError::Message(format!("读取书籍文件被中断：{err}")))?
}

/// `book.sourceStatus` — the last known path and whether this book reads from
/// the reader's own file. The reader asks for this only after a load failure;
/// the IPC error itself is a plain string, so presentation cannot branch on a
/// typed variant out here.
#[tauri::command]
#[specta::specta]
pub fn book_source_status(state: State<'_, AppState>, id: String) -> AppResult<BookSourceStatus> {
    state.library.with(|conn| repository::source_status(conn, &id))
}

/// A moved file is the same book only when its bytes still are. Hash rather
/// than size or name: both are easy to keep while changing the content, and a
/// wrong binding would silently make the shelf show one book and open another.
fn verify_source_hash(path: &Path, expected: &str) -> AppResult<()> {
    let actual = import::sha256_file(path).map_err(|err| AppError::missing_source(path, err))?;
    if actual != expected {
        return Err(AppError::InvalidArgument("选中的文件和这本书不是同一份（内容已变化）".into()));
    }
    Ok(())
}

/// `book.relink` — point an in-place book at its file's new location.
///
/// Only in-place books are eligible. A copied book's file belongs to us: if it
/// is gone, re-importing restores it; letting a relink rewrite the path would
/// silently turn it into an outside file that deletion must not touch.
#[tauri::command]
#[specta::specta]
pub async fn book_relink(state: State<'_, AppState>, id: String, path: String) -> AppResult<()> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let identity = library.with(|conn| repository::source_identity(conn, &id))?;
        if !identity.external {
            return Err(AppError::InvalidArgument("这本书不是原地读，不能重新定位原文件".into()));
        }
        let target = PathBuf::from(&path);
        let canonical =
            target.canonicalize().map_err(|err| AppError::missing_source(&target, err.into()))?;
        if !canonical.is_file() {
            return Err(AppError::InvalidArgument("选中的不是文件".into()));
        }
        verify_source_hash(&canonical, &identity.content_hash)?;
        let stored = canonical.to_string_lossy().into_owned();
        library.with(|conn| repository::relink_source(conn, &id, &stored))
    })
    .await
    .map_err(|err| AppError::Message(format!("重新定位书籍文件被中断：{err}")))?
}

#[derive(specta::Type, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyIntoLibraryOutcome {
    pub copied: usize,
    /// Books that were already inside the library — skipped, not an error.
    pub skipped: usize,
    /// In-place books whose original file is gone: the reader has to relink or
    /// re-import them, which is different from a copy failure.
    pub missing: Vec<String>,
    pub failed: Vec<String>,
}

/// `book.copyIntoLibrary` — copies in-place books into the library directory
/// and drops their external marker. The original file is never moved or
/// deleted: the reader verifies and cleans it up themselves.
#[tauri::command]
#[specta::specta]
pub async fn book_copy_into_library(
    app: AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
    request_id: String,
) -> AppResult<CopyIntoLibraryOutcome> {
    let library = state.library.clone();
    let books_dir = state.layout.books_dir.clone();
    let total = ids.len();
    tauri::async_runtime::spawn_blocking(move || {
        let mut outcome = CopyIntoLibraryOutcome {
            copied: 0,
            skipped: 0,
            missing: Vec::new(),
            failed: Vec::new(),
        };
        emit_migration_progress(&app, &request_id, &library, "", 0, total);
        for (index, id) in ids.iter().enumerate() {
            match copy_into_library_one(&library, &books_dir, id) {
                Ok(true) => outcome.copied += 1,
                Ok(false) => outcome.skipped += 1,
                Err(err) => record_migration_failure(
                    &library,
                    id,
                    err,
                    &mut outcome.missing,
                    &mut outcome.failed,
                ),
            }
            emit_migration_progress(&app, &request_id, &library, id, index + 1, total);
        }
        Ok(outcome)
    })
    .await
    .map_err(|err| AppError::Message(format!("复制进书库被中断：{err}")))?
}

/// One progress event per processed book, with its title so the pill can say
/// which copy just landed instead of showing a bare counter.
fn emit_migration_progress(
    app: &AppHandle,
    request_id: &str,
    library: &Library,
    id: &str,
    done: usize,
    total: usize,
) {
    let title = if id.is_empty() {
        String::new()
    } else {
        library
            .with(|conn| repository::get(conn, id))
            .ok()
            .flatten()
            .map(|book| book.title)
            .unwrap_or_default()
    };
    // A closed window simply stops listening; the returned outcome is the
    // authoritative end state either way.
    let _ = app.emit(
        LIBRARY_MIGRATION_PROGRESS_EVENT,
        LibraryMigrationProgress { request_id: request_id.to_string(), done, total, title },
    );
}

fn record_migration_failure(
    library: &Library,
    id: &str,
    err: AppError,
    missing: &mut Vec<String>,
    failed: &mut Vec<String>,
) {
    let title = library
        .with(|conn| repository::get(conn, id))
        .ok()
        .flatten()
        .map(|book| book.title)
        .unwrap_or_else(|| id.to_string());
    if matches!(err, AppError::SourceMissing(_)) {
        missing.push(title);
    } else {
        failed.push(format!("{title}：{err}"));
    }
}

/// Returns `false` when the book is not in place — the batch caller can pass
/// any selection without turning already-copied books into failures.
fn copy_into_library_one(library: &Library, books_dir: &Path, id: &str) -> AppResult<bool> {
    // One short read for the path, format and identity the copy needs.
    let (path_text, format, identity) = library.with(|conn| {
        let (path_text, format) = repository::source(conn, id)?;
        let identity = repository::source_identity(conn, id)?;
        Ok((path_text, format, identity))
    })?;
    if !identity.external {
        return Ok(false);
    }
    let path = PathBuf::from(path_text);
    verify_source_hash(&path, &identity.content_hash)?;
    let dest = books_dir.join(format!("{id}.{}", format.extension()));
    if path.canonicalize().ok() == dest.canonicalize().ok() {
        return Err(AppError::InvalidArgument("原文件已经在书库目录中".into()));
    }
    if let Err(err) = std::fs::copy(&path, &dest) {
        std::fs::remove_file(&dest).ok();
        return Err(err.into());
    }
    let stored = dest.to_string_lossy().into_owned();
    if let Err(err) = library.with_tx(|tx| {
        tx.execute("UPDATE books SET file_path = ?1 WHERE id = ?2", [&stored, id])?;
        tx.execute("DELETE FROM external_books WHERE book_id = ?1", [id])?;
        Ok(())
    }) {
        std::fs::remove_file(&dest).ok();
        return Err(err);
    }
    Ok(true)
}

#[derive(specta::Type, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyOutOfLibraryOutcome {
    pub copied: usize,
    /// Books that were already in place — skipped, not an error.
    pub skipped: usize,
    pub missing: Vec<String>,
    pub failed: Vec<String>,
}

/// `book.copyOutOfLibrary` — copies library-owned books into a reader-chosen
/// directory outside the library and marks them as in place. The library's own
/// copy is kept: the reader verifies the new files and removes the duplicates
/// themselves. Never moves or overwrites.
#[tauri::command]
#[specta::specta]
pub async fn book_copy_out_of_library(
    app: AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
    dir: String,
    request_id: String,
) -> AppResult<CopyOutOfLibraryOutcome> {
    let library = state.library.clone();
    let data_dir = state.layout.data_dir.canonicalize().unwrap_or(state.layout.data_dir.clone());
    let books_dir = state.layout.books_dir.canonicalize().unwrap_or(state.layout.books_dir.clone());
    let total = ids.len();
    tauri::async_runtime::spawn_blocking(move || {
        let target_dir = PathBuf::from(&dir)
            .canonicalize()
            .map_err(|err| AppError::InvalidArgument(format!("选中的目录不可用：{err}")))?;
        if !target_dir.is_dir() {
            return Err(AppError::InvalidArgument("选中的不是目录".into()));
        }
        if target_dir.starts_with(&data_dir) {
            return Err(AppError::InvalidArgument("目标目录不能选在书库内".into()));
        }
        let mut outcome = CopyOutOfLibraryOutcome {
            copied: 0,
            skipped: 0,
            missing: Vec::new(),
            failed: Vec::new(),
        };
        emit_migration_progress(&app, &request_id, &library, "", 0, total);
        for (index, id) in ids.iter().enumerate() {
            match copy_out_of_library_one(&library, &books_dir, &target_dir, id) {
                Ok(true) => outcome.copied += 1,
                Ok(false) => outcome.skipped += 1,
                Err(err) => record_migration_failure(
                    &library,
                    id,
                    err,
                    &mut outcome.missing,
                    &mut outcome.failed,
                ),
            }
            emit_migration_progress(&app, &request_id, &library, id, index + 1, total);
        }
        Ok(outcome)
    })
    .await
    .map_err(|err| AppError::Message(format!("转为原地读被中断：{err}")))?
}

/// Returns `false` when the book is already in place — skip it rather than
/// writing a second copy of a file the reader already owns.
fn copy_out_of_library_one(
    library: &Library,
    books_dir: &Path,
    target_dir: &Path,
    id: &str,
) -> AppResult<bool> {
    let (path_text, format, identity, title) = library.with(|conn| {
        let (path_text, format) = repository::source(conn, id)?;
        let identity = repository::source_identity(conn, id)?;
        let title: String =
            conn.query_row("SELECT title FROM books WHERE id = ?1", [id], |row| row.get(0))?;
        Ok((path_text, format, identity, title))
    })?;
    if identity.external {
        return Ok(false);
    }
    let path = PathBuf::from(path_text);
    verify_source_hash(&path, &identity.content_hash)?;
    let books = books_dir.canonicalize().unwrap_or_else(|_| books_dir.to_path_buf());
    if !path.canonicalize().map(|p| p.starts_with(&books)).unwrap_or(false) {
        return Err(AppError::InvalidArgument("书库副本不在书库目录内".into()));
    }
    let dest = unique_dest(target_dir, &title, format.extension())?;
    if let Err(err) = std::fs::copy(&path, &dest) {
        std::fs::remove_file(&dest).ok();
        return Err(err.into());
    }
    // A short read through the copy is cheaper than trusting a partial write.
    if let Err(err) = verify_source_hash(&dest, &identity.content_hash) {
        std::fs::remove_file(&dest).ok();
        return Err(err);
    }
    let stored = dest.to_string_lossy().into_owned();
    if let Err(err) = library.with_tx(|tx| {
        tx.execute("UPDATE books SET file_path = ?1 WHERE id = ?2", [&stored, id])?;
        tx.execute("INSERT INTO external_books (book_id) VALUES (?1)", [id])?;
        Ok(())
    }) {
        std::fs::remove_file(&dest).ok();
        return Err(err);
    }
    Ok(true)
}

/// A readable file name from the shelf's title, bounded by 180 bytes so a
/// long CJK title cannot hit the filesystem's 255-byte name limit. `suffix`
/// (`" (2)"`, ...) is accounted for inside the same budget.
fn safe_filename_with_suffix(title: &str, ext: &str, suffix: &str) -> String {
    let mut stem = String::new();
    let limit = 180usize.saturating_sub(suffix.len());
    for ch in title.chars() {
        if stem.len() + ch.len_utf8() > limit {
            break;
        }
        if matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || ch.is_control() {
            stem.push('_');
        } else {
            stem.push(ch);
        }
    }
    let stem = stem.trim().trim_matches('.').trim();
    let stem = if stem.is_empty() { "book" } else { stem };
    format!("{stem}{suffix}.{ext}")
}

/// First free path for one book in `target_dir`. Two different book rows can
/// share a title and format (different editions, same name); the first copy in
/// a batch creates the file and the second must not overwrite it. Appending
/// ` (2)`, ` (3)`... keeps both files with no data loss.
fn unique_dest(target_dir: &Path, title: &str, ext: &str) -> AppResult<PathBuf> {
    for n in 1..=999 {
        let suffix = if n == 1 { String::new() } else { format!(" ({n})") };
        let dest = target_dir.join(safe_filename_with_suffix(title, ext, &suffix));
        if std::fs::symlink_metadata(&dest).is_err() {
            return Ok(dest);
        }
    }
    Err(AppError::InvalidArgument("同名副本过多，无法为这本书分配文件名".into()))
}

/// Emitted once per book while redundant library copies are cleaned up.
pub const LIBRARY_CLEANUP_PROGRESS_EVENT: &str = "book://cleanup-progress";

#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryCleanupProgress {
    pub request_id: String,
    pub done: usize,
    pub total: usize,
    pub title: String,
    pub freed_bytes: u64,
}

#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupCopiesPreview {
    pub cleanable: usize,
    pub bytes: u64,
    pub skipped: usize,
    /// First few reasons a copy cannot be cleaned, for the confirmation dialog.
    pub reasons: Vec<String>,
}

#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupCopiesOutcome {
    pub deleted: usize,
    pub bytes: u64,
    pub skipped: usize,
    pub failed: Vec<String>,
}

struct CleanupCandidate {
    title: String,
    library_copy: PathBuf,
    external_path: PathBuf,
    content_hash: String,
    size: u64,
}

/// External books whose library copy still exists. One query for the whole
/// shelf, then metadata-only checks for the preview — hashing 40 GB of files
/// just to show a button would take minutes.
fn cleanup_candidates(
    library: &Library,
    books_dir: &Path,
) -> AppResult<(Vec<CleanupCandidate>, usize, Vec<String>)> {
    let rows = library.with(|conn| -> AppResult<Vec<_>> {
        let mut stmt = conn.prepare(
            "SELECT b.id, b.title, b.format, b.file_path, b.content_hash, b.file_size \
             FROM books b JOIN external_books e ON e.book_id = b.id \
             WHERE b.deleted_at IS NULL",
        )?;
        let mapped = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, i64>(5)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row?);
        }
        Ok(out)
    })?;
    let mut candidates = Vec::new();
    let mut skipped = 0usize;
    let mut reasons = Vec::new();
    for (id, title, format, file_path, content_hash, size) in rows {
        let Some(format) = document::BookFormat::from_path(Path::new(&format!(
            "x.{}",
            format.to_ascii_lowercase()
        ))) else {
            continue;
        };
        let library_copy = books_dir.join(format!("{id}.{}", format.extension()));
        if std::fs::symlink_metadata(&library_copy).is_err() {
            continue;
        }
        let external_path = PathBuf::from(&file_path);
        let ok = content_hash.len() == 64
            && std::fs::metadata(&external_path).map(|m| m.len() == size as u64).unwrap_or(false);
        if ok {
            candidates.push(CleanupCandidate {
                title,
                library_copy,
                external_path,
                content_hash,
                size: size as u64,
            });
        } else {
            skipped += 1;
            if reasons.len() < 8 {
                reasons.push(format!("{title}：外置文件缺失或大小不符"));
            }
        }
    }
    Ok((candidates, skipped, reasons))
}

/// `book.cleanupCopiesPreview` — how many redundant library copies can be
/// deleted right now, and why the rest are kept.
#[tauri::command]
#[specta::specta]
pub async fn book_cleanup_copies_preview(
    state: State<'_, AppState>,
) -> AppResult<CleanupCopiesPreview> {
    let library = state.library.clone();
    let books_dir = state.layout.books_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (candidates, skipped, reasons) = cleanup_candidates(&library, &books_dir)?;
        Ok(CleanupCopiesPreview {
            cleanable: candidates.len(),
            bytes: candidates.iter().map(|c| c.size).sum(),
            skipped,
            reasons,
        })
    })
    .await
    .map_err(|err| AppError::Message(format!("检查书库副本被中断：{err}")))?
}

/// `book.cleanupCopies` — deletes only library copies whose external twin is
/// verified byte-for-byte against `books.content_hash`. Never touches the
/// database, covers, or any external file; a failed check skips that book.
#[tauri::command]
#[specta::specta]
pub async fn book_cleanup_copies(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
) -> AppResult<CleanupCopiesOutcome> {
    let library = state.library.clone();
    let books_dir = state.layout.books_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (candidates, skipped, reasons) = cleanup_candidates(&library, &books_dir)?;
        let total = candidates.len();
        let mut outcome = CleanupCopiesOutcome { deleted: 0, bytes: 0, skipped, failed: reasons };
        let emit = |done: usize, title: &str, freed_bytes: u64| {
            let _ = app.emit(
                LIBRARY_CLEANUP_PROGRESS_EVENT,
                LibraryCleanupProgress {
                    request_id: request_id.clone(),
                    done,
                    total,
                    title: title.to_string(),
                    freed_bytes,
                },
            );
        };
        emit(0, "", 0);
        for (index, candidate) in candidates.iter().enumerate() {
            let reason = match verify_source_hash(&candidate.external_path, &candidate.content_hash)
            {
                Err(err) => Some(format!("{}：{}", candidate.title, err)),
                Ok(()) => match std::fs::remove_file(&candidate.library_copy) {
                    Err(err) => Some(format!("{}：删除书库副本失败（{err}）", candidate.title)),
                    Ok(()) => {
                        outcome.deleted += 1;
                        outcome.bytes += candidate.size;
                        None
                    }
                },
            };
            if let Some(reason) = reason {
                outcome.failed.push(reason);
            }
            emit(index + 1, &candidate.title, outcome.bytes);
        }
        outcome.skipped += total - outcome.deleted;
        Ok(outcome)
    })
    .await
    .map_err(|err| AppError::Message(format!("清理书库副本被中断：{err}")))?
}

/// `book.export` — saves a copy of the book's own file wherever the reader
/// asks for it.
///
/// The bytes are the ones that were imported, unchanged: an epub saved here
/// opens in any other reader, a PDF in any PDF reader. That is the difference
/// from `pack.export`, which writes a `.ctz` carrying the metadata and the
/// highlights as well — richer, but only this app reads it back, so it is no
/// use for handing a book to somebody else.
///
/// The path is read under the lock and the copy happens outside it: a 200 MB
/// PDF is a slow write, and the library owns the app's single connection (see
/// the note on `with`).
#[tauri::command]
#[specta::specta]
pub async fn book_export(state: State<'_, AppState>, id: String, path: String) -> AppResult<()> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (file_path, _) = library.with(|conn| library::repository::source(conn, &id))?;
        std::fs::copy(file_path, &path)?;
        Ok(())
    })
    .await
    .map_err(|err| AppError::Message(format!("导出书籍文件被中断：{err}")))?
}

/// `book.exportWithMetadata` — saves a copy of an EPUB with the shelf's
/// supplemented metadata written into its OPF. The source file and the library's
/// own copy are untouched; so is `content_hash`, the book's identity. The bytes
/// are the book's, with the Dublin Core fields replaced — an EPUB another
/// reader can open with the right title, author and publisher on the shelf.
///
/// EPUB only: the other six formats have no OPF to write, and pretending to
/// patch a PDF's Info dictionary would be a different feature.
#[tauri::command]
#[specta::specta]
pub async fn book_export_with_metadata(
    state: State<'_, AppState>,
    id: String,
    path: String,
) -> AppResult<()> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (source, format) = library.with(|conn| repository::source(conn, &id))?;
        if format != document::BookFormat::Epub {
            return Err(AppError::UnsupportedFormat("写入元数据只支持 EPUB".into()));
        }
        let book = library
            .with(|conn| repository::get(conn, &id))?
            .ok_or_else(|| AppError::NotFound(id.clone()))?;
        let patch = EpubMetaPatch {
            title: Some(book.title),
            authors: book.authors,
            language: book.language,
            publisher: book.publisher,
            description: book.description,
            published_year: book.published_year,
            cover: shelf_cover(&library, &id)?,
        };
        let bytes = std::fs::read(&source).map_err(|err| {
            AppError::missing_source(PathBuf::from(&source).as_path(), err.into())
        })?;
        let rewritten = document::epub::write_metadata(&bytes, &patch)?;
        std::fs::write(&path, rewritten)?;
        Ok(())
    })
    .await
    .map_err(|err| AppError::Message(format!("导出任务被中断：{err}")))?
}

/// Reads the shelf's replacement cover for a book, if it has one.
///
/// Both metadata export paths need this: the picture a reader downloaded or
/// drew lives in `covers_dir`, not in the EPUB, so without it the write-back
/// keeps the book's old cover. A missing or unreadable file degrades to "no
/// replacement" rather than failing the export — the shelf entry can be
/// cleared while the file is being tidied up.
pub(crate) fn shelf_cover(library: &Library, id: &str) -> AppResult<Option<CoverImage>> {
    let Some(path) = library.with(|conn| repository::cover_path(conn, id))? else {
        return Ok(None);
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return Ok(None);
    };
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(document::safe_image_extension)
        .unwrap_or_else(|| "png".to_string());
    Ok(Some(CoverImage { extension, bytes }))
}

/// `book.source_url` — the protocol URL the reader streams the source file
/// from. Pure: the origin is a compile-time constant per platform, so this
/// does no I/O and answers instantly.
#[tauri::command]
#[specta::specta]
pub fn book_source_url(id: String) -> String {
    crate::library::book_url(&id)
}

/// `book.cover_save` — stores a PNG the frontend rendered for a book whose
/// cover cannot be extracted on the Rust side (PDF first pages, drawn by
/// pdf.js). The bytes must start with the PNG magic; anything else is a bug
/// in the caller, not user input to decode.
#[tauri::command]
#[specta::specta]
pub async fn book_cover_save(
    state: State<'_, AppState>,
    id: String,
    bytes: Vec<u8>,
) -> AppResult<()> {
    const MAX_COVER_BYTES: usize = 12 * 1024 * 1024;
    const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

    if bytes.len() > MAX_COVER_BYTES || !bytes.starts_with(&PNG_MAGIC) {
        return Err(AppError::Parse("封面必须是 PNG 且小于 12 MB".into()));
    }
    let library = state.library.clone();
    let layout = state.layout.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Only touch the disk for books the library actually knows.
        library.with(|conn| library::repository::get(conn, &id))?;
        let (bytes, extension) = library::covers::store_bytes(bytes, "png");
        let target = layout.covers_dir.join(format!("{id}.{extension}"));
        std::fs::write(&target, &bytes)?;
        library
            .with(|conn| {
                library::repository::set_cover(conn, &id, target.to_string_lossy().as_ref())
            })
            .inspect_err(|_| {
                let _ = std::fs::remove_file(&target);
            })
    })
    .await
    .map_err(|err| AppError::Message(format!("保存封面任务被中断：{err}")))?
}

/// `book.scanPaths` — turn every import source into book files.
///
/// Dropped folders can sit beside loose files in one batch, so the expansion
/// lives here rather than in the UI. The walk is read-only and runs on a
/// blocking task like every other directory walk; the answer is absolute paths
/// for `book.import` — one pipeline, one dedupe, one receipt.
#[tauri::command]
#[specta::specta]
pub async fn book_scan_paths(paths: Vec<String>) -> AppResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || Ok(library::folder::expand(&paths)))
        .await
        .unwrap_or_else(|err| Err(AppError::Message(format!("扫描导入路径失败：{err}"))))
}

/// `book.import`
///
/// Takes absolute paths chosen by the native file dialog or dropped onto the
/// window. One bad file never aborts the batch; each outcome is returned so the
/// UI can summarise what happened.
///
/// The batch is hashed, parsed and copied four files at a time (see
/// [`import::import_files`]); the whole run still lives on one blocking task, so
/// the UI thread never waits on it.
///
/// `password` only matters to `.ctzx` packs. It travels as an argument rather
/// than in a prompt callback so the whole batch runs on one blocking task.
///
/// `in_place` is off by default: books are copied into the library directory.
/// When on, ordinary book files keep their original path; packs are unpacked
/// and copied as before (there is no source file left to read in place).
#[tauri::command]
#[specta::specta]
pub async fn book_import(
    app: AppHandle,
    state: State<'_, AppState>,
    paths: Vec<String>,
    password: Option<String>,
    in_place: bool,
) -> AppResult<Vec<ImportOutcome>> {
    let library = state.library.clone();
    let layout = state.layout.clone();
    let targets: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();

    let outcomes = tauri::async_runtime::spawn_blocking(move || {
        import::import_files_opts(
            &library,
            &layout,
            &targets,
            password.as_deref(),
            in_place,
            &|done, total, path| {
                // A closed window simply stops listening; losing the event is fine.
                let _ = app.emit(
                    IMPORT_PROGRESS_EVENT,
                    ImportProgress { done, total, path: path.to_string() },
                );
            },
        )
    })
    .await
    .map_err(|err| AppError::Message(format!("导入任务被中断：{err}")))?;

    let imported = outcomes.iter().filter(|outcome| outcome.is_success()).count();
    tracing::info!(imported, total = outcomes.len(), "导入批次完成");

    backfill_deferred_chapters(state.library.clone());
    Ok(outcomes)
}

/// Extracts the chapter text of every book whose import deferred it — PDFs,
/// whose index is written but whose per-page text is not.
///
/// Fire-and-forget on purpose: the import has already answered, and the point
/// of deferring is that the shelf does not wait. Idempotent, and it clears the
/// same flag `chapters::backfill` watches, so a reader or a search racing this
/// pass is harmless and a pass that never finished simply runs again — the
/// reader's own paths pay the debt inline when that happens.
fn backfill_deferred_chapters(library: Library) {
    tauri::async_runtime::spawn_blocking(move || {
        let pending = match library.with(repository::pending_chapters) {
            Ok(pending) => pending,
            Err(err) => {
                tracing::warn!(error = %err, "查询待补章节的书失败");
                return;
            }
        };
        for id in pending {
            match chapters::backfill(&library, &id) {
                Ok(()) => tracing::debug!(book = %id, "章节正文补齐"),
                Err(err) => tracing::warn!(book = %id, error = %err, "补齐章节正文失败"),
            }
        }
    });
}

/// `pack.export` — writes one book to a `.ctz` or `.ctzx` file.
///
/// The destination extension picks the format: `.ctzx` requires `password` and
/// encrypts the archive with AES-256-GCM under an Argon2id key. `include_ai`
/// carries the book's generated guides and conversations when the caller has
/// asked for them; a plaintext pack should only do so explicitly.
#[tauri::command]
#[specta::specta]
pub async fn pack_export(
    state: State<'_, AppState>,
    id: String,
    path: String,
    password: Option<String>,
    include_ai: bool,
) -> AppResult<()> {
    let library = state.library.clone();
    let books_dir = state.layout.books_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::library::pack::export(
            &library,
            &books_dir,
            &id,
            PathBuf::from(&path).as_path(),
            password.as_deref(),
            include_ai,
        )
    })
    .await
    .map_err(|err| AppError::Message(format!("导出任务被中断：{err}")))?
}

/// `book.migrate` — move a reader's marks onto a re-imported edition.
///
/// Re-importing a file that changed is a new book: `content_hash` is the
/// identity key, so the corrected file lands beside the old one carrying
/// nothing. This copies the marks across and then removes the old edition,
/// which is what "replace" means to somebody who fixed a typo in their epub.
///
/// The old edition is deleted *after* the copy commits, and the copy leaves it
/// in place until then — so a failure here costs the reader nothing they had.
#[tauri::command]
#[specta::specta]
pub async fn book_migrate(
    state: State<'_, AppState>,
    from: String,
    to: String,
) -> AppResult<Migrated> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let moved = library::migrate::migrate(&library, &from, &to)?;
        library::delete_book(&library, &from)?;
        Ok(Migrated {
            annotations: moved.annotations,
            unlocated: moved.unlocated,
            bookmarks: moved.bookmarks,
            progress: moved.progress,
        })
    })
    .await
    .map_err(|err| AppError::Message(format!("迁移任务被中断：{err}")))?
}

/// What one `book.migrate` carried across, for the dialog that asked for it.
#[derive(specta::Type, Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Migrated {
    pub annotations: usize,
    /// Highlights whose text the new file does not contain. Reported rather
    /// than swallowed: a reader who is told "3 of 30 could not be found" knows
    /// what to look for, one who is told nothing loses three highlights.
    pub unlocated: usize,
    pub bookmarks: usize,
    pub progress: bool,
}

/// `book.delete`
#[tauri::command]
#[specta::specta]
pub async fn book_delete(state: State<'_, AppState>, id: String) -> AppResult<()> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || {
        library::delete_book(&library, &id)?;
        library.with(|conn| {
            ops::record(conn, ops::Source::Ui, "trash", std::slice::from_ref(&id), "移到回收站")
        })
    })
    .await
    .map_err(|err| AppError::Message(format!("删除任务被中断：{err}")))?
}

/// `book.deleteMany` — the shelf's batch bar.
///
/// One transaction for the whole selection rather than one `book.delete` per
/// book: twenty books meant twenty transactions, and twenty book-list
/// invalidations on the frontend. All or nothing, so a stale id cannot leave
/// the shelf half-deleted.
///
/// Emits [`DELETE_PROGRESS_EVENT`] once per book, so the shelf can count a long
/// batch down instead of watching a disabled bar. `book.delete` — one book —
/// emits nothing: a counter reading 1/1 is noise, and its dialog already has a
/// pending state on the confirm button.
#[tauri::command]
#[specta::specta]
pub async fn book_delete_many(
    app: AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> AppResult<()> {
    let library = state.library.clone();
    let data_dir = state.layout.data_dir.clone();
    let snapshot_progress = progress_of(app.clone());
    tauri::async_runtime::spawn_blocking(move || {
        // A whole-shelf selection is the one that can empty the shelf by
        // mistake. Snapshot or no delete: a safety net written after the fact
        // would be a lie.
        library::backup::snapshot_before_delete(&library, &data_dir, &snapshot_progress)?;
        library::delete_books(&library, &ids, &mut |done, total, path| {
            // A closed window simply stops listening; losing the event is fine.
            let _ = app.emit(
                DELETE_PROGRESS_EVENT,
                DeleteProgress { done, total, path: path.to_string() },
            );
        })?;
        library.with(|conn| ops::record(conn, ops::Source::Ui, "trash", &ids, "移到回收站"))
    })
    .await
    .map_err(|err| AppError::Message(format!("删除任务被中断：{err}")))?
}

/// `book.restore` — takes books back out of the trash.
///
/// One command for one book and for a batch: a restore writes a timestamp and
/// cannot fail half-way through, so there is no progress to report and no
/// all-or-nothing question worth a second command.
#[tauri::command]
#[specta::specta]
pub fn book_restore(state: State<'_, AppState>, ids: Vec<String>) -> AppResult<()> {
    library::restore_books(&state.library, &ids)?;
    state.library.with(|conn| ops::record(conn, ops::Source::Ui, "restore", &ids, "从回收站恢复"))
}

/// `book.purge` — deletes one book and its files, for good.
///
/// Reachable from the shelf's delete dialog when `delete_sources` is checked
/// (an in-place book being removed for good), and from the bin. `book.delete`
/// is the reversible half.
#[tauri::command]
#[specta::specta]
pub async fn book_purge(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    delete_sources: bool,
) -> AppResult<()> {
    let library = state.library.clone();
    let data_dir = state.layout.data_dir.clone();
    let covers_dir = state.layout.covers_dir.clone();
    let books_dir = state.layout.books_dir.clone();
    let snapshot_progress = progress_of(app);
    tauri::async_runtime::spawn_blocking(move || {
        library::backup::snapshot_before_delete(&library, &data_dir, &snapshot_progress)?;
        // Recorded before the row goes: the title is copied at write time, and
        // after the purge there is nothing left to copy it from.
        library.with(|conn| {
            ops::record(conn, ops::Source::Ui, "purge", std::slice::from_ref(&id), "彻底删除")
        })?;
        library::purge_book(&library, &id, delete_sources)?;
        // The picture kept for a single undo has nothing left to be restored
        // to.
        crate::library::forget_backups(&covers_dir, &id);
        crate::library::forget_assets(&books_dir, &id);
        Ok(())
    })
    .await
    .map_err(|err| AppError::Message(format!("彻底删除任务被中断：{err}")))?
}

/// `book.purgeMany` — the bin's batch bar. Same contract as
/// [`book_delete_many`], including the progress event.
#[tauri::command]
#[specta::specta]
pub async fn book_purge_many(
    app: AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
    delete_sources: bool,
) -> AppResult<()> {
    let library = state.library.clone();
    let data_dir = state.layout.data_dir.clone();
    let covers_dir = state.layout.covers_dir.clone();
    let books_dir = state.layout.books_dir.clone();
    let snapshot_progress = progress_of(app.clone());
    tauri::async_runtime::spawn_blocking(move || {
        library::backup::snapshot_before_delete(&library, &data_dir, &snapshot_progress)?;
        library.with(|conn| ops::record(conn, ops::Source::Ui, "purge", &ids, "彻底删除"))?;
        library::purge_books(&library, &ids, delete_sources, &mut |done, total, path| {
            let _ = app.emit(
                DELETE_PROGRESS_EVENT,
                DeleteProgress { done, total, path: path.to_string() },
            );
        })?;
        for id in &ids {
            crate::library::forget_backups(&covers_dir, id);
            crate::library::forget_assets(&books_dir, id);
        }
        Ok(())
    })
    .await
    .map_err(|err| AppError::Message(format!("彻底删除任务被中断：{err}")))?
}

/// `book.emptyTrash` — everything in the bin, gone. Returns how many books went.
#[tauri::command]
#[specta::specta]
pub async fn book_empty_trash(app: AppHandle, state: State<'_, AppState>) -> AppResult<usize> {
    let library = state.library.clone();
    let data_dir = state.layout.data_dir.clone();
    let covers_dir = state.layout.covers_dir.clone();
    let books_dir = state.layout.books_dir.clone();
    let snapshot_progress = progress_of(app);
    tauri::async_runtime::spawn_blocking(move || {
        library::backup::snapshot_before_delete(&library, &data_dir, &snapshot_progress)?;
        let ids = library::empty_trash(&library)?;
        library
            .with(|conn| ops::record(conn, ops::Source::Ui, "empty_trash", &ids, "清空回收站"))?;
        for id in &ids {
            crate::library::forget_backups(&covers_dir, id);
            crate::library::forget_assets(&books_dir, id);
        }
        Ok(ids.len())
    })
    .await
    .map_err(|err| AppError::Message(format!("清空回收站被中断：{err}")))?
}

/// `library.duplicates` — a read-only report of books that look like the same
/// book twice. It never merges or deletes; which copy to keep is the reader's.
#[tauri::command]
#[specta::specta]
pub fn library_duplicates(
    state: State<'_, AppState>,
) -> AppResult<Vec<crate::library::duplicates::DuplicateGroup>> {
    state.library.with(crate::library::duplicates::find)
}

/// `book.setFavorite`
#[tauri::command]
#[specta::specta]
pub fn book_set_favorite(state: State<'_, AppState>, id: String, favorite: bool) -> AppResult<()> {
    state.library.with_tx(|tx| {
        let changes = ops::favorite_changes(tx, std::slice::from_ref(&id), favorite)?;
        repository::set_favorite(tx, &id, favorite)?;
        ops::record_favorites(tx, &changes, favorite)
    })
}

/// `book.setFavoriteMany` — the batch bar's 收藏 / 取消收藏, one transaction.
#[tauri::command]
#[specta::specta]
pub fn book_set_favorite_many(
    state: State<'_, AppState>,
    ids: Vec<String>,
    favorite: bool,
) -> AppResult<()> {
    state.library.with_tx(|tx| {
        let changes = ops::favorite_changes(tx, &ids, favorite)?;
        repository::set_favorite_many(tx, &ids, favorite)?;
        ops::record_favorites(tx, &changes, favorite)
    })
}

/// `book.update` — rewrites title, authors and the descriptive fields, and
/// optionally the picture.
///
/// Async because of the cover: a download held inside the library's single
/// connection would freeze the shelf for as long as somebody else's server
/// takes. The bytes are fetched first; one transaction then writes the row, the
/// file and one log entry.
///
/// 🔴 **One save is one record.** The cover used to be its own command with its
/// own call id, so every save that also replaced the picture produced two rows
/// — 「改了书籍信息」 and 「换了封面」 — two lines for one click, and two undo
/// buttons for one decision. The reader has no way to know those were the same
/// action, and the log stopped being readable.
///
/// Returns whether the picture landed. A cover that will not download is not a
/// reason to drop the fields that did.
#[tauri::command]
#[specta::specta]
pub async fn book_update(
    state: State<'_, AppState>,
    id: String,
    patch: crate::library::repository::BookMetadataPatch,
    cover_url: Option<String>,
    cover_path: Option<String>,
) -> AppResult<bool> {
    // A cover the reader picked from disk wins over a catalogue URL: the
    // upload is a deliberate, local decision, while the URL is a suggestion a
    // lookup left in the sheet. Read it on a blocking thread (never hold the
    // single DB connection across file IO) and trust the *bytes*, not the file
    // name — a screenshot renamed to .jpg is still not a cover.
    let uploaded = match cover_path {
        Some(path) => Some(
            tauri::async_runtime::spawn_blocking(move || -> AppResult<(Vec<u8>, &'static str)> {
                let bytes = std::fs::read(&path)
                    .map_err(|err| AppError::Message(format!("读取封面失败：{err}")))?;
                let extension =
                    crate::library::metadata::image_extension(&bytes).ok_or_else(|| {
                        AppError::InvalidArgument("封面仅支持 JPG、PNG、WebP 或 GIF 图片".into())
                    })?;
                Ok((bytes, extension))
            })
            .await
            .map_err(|err| AppError::Message(format!("读取封面被中断：{err}")))??,
        ),
        None => None,
    };

    // With local bytes in hand there is nothing to download. `cover_summary`
    // is what the cover manager shows as the picture's source, so an upload
    // must not be mislabelled as a catalogue fill.
    let (fetched, cover_summary) = if let Some(uploaded) = uploaded {
        (Some(uploaded), "上传了自定义封面")
    } else {
        let fetched = match cover_url.as_deref() {
            Some(url) => {
                let client = crate::library::metadata::client();
                match crate::library::metadata::download_cover(&client, url).await {
                    Ok(bytes) => crate::library::metadata::image_extension(&bytes)
                        .map(|extension| (bytes, extension)),
                    // The fields still go in; the picture is one more thing the
                    // next attempt can try.
                    Err(_) => None,
                }
            }
            None => None,
        };
        (fetched, "改了书籍信息，换了封面")
    };

    let library = state.library.clone();
    let covers_dir = state.layout.covers_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let cover = fetched.as_ref().map(|(bytes, extension)| (bytes.as_slice(), *extension));
        write_update(&library, &covers_dir, &id, &patch, cover, cover_summary)
    })
    .await
    .map_err(|err| AppError::Message(format!("保存被中断：{err}")))?
}

/// The transaction half of [`book_update`], separated so the promise 「一次保存
/// 一条记录」 can be tested without a Tauri app handle.
///
/// The before-image is read first, the row is written, the picture lands if one
/// came with it, and **one** log entry covers all of it. Splitting the cover
/// back out into its own command is what produced two rows and two undo
/// buttons for one click.
fn write_update(
    library: &crate::db::Library,
    covers_dir: &std::path::Path,
    id: &str,
    patch: &crate::library::repository::BookMetadataPatch,
    cover: Option<(&[u8], &'static str)>,
    cover_summary: &'static str,
) -> AppResult<bool> {
    library.with_tx(|tx| {
        // Read first: the before-image is what makes the change undoable, and
        // after the write there is nothing left to read it from. This is the
        // one path that renames a book, so its before-image carries the old
        // title — a snapshot on its own deliberately does not.
        let mut before = ops::snapshot_of(tx, id)?;
        if let Some(image) = before.as_mut() {
            image.title = crate::library::repository::get(tx, id)?.map(|book| book.title);
        }
        crate::library::repository::update_metadata(tx, id, patch)?;

        let mut saved = false;
        if let Some((bytes, extension)) = cover {
            let (bytes, extension) = library::covers::store_bytes(bytes.to_vec(), extension);
            // `.dl.` marks a cover downloaded from a catalogue (this path is
            // the "换成这张" flow). The storage report counts only these, not
            // the picture embedded in the book's own file.
            let target = covers_dir.join(format!("{id}.dl.{extension}"));
            // 🔴 Move the picture being replaced aside **before** writing. A
            // same-format replacement overwrites those bytes, and 撤销 needs
            // them to put the old cover back. A rename, not a copy: one file,
            // not two, and the old path is free for the new picture.
            let moved = crate::library::move_aside(
                before.as_ref().and_then(|b| b.cover_path.as_deref()),
                covers_dir,
                id,
            );
            if let Err(err) = std::fs::write(&target, bytes) {
                // Put the old picture back where the row still points to it.
                if let Some((old, kept)) = &moved {
                    let _ = std::fs::rename(kept, old);
                }
                return Err(err.into());
            }
            crate::library::repository::set_cover(tx, id, target.to_string_lossy().as_ref())?;
            if let (Some(before), Some((_, kept))) = (before.as_mut(), moved) {
                before.cover_previous = Some(kept.to_string_lossy().into_owned());
            }
            saved = true;
        }

        if let Some(before) = before {
            // One record, but a distinct action when it also carried a picture:
            // 「我什么时候换过封面」 and 「谁改了出版社」 are both questions this
            // line has to answer, and a filter can only find it if the row says
            // what happened.
            let (action, summary) = if saved {
                ("update_metadata_cover", cover_summary)
            } else {
                ("update_metadata", "改了书籍信息")
            };
            ops::record_before(tx, ops::Source::Ui, action, &[before], summary)?;
        }
        Ok(saved)
    })
}

/// `book.placeholderAuthors` — books whose author list still carries a
/// placeholder (Unknown / 未知 / 未知作者 / 绘 / a stray 等). Read-only: the
/// confirm sheet prints both sides before anything is written.
#[tauri::command]
#[specta::specta]
pub fn book_placeholder_authors(
    state: State<'_, AppState>,
) -> AppResult<Vec<crate::library::authors::PlaceholderFix>> {
    state.library.with(crate::library::authors::scan)
}

/// `book.cleanPlaceholderAuthors` — drops the placeholders in one transaction,
/// one undoable log entry. Returns how many books changed.
#[tauri::command]
#[specta::specta]
pub fn book_clean_placeholder_authors(state: State<'_, AppState>) -> AppResult<usize> {
    state.library.with_tx(|tx| crate::library::authors::clean(tx).map(|fixes| fixes.len()))
}

/// Progress payload for [`IMPORT_PROGRESS_EVENT`].
#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgress {
    pub done: usize,
    pub total: usize,
    pub path: String,
}

/// Progress payload for [`DELETE_PROGRESS_EVENT`]. `path` is the source file of
/// the book whose rows just went — the same field import reports, and for the
/// same reason: the count is what the shelf draws, the path is what a log line
/// or a future summary can use.
#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteProgress {
    pub done: usize,
    pub total: usize,
    pub path: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::move_aside;

    #[test]
    fn progress_payload_is_camel_case() {
        let value = serde_json::to_value(ImportProgress {
            done: 2,
            total: 5,
            path: "/books/a.epub".into(),
        })
        .expect("payload must serialize");
        assert_eq!(value["done"], 2);
        assert_eq!(value["total"], 5);
        assert_eq!(value["path"], "/books/a.epub");
    }

    #[test]
    fn progress_event_is_namespaced() {
        assert!(IMPORT_PROGRESS_EVENT.starts_with("book://"));
        assert!(DELETE_PROGRESS_EVENT.starts_with("book://"));
        assert!(LIBRARY_MIGRATION_PROGRESS_EVENT.starts_with("book://"));
        assert_ne!(IMPORT_PROGRESS_EVENT, DELETE_PROGRESS_EVENT);
        assert_ne!(LIBRARY_MIGRATION_PROGRESS_EVENT, DELETE_PROGRESS_EVENT);
    }

    #[test]
    fn migration_progress_payload_is_camel_case() {
        let value = serde_json::to_value(LibraryMigrationProgress {
            request_id: "req-1".into(),
            done: 3,
            total: 10,
            title: "三体".into(),
        })
        .expect("payload must serialize");
        assert_eq!(value["requestId"], "req-1");
        assert_eq!(value["done"], 3);
        assert_eq!(value["total"], 10);
        assert_eq!(value["title"], "三体");
    }

    #[test]
    fn relink_accepts_only_the_same_bytes() {
        let dir = crate::document::fixture::temp_dir("relink-hash");
        let source = dir.join("source.epub");
        let other = dir.join("other.epub");
        std::fs::write(&source, b"the same book").expect("source");
        std::fs::write(&other, b"a different book").expect("other");
        let hash = import::sha256_file(&source).expect("hash");

        verify_source_hash(&source, &hash).expect("same bytes");
        assert!(verify_source_hash(&other, &hash).is_err(), "内容变了就不能把这本书绑到新文件");
        let missing = dir.join("gone.epub");
        assert!(
            matches!(verify_source_hash(&missing, &hash), Err(AppError::SourceMissing(name)) if name == "gone.epub"),
            "文件不在了要报可读的缺失错误，而不是裸 io error"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn copy_into_library_drops_the_marker_and_keeps_the_original() {
        let dir = crate::document::fixture::temp_dir("copy-into-library");
        let layout = crate::db::Layout::create(dir.clone()).expect("layout");
        let library = Library::open(&dir).expect("library");
        let source = dir.join("original.epub");
        std::fs::write(&source, b"the same book").expect("source");
        let hash = import::sha256_file(&source).expect("hash");
        let source_text = source.to_string_lossy().into_owned();

        library
            .with_tx(|tx| {
                repository::insert(
                    tx,
                    &repository::NewBook {
                        id: "b1",
                        title: "反抗者",
                        subtitle: None,
                        description: None,
                        language: None,
                        publisher: None,
                        identifier: None,
                        format: document::BookFormat::Epub,
                        content_hash: &hash,
                        file_path: &source_text,
                        file_size: 13,
                        cover_path: None,
                        authors: &[],
                    },
                )?;
                tx.execute("INSERT INTO external_books (book_id) VALUES (?1)", ["b1"])?;
                Ok(())
            })
            .expect("seed");

        copy_into_library_one(&library, &layout.books_dir, "b1").expect("migrate");
        let dest = layout.books_dir.join("b1.epub");
        assert!(dest.is_file(), "副本应落在书库目录");
        assert!(source.is_file(), "原文件必须保留");
        assert_eq!(std::fs::read(&dest).expect("dest bytes"), b"the same book");
        let (stored, _) = library.with(|conn| repository::source(conn, "b1")).expect("source");
        assert_eq!(stored, dest.to_string_lossy());
        assert!(
            !library
                .with(|conn| repository::source_identity(conn, "b1"))
                .expect("identity")
                .external,
            "迁移后应去掉原地读标记"
        );
        assert!(
            !copy_into_library_one(&library, &layout.books_dir, "b1").expect("skip"),
            "已入库的书应被跳过而不是报错"
        );
        let mut outcome = CopyIntoLibraryOutcome {
            copied: 0,
            skipped: 0,
            missing: Vec::new(),
            failed: Vec::new(),
        };
        record_migration_failure(
            &library,
            "b1",
            AppError::SourceMissing("gone.epub".into()),
            &mut outcome.missing,
            &mut outcome.failed,
        );
        record_migration_failure(
            &library,
            "b1",
            AppError::InvalidArgument("内容已变化".into()),
            &mut outcome.missing,
            &mut outcome.failed,
        );
        assert_eq!(outcome.missing, vec!["反抗者"]);
        assert_eq!(outcome.failed.len(), 1);
        assert!(outcome.failed[0].starts_with("反抗者："));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn copy_out_of_library_marks_external_keeps_copy_and_is_idempotent() {
        let dir = crate::document::fixture::temp_dir("copy-out-of-library");
        let layout = crate::db::Layout::create(dir.clone()).expect("layout");
        let target = dir.join("outside");
        std::fs::create_dir_all(&target).expect("target");
        let library = Library::open(&dir).expect("library");
        let source = layout.books_dir.join("b1.epub");
        std::fs::write(&source, b"the same book").expect("source");
        let hash = import::sha256_file(&source).expect("hash");
        let source_text = source.to_string_lossy().into_owned();

        library
            .with_tx(|tx| {
                repository::insert(
                    tx,
                    &repository::NewBook {
                        id: "b1",
                        title: "反抗者/上",
                        subtitle: None,
                        description: None,
                        language: None,
                        publisher: None,
                        identifier: None,
                        format: document::BookFormat::Epub,
                        content_hash: &hash,
                        file_path: &source_text,
                        file_size: 13,
                        cover_path: None,
                        authors: &[],
                    },
                )?;
                Ok(())
            })
            .expect("seed");

        assert!(
            copy_out_of_library_one(&library, &layout.books_dir, &target, "b1").expect("migrate")
        );
        let dest = target.join("反抗者_上.epub");
        assert!(dest.is_file(), "副本应落在用户选的目录");
        assert!(source.is_file(), "书库副本必须保留");
        assert_eq!(std::fs::read(&dest).expect("dest bytes"), b"the same book");
        let (stored, _) = library.with(|conn| repository::source(conn, "b1")).expect("source");
        assert_eq!(stored, dest.to_string_lossy());
        assert!(
            library
                .with(|conn| repository::source_identity(conn, "b1"))
                .expect("identity")
                .external,
            "迁移后应写入原地读标记"
        );
        assert!(
            !copy_out_of_library_one(&library, &layout.books_dir, &target, "b1").expect("skip"),
            "已原地读的书应跳过"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cleanup_preflight_keeps_books_whose_external_file_is_missing_or_wrong_size() {
        let dir = crate::document::fixture::temp_dir("cleanup-preflight");
        let layout = crate::db::Layout::create(dir.clone()).expect("layout");
        let outside = dir.join("outside");
        std::fs::create_dir_all(&outside).expect("outside");
        let library = Library::open(&dir).expect("library");

        for (id, bytes, external_bytes) in [
            ("ok", b"the same bytes".as_slice(), b"the same bytes".as_slice()),
            ("bad", b"library copy".as_slice(), b"different size".as_slice()),
        ] {
            let source = layout.books_dir.join(format!("{id}.epub"));
            std::fs::write(&source, bytes).expect("library copy");
            let external = outside.join(format!("{id}.epub"));
            std::fs::write(&external, external_bytes).expect("external file");
            let hash = import::sha256_file(&source).expect("hash");
            let external_text = external.to_string_lossy().into_owned();
            library
                .with_tx(|tx| {
                    repository::insert(
                        tx,
                        &repository::NewBook {
                            id,
                            title: id,
                            subtitle: None,
                            description: None,
                            language: None,
                            publisher: None,
                            identifier: None,
                            format: document::BookFormat::Epub,
                            content_hash: &hash,
                            file_path: &external_text,
                            file_size: bytes.len() as i64,
                            cover_path: None,
                            authors: &[],
                        },
                    )?;
                    tx.execute("INSERT INTO external_books (book_id) VALUES (?1)", [id])?;
                    Ok(())
                })
                .expect("seed");
        }

        let (candidates, skipped, reasons) =
            cleanup_candidates(&library, &layout.books_dir).expect("preflight");
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].title, "ok");
        assert_eq!(skipped, 1);
        assert_eq!(reasons.len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn safe_filename_keeps_a_readable_stem_without_path_characters() {
        assert_eq!(
            safe_filename_with_suffix("反抗者/上: 修订版", "epub", ""),
            "反抗者_上_ 修订版.epub"
        );
        assert_eq!(safe_filename_with_suffix("...", "pdf", ""), "book.pdf");
        assert!(safe_filename_with_suffix(&"书".repeat(100), "epub", "").len() <= 185);
        assert!(safe_filename_with_suffix(&"书".repeat(100), "epub", " (12)").len() <= 185);
    }

    #[test]
    fn a_same_titled_book_gets_a_numbered_copy_instead_of_overwriting() {
        let dir = crate::document::fixture::temp_dir("copy-out-duplicate-title");
        let layout = crate::db::Layout::create(dir.clone()).expect("layout");
        let target = dir.join("outside");
        std::fs::create_dir_all(&target).expect("target");
        let library = Library::open(&dir).expect("library");

        for (id, bytes) in
            [("b1", b"first edition".as_slice()), ("b2", b"second edition".as_slice())]
        {
            let source = layout.books_dir.join(format!("{id}.epub"));
            std::fs::write(&source, bytes).expect("source");
            let hash = import::sha256_file(&source).expect("hash");
            let source_text = source.to_string_lossy().into_owned();
            library
                .with_tx(|tx| {
                    repository::insert(
                        tx,
                        &repository::NewBook {
                            id,
                            title: "同名书",
                            subtitle: None,
                            description: None,
                            language: None,
                            publisher: None,
                            identifier: None,
                            format: document::BookFormat::Epub,
                            content_hash: &hash,
                            file_path: &source_text,
                            file_size: bytes.len() as i64,
                            cover_path: None,
                            authors: &[],
                        },
                    )?;
                    Ok(())
                })
                .expect("seed");
        }

        assert!(copy_out_of_library_one(&library, &layout.books_dir, &target, "b1").expect("b1"));
        assert!(copy_out_of_library_one(&library, &layout.books_dir, &target, "b2").expect("b2"));
        let first = target.join("同名书.epub");
        let second = target.join("同名书 (2).epub");
        assert_eq!(std::fs::read(&first).expect("first"), b"first edition");
        assert_eq!(std::fs::read(&second).expect("second"), b"second edition");
        assert_eq!(
            library.with(|conn| repository::source(conn, "b2")).expect("source").0,
            second.to_string_lossy()
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The footprint card's 补充封面 must count only catalogue downloads
    /// (`.dl.{ext}`), never the picture a book shipped with (`{id}.{ext}`), an
    /// undo backup (`{id}.prev.{ext}`), or a character portrait (a directory).
    #[test]
    fn downloaded_cover_bytes_counts_only_referenced_files() {
        let dir = crate::document::fixture::temp_dir("cover-bytes");
        std::fs::create_dir_all(dir.join("portraits")).expect("portraits");
        // A referenced downloaded cover: counted.
        let cover = dir.join("a.dl.jpg");
        std::fs::write(&cover, vec![b'x'; 100]).expect("dl cover");
        // An orphan with the same marker but no row pointing at it: not counted.
        std::fs::write(dir.join("orphan.dl.jpg"), vec![b'x'; 999]).expect("orphan");
        // Embedded cover, undo backup and a portrait: never referenced by the
        // catalogue-download query.
        std::fs::write(dir.join("b.jpg"), vec![b'y'; 200]).expect("embedded cover");
        std::fs::write(dir.join("a.prev.jpg"), vec![b'z'; 300]).expect("backup");
        std::fs::write(dir.join("portraits/hero.png"), vec![b'p'; 400]).expect("portrait");
        // A referenced path outside the covers dir must not be read.
        let outside = dir.parent().expect("parent").join("outside.dl.jpg");
        std::fs::write(&outside, vec![b'q'; 888]).expect("outside");

        let referenced =
            vec![cover.to_string_lossy().into_owned(), outside.to_string_lossy().into_owned()];
        assert_eq!(downloaded_cover_bytes(&dir, &referenced), 100);
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_file(&outside).ok();
    }

    /// 🔴 One save is one record. The cover used to be a separate command with
    /// its own call id, so a save that also replaced the picture left two rows
    /// — 「改了书籍信息」 and 「换了封面」 — and two undo buttons for one click. A
    /// reader cannot tell those were the same decision.
    #[test]
    fn one_save_writes_one_record_even_when_it_changes_the_cover() {
        let dir = crate::document::fixture::temp_dir("book-update-cover");
        let library = crate::db::Library::open(&dir).expect("open");
        let covers = dir.join("covers");
        std::fs::create_dir_all(&covers).expect("covers");

        library
            .with_tx(|tx| {
                crate::library::repository::insert(
                    tx,
                    &crate::library::repository::NewBook {
                        id: "b1",
                        title: "三体",
                        subtitle: None,
                        description: None,
                        language: Some("zh"),
                        publisher: None,
                        identifier: None,
                        format: crate::document::BookFormat::Epub,
                        content_hash: "h1",
                        file_path: "/books/x.epub",
                        file_size: 1,
                        cover_path: None,
                        authors: &[],
                    },
                )
            })
            .expect("seed");

        let patch = crate::library::repository::BookMetadataPatch {
            title: "三体".into(),
            subtitle: None,
            publisher: Some("重庆出版社".into()),
            language: Some("zh".into()),
            isbn: None,
            published_year: None,
            description: None,
            rating: None,
            rating_count: None,
            rating_source: None,
            douban_url: None,
            authors: Vec::new(),
        };
        let jpeg = b"\xff\xd8\xff\xe0";
        let saved = write_update(
            &library,
            &covers,
            "b1",
            &patch,
            Some((jpeg, "jpg")),
            "改了书籍信息，换了封面",
        )
        .expect("save");
        assert!(saved, "封面写进去了");

        let rows = library.with(|conn| crate::library::ops::list(conn, 10)).expect("list");
        assert_eq!(rows.len(), 1, "一次保存只有一条记录");
        assert_eq!(rows[0].action, "update_metadata_cover", "这一行说自己换了封面");
        assert!(rows[0].summary.contains("封面"), "摘要要说清这次也换了封面");
        assert!(rows[0].undoable, "一条记录，一个撤销按钮");

        let book = library.with(|conn| crate::library::repository::get(conn, "b1"));
        let book = book.expect("get").expect("b1");
        assert_eq!(book.publisher.as_deref(), Some("重庆出版社"));
        assert!(book.cover_url.is_some());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 🔴 A save from the metadata sheet rewrites the whole row, title included.
    /// Undo used to report success while putting the *new* title back — the
    /// before-image had no `title` key, so `restore` carried the current value
    /// through. The reader's long title never came back.
    #[test]
    fn undo_puts_back_the_title_a_save_changed() {
        let dir = crate::document::fixture::temp_dir("book-title-undo");
        let library = crate::db::Library::open(&dir).expect("open");
        let covers = dir.join("covers");

        library
            .with_tx(|tx| {
                crate::library::repository::insert(
                    tx,
                    &crate::library::repository::NewBook {
                        id: "b1",
                        title: "安乐死现场【上海译文出品！】",
                        subtitle: None,
                        description: None,
                        language: Some("zh"),
                        publisher: None,
                        identifier: None,
                        format: crate::document::BookFormat::Epub,
                        content_hash: "h1",
                        file_path: "/books/x.epub",
                        file_size: 1,
                        cover_path: None,
                        authors: &[],
                    },
                )
            })
            .expect("seed");

        let patch = crate::library::repository::BookMetadataPatch {
            title: "安乐死现场".into(),
            subtitle: None,
            publisher: None,
            language: Some("zh".into()),
            isbn: Some("9787532786633".into()),
            published_year: Some(2021),
            description: Some("什么才是幸福的死亡？".into()),
            rating: None,
            rating_count: None,
            rating_source: None,
            douban_url: None,
            authors: Vec::new(),
        };
        write_update(&library, &covers, "b1", &patch, None, "改了书籍信息").expect("save");

        let call_id = library.with(|conn| crate::library::ops::list(conn, 10)).expect("list")[0]
            .call_id
            .clone();
        let outcome =
            library.with_tx(|tx| crate::library::ops::undo(tx, &call_id, &covers)).expect("undo");
        assert_eq!(outcome, crate::library::ops::Undo { undone: 1, skipped: 0 });

        let book = library
            .with(|conn| crate::library::repository::get(conn, "b1"))
            .expect("get")
            .expect("b1");
        assert_eq!(book.title, "安乐死现场【上海译文出品！】", "旧书名回来了");
        assert_eq!(book.isbn, None, "同一份 before-image 里的其他字段也回来了");
        assert_eq!(book.description, None);
        assert_eq!(book.published_year, None);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// An uploaded picture is the same file write as a catalogue download, but
    /// its source must be labelled honestly: the cover manager reads this
    /// summary to say where the picture came from. Asserting it here keeps a
    /// future refactor from silently calling every upload a catalogue fill.
    #[test]
    fn an_uploaded_cover_is_labelled_as_an_upload_in_the_log() {
        let dir = crate::document::fixture::temp_dir("book-upload-cover");
        let library = crate::db::Library::open(&dir).expect("open");
        let covers = dir.join("covers");
        std::fs::create_dir_all(&covers).expect("covers");

        library
            .with_tx(|tx| {
                crate::library::repository::insert(
                    tx,
                    &crate::library::repository::NewBook {
                        id: "b1",
                        title: "三体",
                        subtitle: None,
                        description: None,
                        language: None,
                        publisher: None,
                        identifier: None,
                        format: crate::document::BookFormat::Epub,
                        content_hash: "h1",
                        file_path: "/books/x.epub",
                        file_size: 1,
                        cover_path: None,
                        authors: &[],
                    },
                )
            })
            .expect("seed");

        let patch = crate::library::repository::BookMetadataPatch {
            title: "三体".into(),
            authors: Vec::new(),
            subtitle: None,
            publisher: None,
            language: None,
            isbn: None,
            published_year: None,
            description: None,
            rating: None,
            rating_count: None,
            rating_source: None,
            douban_url: None,
        };
        let jpeg = b"\xff\xd8\xff\xe0";
        write_update(&library, &covers, "b1", &patch, Some((jpeg, "jpg")), "上传了自定义封面")
            .expect("save");

        let rows = library.with(|conn| crate::library::ops::list(conn, 10)).expect("list");
        assert_eq!(rows.len(), 1, "一次上传一条记录");
        assert_eq!(rows[0].action, "update_metadata_cover", "在封面历史里可见");
        assert_eq!(rows[0].summary, "上传了自定义封面", "来源标注为上传，而非目录补全");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 🔴 The whole promise of 撤销: replace a cover, undo, and the book is
    /// showing its own picture again. The old file is gone from its old path by
    /// then, so this only works because the replacement moved it aside first.
    #[test]
    fn undo_puts_the_replaced_cover_back() {
        let dir = crate::document::fixture::temp_dir("book-cover-undo");
        let library = crate::db::Library::open(&dir).expect("open");
        let covers = dir.join("covers");
        std::fs::create_dir_all(&covers).expect("covers");

        let old = covers.join("b1.png");
        std::fs::write(&old, b"\x89PNG\r\n\x1a\nold").expect("old cover");

        library
            .with_tx(|tx| {
                crate::library::repository::insert(
                    tx,
                    &crate::library::repository::NewBook {
                        id: "b1",
                        title: "三体",
                        subtitle: None,
                        description: None,
                        language: Some("zh"),
                        publisher: None,
                        identifier: None,
                        format: crate::document::BookFormat::Epub,
                        content_hash: "h1",
                        file_path: "/books/x.epub",
                        file_size: 1,
                        cover_path: Some(old.to_str().expect("path")),
                        authors: &[],
                    },
                )
            })
            .expect("seed");

        let patch = crate::library::repository::BookMetadataPatch {
            title: "三体".into(),
            subtitle: None,
            publisher: None,
            language: Some("zh".into()),
            isbn: None,
            published_year: None,
            description: None,
            rating: None,
            rating_count: None,
            rating_source: None,
            douban_url: None,
            authors: Vec::new(),
        };
        let jpeg = b"\xff\xd8\xffnew";
        write_update(
            &library,
            &covers,
            "b1",
            &patch,
            Some((jpeg, "jpg")),
            "改了书籍信息，换了封面",
        )
        .expect("save");

        let replaced = library
            .with(|conn| crate::library::repository::cover_path(conn, "b1"))
            .expect("path")
            .expect("cover");
        assert_eq!(std::fs::read(&replaced).expect("read"), jpeg, "新封面已就位");

        let call_id = library.with(|conn| crate::library::ops::list(conn, 10)).expect("list")[0]
            .call_id
            .clone();
        library.with_tx(|tx| crate::library::ops::undo(tx, &call_id, &covers)).expect("undo");

        let restored = library
            .with(|conn| crate::library::repository::cover_path(conn, "b1"))
            .expect("path")
            .expect("cover");
        assert_eq!(
            std::fs::read(&restored).expect("read"),
            b"\x89PNG\r\n\x1a\nold",
            "原封面的字节回来了"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 🔴 The picture a replacement takes away is **moved**, not deleted: 撤销
    /// has to be able to put it back, and a same-format replacement would
    /// otherwise overwrite the bytes. This pins both halves — our own file is
    /// moved and keeps its bytes, a file outside our directory is left alone.
    #[test]
    fn a_replaced_cover_is_moved_aside_and_kept() {
        let dir = crate::document::fixture::temp_dir("book-cover-aside");
        let covers = dir.join("covers");
        std::fs::create_dir_all(&covers).expect("covers");
        let old = covers.join("b1.jpg");
        std::fs::write(&old, b"\xff\xd8\xffold").expect("old cover");

        let (from, kept) =
            move_aside(Some(old.to_str().expect("path")), &covers, "b1").expect("moved");
        assert_eq!(from, old);
        assert!(!from.exists(), "旧路径让出来给新文件");
        assert_eq!(std::fs::read(&kept).expect("kept"), b"\xff\xd8\xffold", "字节还在");
        assert_eq!(kept.parent(), Some(covers.as_path()));

        // An imported cover pointing at the reader's own file: not ours to move.
        let outside = dir.join("mine.jpg");
        std::fs::write(&outside, b"x").expect("mine");
        assert_eq!(move_aside(Some(outside.to_str().expect("path")), &covers, "b1"), None);
        assert!(outside.exists(), "读者自己的文件原地不动");

        // No previous picture at all.
        assert_eq!(move_aside(None, &covers, "b1"), None);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_retained_original_is_not_deleted_when_replaced_again() {
        // Undo points the row back at `{id}.prev.{ext}`. Re-downloading must
        // keep that file — the old code called forget_backups first, deleted
        // the source, then failed the rename: the book lost its own cover.
        let dir = crate::document::fixture::temp_dir("book-cover-retained");
        let covers = dir.join("covers");
        std::fs::create_dir_all(&covers).expect("covers");
        let prev = covers.join("b1.prev.jpg");
        std::fs::write(&prev, b"\xff\xd8\xfforiginal").expect("original");

        let (from, kept) =
            move_aside(Some(prev.to_str().expect("path")), &covers, "b1").expect("kept in place");
        assert_eq!(from, prev);
        assert_eq!(kept, prev);
        assert_eq!(std::fs::read(&prev).expect("still there"), b"\xff\xd8\xfforiginal");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn delete_progress_payload_is_camel_case() {
        let value = serde_json::to_value(DeleteProgress {
            done: 3,
            total: 12,
            path: "/books/b.epub".into(),
        })
        .expect("payload must serialize");
        assert_eq!(value["done"], 3);
        assert_eq!(value["total"], 12);
        assert_eq!(value["path"], "/books/b.epub");
    }
}
