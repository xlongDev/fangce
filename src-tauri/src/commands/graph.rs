//! `graph.*` commands: knowledge graph status, build and query.
//!
//! The build runs chapter by chapter over the chat endpoint and reports
//! progress as events, mirroring the RAG index flow.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;

use crate::ai::chat::{ChatMessage, Role};
use crate::ai::{self, is_ready};
use crate::error::{AppError, AppResult};
use crate::library::characters::{self, PackedCharacter};
use crate::library::graph::{self, GraphEntity, GraphView};
use crate::library::{character_bio, ops};
use crate::state::AppState;

use super::ai::{NOT_CONFIGURED, StreamArgs, blank, emit, replay, run_stream};

/// Progress of one book's graph build.
pub const GRAPH_BUILD_EVENT: &str = "graph://build-progress";

// The payload is defined next to the accumulator that produces it, so the
// counts the panel sees are exactly the counts used to build the final report.
pub use crate::library::graph::GraphProgress;

/// Node and edge counts plus the chat model that would do the extraction.
#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphStatus {
    pub entities: usize,
    pub relations: usize,
    pub model: String,
}

/// `graph.status` — what the panel needs to decide what to show.
#[tauri::command]
#[specta::specta]
pub fn graph_status(state: State<'_, AppState>, book_id: String) -> AppResult<GraphStatus> {
    let (entities, relations) = state.library.with(|conn| graph::counts(conn, &book_id))?;
    let model = ai::config(&state.library)?.model;
    Ok(GraphStatus { entities, relations, model })
}

/// `graph.build` — extracts entities and relations chapter by chapter and
/// replaces the book's graph. Progress arrives on [`GRAPH_BUILD_EVENT`].
#[tauri::command]
#[specta::specta]
pub async fn graph_build(
    app: AppHandle,
    state: State<'_, AppState>,
    book_id: String,
) -> AppResult<crate::library::graph::GraphBuildReport> {
    let config = ai::config(&state.library)?;
    let client = super::ai::client()?;
    let library = state.library.clone();
    // Registered before the first call so a stop arriving mid-extraction
    // reaches the same flag the stream callbacks read.
    let cancel = state.graph_runs.begin(&book_id);

    let entities = graph::build(&library, &client, &config, &book_id, &cancel, &|progress| {
        // A closed window just stops listening; dropping the event is correct.
        let _ = app.emit(GRAPH_BUILD_EVENT, progress);
    })
    .await;
    // Drop the flag before `?` would return: a finished id must not intercept
    // the next build of the same book.
    state.graph_runs.end(&book_id);
    match entities {
        Ok(report) => {
            // The last progress event used to report the *entity* count as
            // done/total, which made the bar jump to a number that had nothing
            // to do with chapters. Closing it with the report's own numbers
            // also makes 100% agree with the toast's fetched/reused/token line.
            let _ = app.emit(
                GRAPH_BUILD_EVENT,
                GraphProgress {
                    done: report.chapters,
                    total: report.chapters,
                    chapter_idx: None,
                    reused: report.reused,
                    usage: report.usage,
                },
            );
            Ok(report)
        }
        Err(err) => Err(err),
    }
}

/// `graph.cancel` — asks this book's build to stop.
///
/// Fire and forget, like `ai.cancel`: the flag is read by each chapter's stream
/// callback and by the build loop between chapters. A build that already
/// finished ignores it, so a late click is not an error.
#[tauri::command]
#[specta::specta]
pub fn graph_cancel(state: State<'_, AppState>, book_id: String) {
    state.graph_runs.cancel(&book_id);
}

/// `graph.query` — all entities when `entity` is `null`, otherwise the
/// neighborhood of that one entity.
///
/// `max_chapter` is the reader's position when 防剧透 is on; `None` keeps the
/// whole graph, which is what a reader who never turned the switch on expects.
#[tauri::command]
#[specta::specta]
pub fn graph_query(
    state: State<'_, AppState>,
    book_id: String,
    entity: Option<String>,
    max_chapter: Option<usize>,
) -> AppResult<GraphView> {
    state.library.with(|conn| graph::query(conn, &book_id, entity.as_deref(), max_chapter))
}

/// `graph.bioGet` — the bio already written for one entity at this position.
///
/// A query rather than part of `graph.query`: the answer lives in settings,
/// not in the graph tables, and a model change must hide the old text. Passing
/// `upto` here keeps the read subject to the same spoiler boundary as the
/// generation.
#[tauri::command]
#[specta::specta]
pub fn graph_bio_get(
    state: State<'_, AppState>,
    book_id: String,
    name: String,
    upto: Option<usize>,
) -> AppResult<Option<String>> {
    let model = ai::config(&state.library)?.model.trim().to_string();
    state.library.with(|conn| character_bio::cached(conn, &book_id, &name, &model, upto))
}

/// `graph.bio` — streams a one-paragraph bio from the entity's relations.
///
/// Only the relations visible at `upto` are assembled, and the answer is
/// cached only when the stream finished uncancelled. The write is logged as
/// `Source::Ai` with its own action: the model drafted it, the reader asked
/// for it, and it is deliberately not undoable through the graph's rebuild.
#[tauri::command]
#[specta::specta]
pub async fn graph_bio(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    book_id: String,
    name: String,
    upto: Option<usize>,
) -> AppResult<()> {
    let config = ai::config(&state.library)?;
    if !is_ready(&config) {
        return Err(AppError::InvalidArgument(NOT_CONFIGURED.into()));
    }
    let model = config.model.trim().to_string();
    if let Some(cached) =
        state.library.with(|conn| character_bio::cached(conn, &book_id, &name, &model, upto))?
    {
        replay(&app, &request_id, cached);
        return Ok(());
    }

    let material =
        state.library.with(|conn| character_bio::material(conn, &book_id, &name, upto))?;
    if material.trim().is_empty() {
        return Err(AppError::InvalidArgument("这个人物还没有可用的关系证据。".into()));
    }
    let messages = vec![
        ChatMessage::new(Role::System, character_bio::BIO_PROMPT.to_string()),
        ChatMessage::new(Role::User, format!("人物：{name}\n\n{material}")),
    ];

    let cancel = state.ai_runs.begin_or_get(&request_id);
    let result = run_stream(
        &app,
        &state,
        StreamArgs {
            request_id: &request_id,
            config: &config,
            messages,
            citations: Vec::new(),
            tools: None,
            book_id: Some(&book_id),
            max_chapter: upto,
            context: None,
        },
    )
    .await;

    match result {
        Ok(outcome) => {
            if cancel.load(Ordering::Relaxed) {
                let mut delta = blank(&request_id);
                delta.done = true;
                delta.error = Some("已停止生成".into());
                emit(&app, delta);
                return Err(AppError::Message("已停止生成".into()));
            }
            let written = outcome.text.trim();
            if written.is_empty() {
                return Err(AppError::Message("模型没有返回内容".into()));
            }
            state.library.with_tx(|tx| {
                character_bio::store(tx, &book_id, &name, &model, upto, written)?;
                ops::record(
                    tx,
                    ops::Source::Ai,
                    "character_bio_save",
                    std::slice::from_ref(&book_id),
                    "保存了 AI 生成的人物小传",
                )
            })
        }
        Err(err) => {
            let mut delta = blank(&request_id);
            delta.done = true;
            delta.error = Some(err.to_string());
            emit(&app, delta);
            Err(err)
        }
    }
}

/// One card on the character wall: the entity, plus where its portrait is.
#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CharacterCard {
    pub name: String,
    pub kind: String,
    pub mentions: usize,
    /// Served from the resource protocol; `None` until one is drawn or imported.
    pub portrait: Option<String>,
}

/// Where one book's portraits live on disk.
fn portrait_dir(state: &AppState, book_id: &str) -> PathBuf {
    crate::ai::image::portraits_dir(&state.layout.covers_dir).join(crate::ai::image::slug(book_id))
}

/// `graph.characters` — the card wall.
///
/// One command rather than a query plus N portrait lookups: whether a picture
/// exists is a `stat`, and a hundred round trips to answer it is how a wall of
/// cards ends up painting in order.
#[tauri::command]
#[specta::specta]
pub fn graph_characters(
    state: State<'_, AppState>,
    book_id: String,
) -> AppResult<Vec<CharacterCard>> {
    let entities = state.library.with(|conn| graph::characters(conn, &book_id))?;
    Ok(entities.into_iter().map(|entity| card(&state, &book_id, entity)).collect())
}

/// `graph.addCharacter` — a name the extractor never found.
#[tauri::command]
#[specta::specta]
pub fn graph_add_character(
    state: State<'_, AppState>,
    book_id: String,
    name: String,
) -> AppResult<CharacterCard> {
    let entity = state.library.with(|conn| graph::add_character(conn, &book_id, &name))?;
    Ok(card(&state, &book_id, entity))
}

/// `graph.clearCharacters` — empties the wall, portraits included.
#[tauri::command]
#[specta::specta]
pub fn graph_clear_characters(state: State<'_, AppState>, book_id: String) -> AppResult<usize> {
    let names = state.library.with(|conn| graph::clear_characters(conn, &book_id))?;
    for name in &names {
        let path = crate::ai::image::portrait_path(&state.layout.covers_dir, &book_id, name);
        // A portrait that is already gone is not a failure: the wall is being
        // emptied, and the file is the only thing left to remove.
        let _ = std::fs::remove_file(path);
    }
    Ok(names.len())
}

/// `graph.openPortraits` — reveals this book's portrait folder in the file
/// manager, so a reader can drop in their own pictures.
#[tauri::command]
#[specta::specta]
pub fn graph_open_portraits(
    app: AppHandle,
    state: State<'_, AppState>,
    book_id: String,
) -> AppResult<()> {
    let dir = portrait_dir(&state, &book_id);
    std::fs::create_dir_all(&dir)?;
    app.opener()
        .open_path(dir.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|err| AppError::Message(format!("打不开立绘目录：{err}")))
}

/// `graph.exportCharacters` — writes the wall to a pack and returns how many
/// cards went into it.
#[tauri::command]
#[specta::specta]
pub fn graph_export_characters(
    state: State<'_, AppState>,
    book_id: String,
    path: String,
) -> AppResult<usize> {
    let entities = state.library.with(|conn| graph::characters(conn, &book_id))?;
    let mut portraits = Vec::new();
    for entity in &entities {
        let file =
            crate::ai::image::portrait_path(&state.layout.covers_dir, &book_id, &entity.name);
        // A card without a picture is still a card; a pack with a hole in it
        // would be a file that cannot be re-imported.
        if let Ok(bytes) = std::fs::read(&file) {
            portraits.push((crate::ai::image::slug(&entity.name), bytes));
        }
    }
    let cards: Vec<PackedCharacter> = entities
        .into_iter()
        .map(|entity| PackedCharacter {
            name: entity.name,
            kind: entity.kind,
            mentions: entity.mentions,
        })
        .collect();
    characters::export(Path::new(&path), &cards, &portraits)?;
    Ok(cards.len())
}

/// `graph.importCharacters` — merges a pack into this book, returning how many
/// cards it added.
#[tauri::command]
#[specta::specta]
pub fn graph_import_characters(
    state: State<'_, AppState>,
    book_id: String,
    path: String,
) -> AppResult<usize> {
    let pack = characters::unpack(Path::new(&path))?;
    if pack.characters.is_empty() {
        return Err(AppError::InvalidArgument("这个角色卡包里没有角色".into()));
    }

    if !pack.portraits.is_empty() {
        let dir = portrait_dir(&state, &book_id);
        std::fs::create_dir_all(&dir)?;
        for (slug, bytes) in &pack.portraits {
            std::fs::write(dir.join(format!("{slug}.png")), bytes)?;
        }
    }

    // Names already on the wall are promoted rather than duplicated — a pack
    // exported from this book re-imports as a no-op.
    for packed in &pack.characters {
        state.library.with(|conn| graph::add_character(conn, &book_id, &packed.name))?;
    }
    Ok(pack.characters.len())
}

/// A row plus its picture, if one was ever drawn.
fn card(state: &AppState, book_id: &str, entity: GraphEntity) -> CharacterCard {
    let path = crate::ai::image::portrait_path(&state.layout.covers_dir, book_id, &entity.name);
    let portrait = path.is_file().then(|| crate::library::portrait_url(book_id, &entity.name));
    CharacterCard { name: entity.name, kind: entity.kind, mentions: entity.mentions, portrait }
}
