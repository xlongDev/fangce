//! 方册 application entry point.

mod ai;
mod commands;
mod db;
mod dictionary;
mod document;
mod error;
mod library;
mod mcp;
mod net;
mod resource;
mod secrets;
mod state;
mod tts;
mod tts_cache;
mod tts_export;

use std::fs;
use std::time::Instant;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};

use crate::error::AppError;
use crate::state::AppState;

/// Run as an MCP tool server instead of a window (`fangce --mcp`).
///
/// Deliberately not a Tauri app: no window, no webview, no event loop. An agent
/// that spawns this wants a pipe and an exit code, and anything else in the
/// process is something that can print to stdout and corrupt the JSON-RPC
/// stream. Logging still goes to stderr through `tracing`.
pub fn run_mcp() -> i32 {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("fangce=info")),
        )
        // stdout is the protocol. A stray log line there is a parse error the
        // client sees and the reader never does.
        .with_writer(std::io::stderr)
        .init();

    let outcome = db::data_dir().and_then(|dir| {
        // The grant is read once, at connect: an agent cannot widen its own
        // permissions mid-session, and the reader changes them by editing the
        // client's config — the only place the answer is visible.
        let grants = mcp::Grants::from_env();
        // And it decides what the connection itself is allowed to do, so a
        // read-only grant is a read-only *database handle*, not a promise the
        // tool layer makes to itself.
        let library = db::Library::open_existing(&dir, grants.may_write())?;
        let server = mcp::Server::new(&library, grants);
        let stdin = std::io::stdin().lock();
        let stdout = std::io::stdout().lock();
        server.serve(stdin, stdout)
    });

    match outcome {
        Ok(()) => 0,
        Err(err) => {
            tracing::error!(error = %err, "工具服务退出");
            eprintln!("方册工具服务：{err}");
            1
        }
    }
}

/// Bounded storage-maintenance passes, shared by startup and the CLI.
///
/// Never fatal: a library with an unfinished pass is still fully readable, and
/// the next launch picks up where this one stopped.
pub fn compact_storage(library: &db::Library, covers_dir: &std::path::Path) {
    match library.with(|conn| library::covers::prune_stale_previous(conn, covers_dir)) {
        Ok(0) | Err(_) => {}
        Ok(count) => tracing::info!(count, "已清理无撤销引用的旧封面备份"),
    }
    match library.with(db::text::compact_chapters) {
        Ok(0) => {}
        Ok(count) => tracing::info!(count, "已压缩存量章节正文"),
        Err(err) => tracing::warn!(%err, "压缩存量章节失败，正文仍可正常读取"),
    }
    match library.with(library::retrieval::ngram::compact_ngrams) {
        Ok(0) => {}
        Ok(count) => tracing::info!(count, "已建立章节 n-gram 搜索预筛"),
        Err(err) => tracing::warn!(%err, "建立 n-gram 预筛失败，搜索仍可正常进行"),
    }
    if let Err(err) = library.with(db::compact_if_fragmented) {
        tracing::warn!(%err, "回收空闲页失败");
    }
}

/// `fangce --compact-storage`: run the same maintenance without opening a window.
pub fn compact_storage_cli() -> crate::error::AppResult<()> {
    let dir = db::data_dir()?;
    let library = db::Library::open(&dir)?;
    compact_storage(&library, &dir.join("covers"));
    Ok(())
}

/// `fangce --migrate-covers`: re-encode stored covers through [`covers::normalize`].
pub fn migrate_covers_cli() -> crate::error::AppResult<()> {
    let dir = db::data_dir()?;
    let library = db::Library::open(&dir)?;
    let force = std::env::args().any(|arg| arg == "--force");
    let result =
        library.with(|conn| library::covers::migrate_to_webp(conn, &dir.join("covers"), force))?;
    println!(
        "封面迁移完成：转换 {} 张，保留 {} 张，省 {:.1} MB",
        result.converted,
        result.kept,
        result.bytes_saved as f64 / 1048576.0
    );
    Ok(())
}

/// Boot the desktop shell.
///
/// Logging goes through `tracing`; set `RUST_LOG=fangce=debug` to raise the level.
/// Production builds default to `info`.
pub fn run() -> tauri::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("fangce=info")),
        )
        .init();

    // The cover protocol is captured by the builder, but the library only opens
    // once setup has resolved the data directory; the registry bridges the two.
    let registry = resource::Registry::default();
    let builder = tauri::Builder::default();
    // Registered first, and that is not decoration: this plugin decides inside
    // its own setup whether this process is the one that lives. Windows and
    // Linux deliver a `fangce://` link by starting the app *again* with
    // the URL as its only argument, so the second launch must hand its argv to
    // the instance already running and quit. The `deep-link` feature is what
    // makes that handoff speak the plugin's own event, so `AppShell` follows a
    // forwarded link and a native one through the same path. macOS never gets
    // here on a link — it delivers the URL to the running app as an event
    // instead of forking a process.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        // Worth a line at debug level: on the platforms this runs on, "the
        // link did nothing" is otherwise indistinguishable from "the second
        // launch never reached us", and `RUST_LOG=fangce=debug` is how
        // that gets separated on a real machine.
        tracing::debug!(?argv, "another launch handed its arguments over");
        // The link itself was dealt with above us. What is left is surfacing
        // the window: the reader clicked the link in a browser that is now in
        // front of us, and a reader that has to hunt for the window will not
        // believe the link worked. That means *showing* it, not just focusing
        // it — a window closed with the red button is hidden, not minimized,
        // and focusing a hidden window shows nobody anything.
        reveal_window(app);
    }));
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // Answers `fangce://book/<id>?annotation=<id>` — the links the
        // notes export writes. macOS delivers them through `RunEvent::Opened`,
        // which the plugin turns into a `deep-link://new-url` event; the shell
        // is already running by then (or was launched for it) and follows it
        // from `AppShell`. On Windows and Linux the plugin reads them off its
        // own argv at startup, and the single-instance plugin above feeds it
        // the argv of every later launch.
        //
        // The scheme the plugin answers is the one string in `tauri.conf.json`'s
        // `deep-link.desktop.schemes`; the front end parses the same one
        // (`src/lib/deeplink.ts`).
        .plugin(tauri_plugin_deep_link::init())
        // Auto-update. The manifest comes from GitHub Releases (`latest.json`),
        // and the artifact is verified against the minisign public key pinned in
        // `tauri.conf.json` before anything is installed. That keypair is the
        // whole trust anchor — it is generated by us and has nothing to do with
        // Apple or Microsoft platform certificates.
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Installing replaces the running bundle, so the app must be able to
        // restart itself; `relaunch()` is this plugin's command, not core's.
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            commands::system::system_info,
            commands::system::system_open_data_dir,
            commands::system::system_strip_chapters,
            commands::system::system_stripped_books,
            commands::system::system_rebuild_chapter,
            commands::system::secrets_status,
            commands::webview::webview_capture_region,
            commands::book::book_list,
            commands::book::book_get,
            commands::book::book_asset,
            commands::book::book_markdown_image,
            commands::book::book_source_file,
            commands::book::book_source_status,
            commands::book::book_relink,
            commands::book::book_copy_into_library,
            commands::book::book_copy_out_of_library,
            commands::book::book_cleanup_copies_preview,
            commands::book::book_cleanup_copies,
            commands::book::book_export,
            commands::book::book_export_with_metadata,
            commands::book::book_source_url,
            commands::book::book_cover_save,
            commands::book::book_images,
            commands::book::book_stats,
            commands::book::book_info,
            commands::book::book_storage,
            commands::covers::cover_list,
            commands::covers::cover_preview_file,
            commands::covers::cover_retire,
            commands::covers::cover_restore,
            commands::covers::cover_purge,
            commands::covers::cover_cleanup_orphans,
            commands::covers::cover_dedupe,
            commands::covers::cover_export,
            commands::covers::cover_export_originals,
            commands::book::book_facets,
            commands::book::book_import,
            commands::book::book_scan_paths,
            commands::book::book_delete,
            commands::book::book_delete_many,
            commands::ops::ops_list,
            commands::metadata::metadata_search,
            commands::metadata::metadata_propose,
            commands::metadata::metadata_apply,
            commands::metadata::metadata_propose_titles,
            commands::metadata::metadata_apply_titles,
            commands::metadata::metadata_cover_preview,
            commands::metadata::metadata_source_list,
            commands::metadata::metadata_source_save,
            commands::metadata::metadata_source_delete,
            commands::ops::ops_undo,
            commands::book::book_restore,
            commands::book::book_purge,
            commands::book::book_purge_many,
            commands::book::book_empty_trash,
            commands::book::book_migrate,
            commands::book::library_duplicates,
            commands::calibre::calibre_scan,
            commands::calibre::calibre_apply_metadata,
            commands::book::book_set_favorite,
            commands::book::book_set_favorite_many,
            commands::book::book_update,
            commands::book::book_placeholder_authors,
            commands::book::book_clean_placeholder_authors,
            commands::cleanup::ai_clean_suggest,
            commands::cleanup::ai_clean_book,
            commands::cleanup::ai_imprint_book,
            commands::cleanup::ai_clean_apply,
            commands::book::pack_export,
            commands::reader::reader_toc,
            commands::reader::reader_reindex,
            commands::reader::reader_chapter,
            commands::reader::reader_set_progress,
            commands::annotation::annotation_create,
            commands::annotation::annotation_update,
            commands::annotation::annotation_anchor,
            commands::annotation::annotation_note,
            commands::annotation::annotation_list,
            commands::annotation::annotation_list_all,
            commands::annotation::annotation_delete,
            commands::annotation::annotation_delete_many,
            commands::backup::backup_export,
            commands::backup::backup_export_database,
            commands::backup::backup_snapshot_limit,
            commands::backup::backup_set_snapshot_limit,
            commands::backup::backup_latest_snapshot,
            commands::backup::backup_stage,
            commands::clippings::clippings_import,
            commands::export::notes_export,
            commands::export::notes_export_selection,
            commands::export::library_export_catalog,
            commands::export::library_export_book_catalog,
            commands::export::library_export_batch,
            commands::export::library_import_catalog,
            commands::export::card_save,
            commands::bookmark::bookmark_create,
            commands::bookmark::bookmark_list,
            commands::bookmark::bookmark_delete,
            commands::search::search_query,
            commands::ai::ai_get_config,
            commands::ai::ai_set_config,
            commands::ai::ai_test,
            commands::ai::ai_chat,
            commands::ai::ai_agent_chat,
            commands::ai::ai_cancel,
            commands::ai::ai_character_portrait,
            commands::ai::ai_character_portrait_url,
            commands::ai::ai_digest,
            commands::ai::ai_guide_status,
            commands::ai::ai_guide_get,
            commands::ai::ai_timeline,
            commands::ai::ai_timeline_get,
            commands::ai::ai_detect_oc_ferry,
            commands::ai::ai_default_system_prompt,
            commands::ai::ai_defaults,
            commands::ai::ai_list_models,
            commands::ai::ai_probe_local_embeddings,
            commands::conversation::ai_conversation_list,
            commands::conversation::ai_conversation_get,
            commands::conversation::ai_conversation_create,
            commands::conversation::ai_conversation_rename,
            commands::conversation::ai_conversation_delete,
            commands::conversation::ai_conversation_append,
            commands::conversation::ai_conversation_export,
            commands::conversation::ai_conversation_clear,
            commands::lookup::lookup_translate,
            commands::lookup::lookup_wikipedia,
            commands::lookup::lookup_wiktionary,
            commands::lookup::lookup_urban,
            commands::ocr::ocr_page,
            commands::ocr::ocr_scanned_pages,
            commands::dictionary::lookup_dictionary,
            commands::dictionary::dictionary_list,
            commands::dictionary::dictionary_import,
            commands::dictionary::dictionary_delete,
            commands::font::font_list,
            commands::font::font_import,
            commands::font::font_delete,
            commands::rag::rag_status,
            commands::rag::rag_search,
            commands::rag::rag_index_book,
            commands::rag::rag_index_library,
            commands::rag::rag_clear_library,
            commands::rag::rag_clear_book,
            commands::graph::graph_status,
            commands::graph::graph_build,
            commands::graph::graph_cancel,
            commands::summary::chapter_summaries,
            commands::summary::chapter_summary_build,
            commands::summary::chapter_brief,
            commands::summary::chapter_recap,
            commands::notes_recap::notes_recap,
            commands::notes_recap::notes_recap_get,
            commands::notes_recap::notes_recap_save,
            commands::notes_recap::notes_structured,
            commands::notes_recap::notes_structured_get,
            commands::glossary::glossary_list,
            commands::glossary::glossary_suggest,
            commands::glossary::glossary_apply,
            commands::glossary::glossary_set,
            commands::glossary::glossary_delete,
            commands::graph::graph_query,
            commands::graph::graph_bio_get,
            commands::graph::graph_bio,
            commands::graph::graph_characters,
            commands::graph::graph_add_character,
            commands::graph::graph_clear_characters,
            commands::graph::graph_open_portraits,
            commands::graph::graph_export_characters,
            commands::graph::graph_import_characters,
            commands::source::source_list,
            commands::source::source_save,
            commands::source::source_delete,
            commands::source::source_search,
            commands::source::source_download,
            commands::stats::stats_record_session,
            commands::stats::stats_reading,
            commands::stats::stats_clear,
            commands::sync::sync_get_config,
            commands::sync::sync_set_config,
            commands::sync::sync_test,
            commands::sync::sync_now,
            commands::kindle::kindle_get_config,
            commands::kindle::kindle_set_config,
            commands::kindle::book_send_to_kindle,
            commands::kindle::book_send_to_kindle_batch,
            commands::tag::tag_list,
            commands::tag::tag_delete,
            commands::tag::tag_delete_many,
            commands::tag::tag_rename,
            commands::tag::book_set_tags,
            commands::tag::tag_suggest,
            commands::tag::tag_suggest_apply,
            commands::notes_draft::notes_draft_suggest,
            commands::notes_draft::notes_draft_apply,
            commands::notes_draft::notes_draft_one,
            commands::tts::tts_edge_voices,
            commands::tts::tts_edge_speak,
            commands::tts::tts_export_book,
            commands::tts::tts_export_voice,
            commands::tts::tts_export_cancel,
            commands::tts::tts_export_reveal,
            commands::mini_bar::mini_bar_watch,
            commands::mini_bar::mini_bar_dismiss,
            commands::mini_bar::mini_bar_reveal,
            commands::mini_bar::mini_bar_expand,
        ])
        .setup({
            let registry = registry.clone();
            move |app| {
                // Where the bundled PDFium library lives once packaged. The
                // extractor falls back to the vendored copy during dev/tests.
                if let Ok(dir) = app.path().resource_dir() {
                    document::pdf::set_resource_dir(dir);
                }
                let data_dir = app
                    .path()
                    .app_data_dir()
                    .map_err(|err| AppError::Message(format!("resolve app data dir: {err}")))?;
                fs::create_dir_all(&data_dir)?;

                // A restore can only be swapped in here: from this point on the
                // process holds the database open, and a running process cannot
                // replace the file it already has.
                library::backup::apply_pending(&data_dir)?;

                let layout = db::Layout::create(data_dir)?;
                let library = db::Library::open(&layout.data_dir)?;
                // Keep the operation log from growing without bound: prune only
                // rows older than a year, and always retain the newest few
                // thousand so the timeline (and its undo anchors) survive.
                // Best-effort — a prune failure must never stop the app.
                match library.with(|conn| library::ops::archive(conn, 365, 5000)) {
                    Ok(0) | Err(_) => {}
                    Ok(count) => tracing::info!(count, "已归档旧操作记录"),
                }
                // The fonts directory goes with it: it is the one resource the
                // protocol has to resolve itself (see `resource::Registry`).
                registry.set(
                    library.clone(),
                    layout.covers_dir.clone(),
                    layout.fonts_dir.clone(),
                    crate::ai::image::portraits_dir(&layout.covers_dir),
                );

                // Credentials written before they were sealed are still in the
                // clear in this database file. Best-effort: a machine with no
                // usable credential store must still start, and the settings
                // page is where that gets said out loud (`secrets::check`).
                match secrets::seal_existing(&library) {
                    Ok(0) => {}
                    Ok(count) => tracing::info!(count, "已有凭据完成加密"),
                    Err(err) => tracing::warn!(%err, "已有凭据未能加密，仍以明文保存在本机"),
                }

                tracing::info!(path = %layout.data_dir.display(), "application data directory ready");
                app.manage(AppState {
                    started_at: Instant::now(),
                    layout,
                    library,
                    ai_runs: Default::default(),
                    tts_runs: Default::default(),
                    export_slot: Default::default(),
                    graph_runs: Default::default(),
                });

                // Backfill compressed text and n-gram search filters on a
                // background thread: a 5 GB library takes tens of seconds and
                // must not delay the window. VACUUM afterwards returns the
                // freed pages to the filesystem.
                let compact_lib = app.state::<AppState>().library.clone();
                let compact_covers = app.state::<AppState>().layout.covers_dir.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    compact_storage(&compact_lib, &compact_covers);
                });

                // The floating bar's state, and nothing else: its window is
                // built on demand, the first time a read-aloud session goes
                // looking for it (see `commands::mini_bar`).
                commands::mini_bar::install(app);

                // Last, because it is the one piece of the shell that can be
                // built without the library: a tray that fails to appear should
                // not take the data directory down with it.
                let tray = install_tray(app)?;
                commands::mini_bar::attach_tray(app.handle(), tray);
                Ok(())
            }
        });

    let app = resource::install(builder, registry).build(tauri::generate_context!())?;

    // The window's close button hides the app rather than quitting it.
    // Read-aloud is a session, not a page: a reader who closes the window to
    // get it out of the way has not asked for the voice to stop, and on every
    // platform this ships on, the app going away is what silences it. ⌘Q, the
    // tray's 退出 and the Dock's own quit are the ways out that do quit.
    //
    // `App::run` consumes `self` and blocks until the last window closes; it
    // does not return a `Result` in Tauri 2.x, so the only failure path is
    // during build.
    app.run(|handle, event| match event {
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } if label == "main" => {
            api.prevent_close();
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.hide();
            }
        }
        // macOS: the Dock icon of an app with no visible window. Hiding a
        // window is not closing it, so nothing else brings it back and without
        // this arm the app is open but unreachable.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => reveal_window(handle),
        _ => {}
    });
    Ok(())
}

/// The tray menu's own event: the controls that belong to the *session* rather
/// than to the window.
const TRAY_CONTROL_EVENT: &str = "tts://control";

/// Shows and focuses the main window, from wherever it is: hidden behind a
/// close, minimized, or buried under another app.
///
/// `pub(crate)` because the floating bar's own window is one of the ways back —
/// see `commands::mini_bar::mini_bar_reveal`.
pub(crate) fn reveal_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Builds the menu-bar icon.
///
/// On macOS it is a read-aloud status item, not a second app switch: Dock click
/// (`RunEvent::Reopen`) brings the main window back and ⌘Q quits, so the menu
/// carries the transport, a way back to the sentence being spoken, and a
/// separated 退出 for quitting without first raising the window. `MiniBar`
/// shows the icon only while a session is on and the main window is out of the
/// way. Windows and Linux have no Dock, so they keep the icon permanent with
/// their window/quit entries.
///
/// The session controls cannot run in Rust — the queue, position and voice are
/// frontend state — so they are forwarded over `TRAY_CONTROL_EVENT` to the
/// `TtsPlayer` that owns the transport. The menu opens on left click as well as
/// right: on a menu-bar icon the left click is the one people reach for.
fn install_tray(app: &tauri::App) -> tauri::Result<tauri::tray::TrayIcon> {
    // Shape and alpha only: macOS paints a template image in its own menu-bar
    // colour, so the glyph carries no colour of its own — it is the app icon's
    // five reading lines as a mask (`pnpm icons`).
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/trayTemplate.png"))?;
    let mut builder = TrayIconBuilder::with_id("fangce")
        .icon_templated(icon)
        .tooltip("方册")
        .show_menu_on_left_click(true);

    #[cfg(target_os = "macos")]
    {
        let toggle = MenuItem::with_id(app, "toggle", "播放 / 暂停", true, None::<&str>)?;
        let stop = MenuItem::with_id(app, "stop", "停止朗读", true, None::<&str>)?;
        let focus = MenuItem::with_id(app, "focus", "回到阅读", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "quit", "退出 方册", true, None::<&str>)?;
        let menu = Menu::with_items(
            app,
            &[&toggle, &stop, &focus, &PredefinedMenuItem::separator(app)?, &quit],
        )?;
        builder = builder.menu(&menu);
    }

    #[cfg(not(target_os = "macos"))]
    {
        let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
        let toggle = MenuItem::with_id(app, "toggle", "播放 / 暂停", true, None::<&str>)?;
        let prev = MenuItem::with_id(app, "prev", "上一句", true, None::<&str>)?;
        let next = MenuItem::with_id(app, "next", "下一句", true, None::<&str>)?;
        let stop = MenuItem::with_id(app, "stop", "停止朗读", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "quit", "退出 方册", true, None::<&str>)?;
        let menu = Menu::with_items(
            app,
            &[&show, &toggle, &prev, &next, &stop, &PredefinedMenuItem::separator(app)?, &quit],
        )?;
        builder = builder.menu(&menu);
    }

    builder
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => reveal_window(app),
            "quit" => app.exit(0),
            // Everything else is a transport name the frontend switches on.
            action => {
                let _ = app.emit(TRAY_CONTROL_EVENT, action.to_string());
            }
        })
        .build(app)
}

/// Generates `src/lib/bindings.ts` from the command signatures.
///
/// Run with `cargo test export_bindings`; the file is committed like any other
/// generated artefact.
///
/// Dispatch deliberately stays on `tauri::generate_handler!` (see `run`):
/// `book_asset`, `book_source_file` and `webview_capture_region` return
/// `tauri::ipc::Response` — raw bytes over the binary channel — which Specta
/// cannot describe, so they are excluded here and hand-written in
/// `src/lib/ipc.ts`.
///
/// ponytail: the command list is therefore spelled out twice. That duplication
/// cannot drift silently: a command missing from `collect_commands!` stops
/// existing in the generated `commands` object, which fails `tsc`.
#[cfg(test)]
mod specta_bindings {
    use super::commands;
    use super::library::backup::BackupProgress;
    use super::tts_export;

    #[test]
    fn export_bindings() {
        let builder = tauri_specta::Builder::<tauri::Wry>::new()
            .commands(tauri_specta::collect_commands![
                commands::ai::ai_get_config,
                commands::ai::ai_set_config,
                commands::ai::ai_test,
                commands::ai::ai_chat,
                commands::ai::ai_agent_chat,
                commands::ai::ai_cancel,
                commands::ai::ai_character_portrait,
                commands::ai::ai_character_portrait_url,
                commands::ai::ai_digest,
                commands::ai::ai_guide_status,
                commands::ai::ai_guide_get,
                commands::ai::ai_timeline,
                commands::ai::ai_timeline_get,
                commands::ai::ai_detect_oc_ferry,
                commands::ai::ai_default_system_prompt,
                commands::ai::ai_defaults,
                commands::ai::ai_list_models,
                commands::ai::ai_probe_local_embeddings,
                commands::conversation::ai_conversation_list,
                commands::conversation::ai_conversation_get,
                commands::conversation::ai_conversation_create,
                commands::conversation::ai_conversation_rename,
                commands::conversation::ai_conversation_delete,
                commands::conversation::ai_conversation_append,
                commands::conversation::ai_conversation_export,
                commands::conversation::ai_conversation_clear,
                commands::annotation::annotation_create,
                commands::annotation::annotation_update,
                commands::annotation::annotation_anchor,
                commands::annotation::annotation_note,
                commands::annotation::annotation_list,
                commands::annotation::annotation_list_all,
                commands::annotation::annotation_delete,
                commands::annotation::annotation_delete_many,
                commands::backup::backup_export,
                commands::backup::backup_export_database,
                commands::backup::backup_snapshot_limit,
                commands::backup::backup_set_snapshot_limit,
                commands::backup::backup_latest_snapshot,
                commands::backup::backup_stage,
                commands::book::book_list,
                commands::book::book_get,
                commands::book::book_stats,
                commands::book::book_info,
                commands::book::book_storage,
                commands::covers::cover_list,
                commands::covers::cover_preview_file,
                commands::covers::cover_retire,
                commands::covers::cover_restore,
                commands::covers::cover_purge,
                commands::covers::cover_cleanup_orphans,
                commands::covers::cover_dedupe,
                commands::covers::cover_export,
                commands::covers::cover_export_originals,
                commands::book::book_facets,
                commands::book::book_images,
                commands::book::book_source_url,
                commands::book::book_source_status,
                commands::book::book_relink,
                commands::book::book_copy_into_library,
                commands::book::book_copy_out_of_library,
                commands::book::book_cleanup_copies_preview,
                commands::book::book_cleanup_copies,
                commands::book::book_cover_save,
                commands::book::book_import,
                commands::book::book_scan_paths,
                commands::book::book_export,
                commands::book::book_export_with_metadata,
                commands::book::pack_export,
                commands::book::book_delete,
                commands::book::book_migrate,
                commands::book::book_delete_many,
                commands::ops::ops_list,
                commands::metadata::metadata_search,
                commands::metadata::metadata_propose,
                commands::metadata::metadata_apply,
                commands::metadata::metadata_propose_titles,
                commands::metadata::metadata_apply_titles,
                commands::metadata::metadata_cover_preview,
                commands::metadata::metadata_source_list,
                commands::metadata::metadata_source_save,
                commands::metadata::metadata_source_delete,
                commands::ops::ops_undo,
                commands::book::book_restore,
                commands::book::book_purge,
                commands::book::book_purge_many,
                commands::book::book_empty_trash,
                commands::book::library_duplicates,
                commands::calibre::calibre_scan,
                commands::calibre::calibre_apply_metadata,
                commands::book::book_set_favorite,
                commands::book::book_set_favorite_many,
                commands::book::book_update,
                commands::book::book_placeholder_authors,
                commands::book::book_clean_placeholder_authors,
                commands::cleanup::ai_clean_suggest,
                commands::cleanup::ai_clean_book,
                commands::cleanup::ai_imprint_book,
                commands::cleanup::ai_clean_apply,
                commands::bookmark::bookmark_create,
                commands::bookmark::bookmark_list,
                commands::bookmark::bookmark_delete,
                commands::clippings::clippings_import,
                commands::dictionary::lookup_dictionary,
                commands::dictionary::dictionary_list,
                commands::dictionary::dictionary_import,
                commands::dictionary::dictionary_delete,
                commands::export::notes_export,
                commands::export::notes_export_selection,
                commands::export::library_export_catalog,
                commands::export::library_export_book_catalog,
                commands::export::library_export_batch,
                commands::export::library_import_catalog,
                commands::export::card_save,
                commands::font::font_list,
                commands::font::font_import,
                commands::font::font_delete,
                commands::graph::graph_status,
                commands::graph::graph_build,
                commands::graph::graph_cancel,
                commands::summary::chapter_summaries,
                commands::summary::chapter_summary_build,
                commands::summary::chapter_brief,
                commands::summary::chapter_recap,
                commands::notes_recap::notes_recap,
                commands::notes_recap::notes_recap_get,
                commands::notes_recap::notes_recap_save,
                commands::notes_recap::notes_structured,
                commands::notes_recap::notes_structured_get,
                commands::glossary::glossary_list,
                commands::glossary::glossary_suggest,
                commands::glossary::glossary_apply,
                commands::glossary::glossary_set,
                commands::glossary::glossary_delete,
                commands::graph::graph_query,
                commands::graph::graph_bio_get,
                commands::graph::graph_bio,
                commands::graph::graph_characters,
                commands::graph::graph_add_character,
                commands::graph::graph_clear_characters,
                commands::graph::graph_open_portraits,
                commands::graph::graph_export_characters,
                commands::graph::graph_import_characters,
                commands::lookup::lookup_translate,
                commands::lookup::lookup_wikipedia,
                commands::lookup::lookup_wiktionary,
                commands::lookup::lookup_urban,
                commands::ocr::ocr_page,
                commands::ocr::ocr_scanned_pages,
                commands::rag::rag_status,
                commands::rag::rag_search,
                commands::rag::rag_index_book,
                commands::rag::rag_index_library,
                commands::rag::rag_clear_library,
                commands::rag::rag_clear_book,
                commands::reader::reader_toc,
                commands::reader::reader_reindex,
                commands::reader::reader_chapter,
                commands::reader::reader_set_progress,
                commands::search::search_query,
                commands::source::source_list,
                commands::source::source_save,
                commands::source::source_delete,
                commands::source::source_search,
                commands::source::source_download,
                commands::stats::stats_record_session,
                commands::stats::stats_reading,
                commands::stats::stats_clear,
                commands::sync::sync_get_config,
                commands::sync::sync_set_config,
                commands::sync::sync_test,
                commands::sync::sync_now,
                commands::kindle::kindle_get_config,
                commands::kindle::kindle_set_config,
                commands::kindle::book_send_to_kindle,
                commands::kindle::book_send_to_kindle_batch,
                commands::system::system_info,
                commands::system::system_open_data_dir,
                commands::system::system_strip_chapters,
                commands::system::system_stripped_books,
                commands::system::system_rebuild_chapter,
                commands::system::secrets_status,
                commands::tag::tag_list,
                commands::tag::tag_delete,
                commands::tag::tag_delete_many,
                commands::tag::tag_rename,
                commands::tag::book_set_tags,
                commands::tag::tag_suggest,
                commands::tag::tag_suggest_apply,
                commands::notes_draft::notes_draft_suggest,
                commands::notes_draft::notes_draft_apply,
                commands::notes_draft::notes_draft_one,
                commands::tts::tts_edge_voices,
                commands::tts::tts_edge_speak,
                commands::tts::tts_export_book,
                commands::tts::tts_export_voice,
                commands::tts::tts_export_cancel,
                commands::tts::tts_export_reveal,
                commands::mini_bar::mini_bar_watch,
                commands::mini_bar::mini_bar_dismiss,
                commands::mini_bar::mini_bar_reveal,
                commands::mini_bar::mini_bar_expand,
            ])
            // Event payloads. They never appear in a command signature, so they
            // are not reachable from `collect_commands!` and have to be named
            // here or the frontend would have to hand-write them again.
            .typ::<BackupProgress>()
            .typ::<commands::book::ImportProgress>()
            .typ::<commands::book::DeleteProgress>()
            .typ::<commands::ai::AiDelta>()
            .typ::<commands::rag::RagProgress>()
            .typ::<commands::graph::GraphProgress>()
            .typ::<commands::summary::SummaryProgress>()
            .typ::<commands::source::SourceProgress>()
            .typ::<commands::kindle::KindleSendProgress>()
            .typ::<commands::book::LibraryMigrationProgress>()
            .typ::<commands::book::LibraryCleanupProgress>()
            .typ::<tts_export::AudiobookExportProgress>()
            .error_handling(tauri_specta::ErrorHandlingMode::Throw)
            .dangerously_cast_bigints_to_number();

        builder
            .export(specta_typescript::Typescript::default(), "../src/lib/bindings.ts")
            .expect("failed to export typescript bindings");
    }
}
