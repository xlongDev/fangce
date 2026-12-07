//! `lookup.*` commands: the external references the selection toolbar queries —
//! DeepL for instant translation and Wikipedia for term summaries. The
//! dictionary actions live in `commands/dictionary.rs`, because theirs is not a
//! network call: the platform's own dictionary and the imported bundles are both
//! local.

use tauri::State;

use crate::ai::lookup::{self, Translation, WebDefinition, WikiSummary};
use crate::error::AppResult;
use crate::library::glossary;
use crate::state::AppState;

/// `lookup.translate` — one DeepL round trip, no streaming: a paragraph comes
/// back in well under a second and the popup renders it whole. The key lives
/// in the same settings row as the AI config; an empty key is the frontend's
/// signal to fall back to the streaming AI translation instead.
#[tauri::command]
#[specta::specta]
pub async fn lookup_translate(
    state: State<'_, AppState>,
    text: String,
    context: Option<String>,
    book_id: String,
) -> AppResult<Translation> {
    let config = crate::ai::config(&state.library)?;
    let mut guidance = context.unwrap_or_default();
    // Only pairs that actually occur here go into DeepL's context: it is a
    // free-text hint, so a long unrelated glossary would dilute the passage.
    let terms = state.library.with(|conn| glossary::list(conn, &book_id))?;
    let relevant = glossary::relevant(&terms, &format!("{text}\n{guidance}"));
    let line = glossary::context_line(&relevant);
    if !line.is_empty() {
        if !guidance.is_empty() {
            guidance.push('\n');
        }
        guidance.push_str(&line);
    }
    let client = super::ai::client()?;
    lookup::deepl_translate(&client, &config.deepl_key, &text, &guidance).await
}

/// `lookup.wikipedia` — best-matching article summary for a term, zh wiki
/// first for CJK selections with the English edition as fallback.
#[tauri::command]
#[specta::specta]
pub async fn lookup_wikipedia(term: String) -> AppResult<WikiSummary> {
    let client = super::ai::client()?;
    lookup::wikipedia_summary(&client, &term).await
}

/// `lookup.wiktionary` — 维基词典 sense blocks (reader's language first,
/// English fallback), key-free and open.
#[tauri::command]
#[specta::specta]
pub async fn lookup_wiktionary(term: String) -> AppResult<Vec<WebDefinition>> {
    let client = super::ai::client()?;
    lookup::wiktionary_definitions(&client, &term).await
}

/// `lookup.urban` — Urban Dictionary's top slang definitions, key-free.
#[tauri::command]
#[specta::specta]
pub async fn lookup_urban(term: String) -> AppResult<Vec<WebDefinition>> {
    let client = super::ai::client()?;
    lookup::urban_definitions(&client, &term).await
}
