//! `glossary.*` — one book's preferred renderings for its proper names.

use tauri::State;

use crate::ai::is_ready;
use crate::error::{AppError, AppResult};
use crate::library::glossary::{self, GlossaryTerm};
use crate::library::ops;
use crate::state::AppState;

/// `glossary.list` — every pair saved for this book.
#[tauri::command]
#[specta::specta]
pub fn glossary_list(state: State<'_, AppState>, book_id: String) -> AppResult<Vec<GlossaryTerm>> {
    state.library.with(|conn| glossary::list(conn, &book_id))
}

/// `glossary.suggest` — model-proposed renderings from the book's own graph.
/// Read-only: the reader still has to press 应用 before anything is stored.
#[tauri::command]
#[specta::specta]
pub async fn glossary_suggest(
    state: State<'_, AppState>,
    book_id: String,
) -> AppResult<Vec<GlossaryTerm>> {
    let config = crate::ai::config(&state.library)?;
    if !is_ready(&config) {
        return Err(AppError::InvalidArgument(super::ai::NOT_CONFIGURED.into()));
    }
    let rows = state.library.with(|conn| glossary::candidates(conn, &book_id))?;
    if rows.is_empty() {
        return Err(AppError::InvalidArgument("这本书还没有专名，先生成知识图谱".into()));
    }
    let client = super::ai::client()?;
    glossary::suggest(&client, &config, &rows).await
}

/// `glossary.apply` — writes only the pairs the reader kept. The log source is
/// `ai`: the model drafted them, this click is what made them rules.
#[tauri::command]
#[specta::specta]
pub fn glossary_apply(
    state: State<'_, AppState>,
    book_id: String,
    terms: Vec<GlossaryTerm>,
) -> AppResult<usize> {
    let summary = format!("应用了 {} 条 AI 译名建议", terms.len());
    state.library.with_tx(|tx| {
        let written = glossary::save(tx, &book_id, &terms)?;
        ops::record(
            tx,
            ops::Source::Ai,
            "glossary_apply",
            std::slice::from_ref(&book_id),
            &summary,
        )?;
        Ok(written)
    })
}

/// `glossary.set` — one pair typed by the reader. Same table as the AI path,
/// different log source, so 操作记录 can tell who chose the rendering.
#[tauri::command]
#[specta::specta]
pub fn glossary_set(
    state: State<'_, AppState>,
    book_id: String,
    source: String,
    target: String,
) -> AppResult<Vec<GlossaryTerm>> {
    let pair = [GlossaryTerm { source, target }];
    state.library.with_tx(|tx| {
        let written = glossary::save(tx, &book_id, &pair)?;
        if written == 0 {
            return Err(AppError::InvalidArgument("原文和译名都不能为空".into()));
        }
        ops::record(
            tx,
            ops::Source::Ui,
            "glossary_set",
            std::slice::from_ref(&book_id),
            &format!("设置了译名：{}", pair[0].source.trim()),
        )?;
        glossary::list(tx, &book_id)
    })
}

/// `glossary.delete` — drops one rule.
#[tauri::command]
#[specta::specta]
pub fn glossary_delete(
    state: State<'_, AppState>,
    book_id: String,
    source: String,
) -> AppResult<Vec<GlossaryTerm>> {
    state.library.with_tx(|tx| {
        glossary::remove(tx, &book_id, &source)?;
        ops::record(
            tx,
            ops::Source::Ui,
            "glossary_delete",
            std::slice::from_ref(&book_id),
            &format!("删除了译名：{}", source.trim()),
        )?;
        glossary::list(tx, &book_id)
    })
}
