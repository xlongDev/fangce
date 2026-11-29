//! `reader.*` commands: chapter index, chapter bodies and progress.
//!
//! Building a chapter index for a book imported before the reader engine
//! existed touches the source file, and so does paying off a PDF's deferred
//! text, so both of those paths run on a blocking task. The progress write is
//! a single indexed row and stays synchronous.

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::library::chapters::{self, ChapterContent, ChapterMeta};
use crate::library::repository;
use crate::state::AppState;

/// `reader.toc` — chapter metadata in reading order.
#[tauri::command]
#[specta::specta]
pub async fn reader_toc(
    state: State<'_, AppState>,
    book_id: String,
) -> AppResult<Vec<ChapterMeta>> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || chapters::ensure(&library, &book_id))
        .await
        .map_err(|err| AppError::Message(format!("目录加载被中断：{err}")))?
}

/// `reader.reindex` — rebuild the chapter index from the book's own outline.
///
/// Books imported before the EPUB parser followed the outline kept spine
/// sections instead, so the summary drawer listed covers and CIP pages the
/// reader's table of contents never shows. The source stays untouched; only
/// the derived index and its now-misaligned summaries are rebuilt.
#[tauri::command]
#[specta::specta]
pub async fn reader_reindex(
    state: State<'_, AppState>,
    book_id: String,
) -> AppResult<Vec<ChapterMeta>> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || chapters::reindex(&library, &book_id))
        .await
        .map_err(|err| AppError::Message(format!("目录重建被中断：{err}")))?
}

/// `reader.chapter` — the body of one chapter.
///
/// Async despite being a row lookup: a book whose text was deferred (PDF) has
/// its extraction run here on first read, and that decodes the whole document.
#[tauri::command]
#[specta::specta]
pub async fn reader_chapter(
    state: State<'_, AppState>,
    book_id: String,
    idx: usize,
) -> AppResult<ChapterContent> {
    let library = state.library.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let found = chapters::content_ready(&library, &book_id, idx)?;
        found.ok_or_else(|| AppError::NotFound(format!("第 {} 章", idx + 1)))
    })
    .await
    .map_err(|err| AppError::Message(format!("章节加载被中断：{err}")))?
}

/// `reader.setProgress` — records a 0..1 reading position.
///
/// `location` is an opaque anchor for engines that cannot resume from the
/// fraction alone (a CFI for foliate-rendered Kindle books). `None` keeps the
/// stored anchor, so the prose path never clears a Kindle position.
#[tauri::command]
#[specta::specta]
pub fn reader_set_progress(
    state: State<'_, AppState>,
    book_id: String,
    progress: f64,
    location: Option<String>,
) -> AppResult<()> {
    state
        .library
        .with(|conn| repository::set_progress(conn, &book_id, progress, location.as_deref()))
}
