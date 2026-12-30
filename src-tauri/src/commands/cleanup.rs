//! `ai.*` 整理书籍信息：脏书名拆成干净书名 + 作者，只出建议。

use serde::Serialize;
use tauri::State;

use crate::ai::is_ready;
use crate::error::{AppError, AppResult};
use crate::library::cleanup::{self, CleanupApply, CleanupSuggestion};
use crate::library::imprint::{self, ImprintSuggestion};
use crate::state::AppState;

/// What one cleanup run produced. `failedBatches` is reported rather than
/// folded into a shorter list, same as `TagRun`.
#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupRun {
    pub suggestions: Vec<CleanupSuggestion>,
    /// 参与这次建议的书（选中且还没有作者的）。
    pub considered: usize,
    /// 没有作者但超出这一轮上限的，留给下一次。
    pub remaining: usize,
    pub failed_batches: usize,
}

/// `ai.cleanSuggest` — asks the model to split the selected books' dirty titles
/// into a clean title and authors. Returns suggestions only; nothing is written.
#[tauri::command]
#[specta::specta]
pub async fn ai_clean_suggest(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> AppResult<CleanupRun> {
    if ids.is_empty() {
        return Err(AppError::InvalidArgument("先选中要整理的书".into()));
    }
    let config = crate::ai::config(&state.library)?;
    if !is_ready(&config) {
        return Err(AppError::InvalidArgument(super::ai::NOT_CONFIGURED.into()));
    }

    let books = state.library.with(|conn| cleanup::missing_authors(conn, &ids))?;
    if books.is_empty() {
        return Err(AppError::InvalidArgument("选中的书都已经有作者了".into()));
    }
    let remaining = books.len().saturating_sub(cleanup::RUN_LIMIT);
    let batch: Vec<_> = books.into_iter().take(cleanup::RUN_LIMIT).collect();
    let considered = batch.len();

    let client = super::ai::client()?;
    let mut suggestions = Vec::new();
    let mut failed_batches = 0;
    let mut last_error = None;
    for chunk in batch.chunks(cleanup::BATCH) {
        match cleanup::suggest(&client, &config, chunk).await {
            Ok(found) => suggestions.extend(found),
            Err(err) => {
                // One dead batch must not throw away what the others brought
                // back — the same rule the AI tag run follows.
                failed_batches += 1;
                tracing::warn!(error = %err, "这一批整理建议没出来");
                last_error = Some(err);
            }
        }
    }
    if suggestions.is_empty() {
        return Err(last_error.unwrap_or_else(|| AppError::Message("模型没有给出整理建议".into())));
    }
    Ok(CleanupRun { suggestions, considered, remaining, failed_batches })
}

/// `ai.cleanBook` — one book, asked from the edit sheet. Works on books that
/// already have an author (the common case is a wrong one) and also splits a
/// subtitle out of the title. Returns a suggestion only; the sheet fills its
/// form fields and the reader still presses 保存.
#[tauri::command]
#[specta::specta]
pub async fn ai_clean_book(state: State<'_, AppState>, id: String) -> AppResult<CleanupSuggestion> {
    let config = crate::ai::config(&state.library)?;
    if !is_ready(&config) {
        return Err(AppError::InvalidArgument(super::ai::NOT_CONFIGURED.into()));
    }
    let book = state
        .library
        .with(|conn| crate::library::repository::get(conn, &id))?
        .ok_or_else(|| AppError::NotFound(id.clone()))?;
    let client = super::ai::client()?;
    cleanup::suggest_one(&client, &config, &book).await
}

/// `ai.imprintBook` — reads the book's first few pages (copyright page, title
/// page) and extracts publisher / year / ISBN / description from them, with a
/// verbatim snippet for the reader to check. Returns a suggestion only; the
/// edit sheet fills its form and the reader still presses 保存.
#[tauri::command]
#[specta::specta]
pub async fn ai_imprint_book(
    state: State<'_, AppState>,
    id: String,
) -> AppResult<ImprintSuggestion> {
    let config = crate::ai::config(&state.library)?;
    if !is_ready(&config) {
        return Err(AppError::InvalidArgument(super::ai::NOT_CONFIGURED.into()));
    }
    let book = state
        .library
        .with(|conn| crate::library::repository::get(conn, &id))?
        .ok_or_else(|| AppError::NotFound(id.clone()))?;
    let excerpt = imprint::front_matter(&state.library, &book.id)?;
    if excerpt.trim().is_empty() {
        return Err(AppError::Message("这本书的前几页没有可读的文字，可能是扫描件或纯图片".into()));
    }
    let client = super::ai::client()?;
    imprint::extract(&client, &config, &book, &excerpt).await
}

/// `ai.cleanApply` — writes the rows the reader kept, one transaction, logged as
/// `ai` and undoable.
#[tauri::command]
#[specta::specta]
pub fn ai_clean_apply(state: State<'_, AppState>, items: Vec<CleanupApply>) -> AppResult<usize> {
    cleanup::apply(&state.library, &items)
}
