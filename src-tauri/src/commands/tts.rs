//! `tts.*` commands: the Edge read-aloud engine.
//!
//! The renderer never reaches this service directly. The handshake needs
//! headers its own webview refuses to let script set, and the signature is a
//! hash of the raw clock, so both live behind the IPC boundary.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;

use crate::ai::AiConfig;
use crate::error::{AppError, AppResult};
use crate::library::{chapters, repository};
use crate::state::AppState;
use crate::tts::{self, CUSTOM_VOICE_ID, EdgeClip, EdgeVoice};
use crate::tts_cache;
use crate::tts_export::{self, AudiobookExportSummary, EXPORT_EVENT};

/// `tts.edgeVoices` — every voice the service offers, plus the reader's own
/// service when one is configured. The custom voice is an `EdgeVoice` too: the
/// renderer's catalogue, picker and cache-invalidation rules then need no
/// third shape to know about.
#[tauri::command]
#[specta::specta]
pub async fn tts_edge_voices(state: State<'_, AppState>) -> AppResult<Vec<EdgeVoice>> {
    let config = crate::ai::config(&state.library)?;
    let custom = tts::custom_voice(&config);
    match tts::voices().await {
        Ok(mut voices) => {
            if let Some(custom) = custom {
                voices.push(custom);
            }
            Ok(voices)
        }
        // A reader who configured their own service can still read offline.
        // Failing the whole catalogue here would hand them no usable voice
        // precisely when a local endpoint is the one that works.
        Err(err) => custom.map(|voice| vec![voice]).ok_or(err),
    }
}

/// `tts.edgeSpeak` — one utterance, with its word timings.
///
/// No rate: the clip comes back at the service's own pace and the renderer
/// stretches it to the reader's speed, so one clip answers for every speed.
/// The fixed `custom` voice id switches to the reader's own endpoint; every
/// other id is Microsoft's.
///
/// The disk cache is wrapped here rather than in `tts.rs`: those synthesis
/// functions stay pure and hold no `AppHandle`, which keeps both their tests
/// and the future export path able to call them directly.
#[tauri::command]
#[specta::specta]
pub async fn tts_edge_speak(
    app: AppHandle,
    state: State<'_, AppState>,
    text: String,
    voice: String,
) -> AppResult<EdgeClip> {
    let cache = tts_cache::dir(&app);
    if voice == CUSTOM_VOICE_ID {
        let config: AiConfig = crate::ai::config(&state.library)?;
        let key = tts_cache::custom_key(&config, &text);
        return tts_cache::cached(cache.as_deref(), &key, || tts::speak_custom(&text, &config))
            .await;
    }
    let key = tts_cache::edge_key(&voice, &text);
    tts_cache::cached(cache.as_deref(), &key, || tts::speak(&text, &voice)).await
}

/// Rebuilds one export chunk from the per-sentence cache entries the reader
/// wrote while reading aloud. `None` when the cache is unavailable, the chunk
/// is a single sentence (its chunk key is the sentence key), or any sentence
/// is missing — the caller then synthesises the whole chunk in one request.
fn cached_chunk(cache: Option<&Path>, keys: &[String]) -> Option<EdgeClip> {
    let dir = cache?;
    if keys.len() < 2 {
        return None;
    }
    let clips: Vec<EdgeClip> =
        keys.iter().map(|key| tts_cache::read(dir, key)).collect::<Option<_>>()?;
    tts_export::concat_clips(&clips).ok()
}

/// `tts.exportBook` — synthesise every chapter into one MP3 each, plus a
/// `manifest.json` that lets a later run skip chapters already on disk.
///
/// Chapter text comes from the library's own table rather than from the
/// renderer: the renderer only has the section currently mounted, and asking
/// it to walk a whole EPUB would open a second copy of the book in the webview.
/// The lock is released before any network call — reading all chapters is one
/// short blocking job, synthesis is many slow async ones.
#[tauri::command]
#[specta::specta]
pub async fn tts_export_book(
    app: AppHandle,
    state: State<'_, AppState>,
    book_id: String,
    voice: String,
    path: String,
    request_id: String,
) -> AppResult<AudiobookExportSummary> {
    if voice.trim().is_empty() {
        return Err(AppError::InvalidArgument("请先选择朗读音色".into()));
    }
    if path.trim().is_empty() {
        return Err(AppError::InvalidArgument("请选择保存位置".into()));
    }

    // Held to the end of this command by the guard's `Drop`: every early
    // `?` releases the slot, so a failed or cancelled book does not block the
    // next one. The renderer's queue is convenience; this is the real gate.
    let _export = state
        .export_slot
        .try_begin_arc()
        .ok_or_else(|| AppError::Message("已有有声书导出正在进行，等它结束再开始".into()))?;

    let library = state.library.clone();
    let id = book_id.clone();
    // Remember the voice the reader actually submitted, even if synthesis
    // later fails: a retry should sound like the attempt it is retrying.
    let voice_for_db = voice.clone();
    let (title, contents) = tauri::async_runtime::spawn_blocking(move || -> AppResult<_> {
        let metas = chapters::ensure_text(&library, &id)?;
        library.with(|conn| {
            let book =
                repository::get(conn, &id)?.ok_or_else(|| AppError::NotFound("这本书".into()))?;
            repository::set_export_voice(conn, &id, &voice_for_db)?;
            // The extracted chapters already follow the EPUB outline (see
            // `document::read_chapters`), so export shares one numbering with
            // the reader instead of re-reading the source file its own way.
            let mut contents = Vec::new();
            for meta in metas {
                if let Some(chapter) = chapters::content(conn, &id, meta.idx)? {
                    contents.push(chapter);
                }
            }
            Ok((book.title, contents))
        })
    })
    .await
    .map_err(|err| AppError::Message(format!("章节读取被中断：{err}")))??;

    let config = crate::ai::config(&state.library)?;
    // The custom voice's id is the literal "custom"; the endpoint, model and
    // voice name are what actually change the sound. No API key goes into the
    // manifest — it is a secret, not part of an audio fingerprint.
    let voice_token = if voice == CUSTOM_VOICE_ID {
        format!(
            "custom|{}|{}|{}",
            config.tts_base_url.trim(),
            config.tts_model.trim(),
            config.tts_voice.trim()
        )
    } else {
        voice.clone()
    };

    let dir = PathBuf::from(&path).join(tts_export::safe_dir_name(&title));
    let cache = tts_cache::dir(&app);
    let flag = state.tts_runs.begin(&request_id);

    let app_for_events = app.clone();
    let progress = move |event: tts_export::AudiobookExportProgress| {
        let _ = app_for_events.emit(EXPORT_EVENT, event);
    };
    let cancelled = move || flag.load(Ordering::Relaxed);

    let synthesize_config = config.clone();
    let synthesize_cache = cache.clone();
    let synthesize = move |sentences: &[String], voice: &str| {
        let sentences = sentences.to_vec();
        let voice = voice.to_string();
        let config = synthesize_config.clone();
        let cache = synthesize_cache.clone();
        async move {
            // One chunk is one request: sentences share a single round trip
            // and a single cache entry, joined by a space as they would be read.
            let text = sentences.join(" ");
            if voice == CUSTOM_VOICE_ID {
                let key = tts_cache::custom_key(&config, &text);
                let keys: Vec<String> = sentences
                    .iter()
                    .map(|sentence| tts_cache::custom_key(&config, sentence))
                    .collect();
                tts_cache::cached(cache.as_deref(), &key, || async {
                    if let Some(clip) = cached_chunk(cache.as_deref(), &keys) {
                        return Ok(clip);
                    }
                    tts::speak_custom(&text, &config).await
                })
                .await
            } else {
                let key = tts_cache::edge_key(&voice, &text);
                let keys: Vec<String> = sentences
                    .iter()
                    .map(|sentence| tts_cache::edge_key(&voice, sentence))
                    .collect();
                tts_cache::cached(cache.as_deref(), &key, || async {
                    if let Some(clip) = cached_chunk(cache.as_deref(), &keys) {
                        return Ok(clip);
                    }
                    // Export owns its 3-attempt backoff; `speak` retries for the
                    // reader and would multiply the sockets per sentence here.
                    tts::speak_once(&text, &voice).await
                })
                .await
            }
        }
    };

    let job = tts_export::ExportJob {
        book_id: book_id.clone(),
        request_id: request_id.clone(),
        title,
        voice: voice.clone(),
        voice_token,
        chapters: contents,
    };
    let result = tts_export::export_book(&dir, job, synthesize, progress, cancelled).await;
    state.tts_runs.end(&request_id);
    // Keep the book id on an error too: the caller's book id is the one that
    // failed, not a leftover from a previous export.
    result.map(|summary| AudiobookExportSummary { book_id, ..summary })
}

/// `tts.exportReveal` — opens the folder an export wrote into.
///
/// The reader picked the parent directory and Rust appended the book's safe
/// title, so recomputing here keeps the front end out of the file-name rules.
/// There is nothing to reveal before the first successful run; a missing
/// folder is reported rather than silently opening the parent.
#[tauri::command]
#[specta::specta]
pub fn tts_export_reveal(app: AppHandle, path: String, title: String) -> AppResult<()> {
    let dir = PathBuf::from(&path).join(tts_export::safe_dir_name(&title));
    if !dir.is_dir() {
        return Err(AppError::NotFound("导出目录".into()));
    }
    app.opener()
        .open_path(dir.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|err| AppError::Message(format!("打不开导出目录：{err}")))
}

/// `tts.exportVoice` — the voice this book was last exported with.
///
/// A soft default for the export dialog, not a setting page: `null` means the
/// book has never been exported and the reader's own voice wins. The folder is
/// deliberately not remembered here — that is a batch-level choice.
#[tauri::command]
#[specta::specta]
pub fn tts_export_voice(state: State<'_, AppState>, book_id: String) -> AppResult<Option<String>> {
    state.library.with(|conn| repository::export_voice(conn, &book_id))
}

/// `tts.exportCancel` — asks an export to stop before its next utterance.
///
/// An in-flight HTTP request cannot be aborted without changing the shared
/// synthesis functions, so this is a sentence-boundary stop, not a hard kill.
#[tauri::command]
#[specta::specta]
pub fn tts_export_cancel(state: State<'_, AppState>, request_id: String) {
    state.tts_runs.cancel(&request_id);
}
