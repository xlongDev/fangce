//! `cover.*` commands: managing downloaded covers from the settings page.
//!
//! The domain logic lives in `library::covers`; these are the IPC edges. The
//! directory walks and file renames run on a blocking task so a few hundred
//! covers never stall the UI thread.

use std::collections::HashSet;
use std::path::PathBuf;

use base64::Engine as _;
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::library::covers::{self, CleanupResult, CoverManagerData, CoverOpResult};
use crate::state::AppState;

/// `cover.preview_file` — read a local image the reader picked and hand its
/// data URL back so the metadata sheet can show it before 保存. This is the
/// local twin of `metadataCoverPreview` (which fetches a URL): same size cap,
/// same byte-sniffing, so a renamed non-image cannot masquerade as a cover.
#[tauri::command]
#[specta::specta]
pub async fn cover_preview_file(path: String) -> AppResult<String> {
    const PREVIEW_LIMIT: u64 = 4 * 1024 * 1024;
    tauri::async_runtime::spawn_blocking(move || {
        let meta = std::fs::metadata(&path)
            .map_err(|err| AppError::Message(format!("读取封面失败：{err}")))?;
        if meta.len() > PREVIEW_LIMIT {
            return Err(AppError::Message("封面太大，预览不了".into()));
        }
        let bytes = std::fs::read(&path)
            .map_err(|err| AppError::Message(format!("读取封面失败：{err}")))?;
        let mime = crate::library::metadata::preview_mime(&bytes)
            .ok_or_else(|| AppError::Parse("这不是 JPG、PNG、WebP 或 GIF 图片".into()))?;
        Ok::<_, AppError>(format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&bytes)
        ))
    })
    .await
    .map_err(|err| AppError::Message(format!("预览封面被中断：{err}")))?
}

/// `cover.list` — the whole manager in one read.
#[tauri::command]
#[specta::specta]
pub async fn cover_list(state: State<'_, AppState>) -> AppResult<CoverManagerData> {
    let library = state.library.clone();
    let covers_dir = state.layout.covers_dir.clone();
    let books_dir = state.layout.books_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Older builds lost some originals on a re-download after undo. Heal
        // them from the source books before listing, so the 「原文件」 side of
        // each card shows the book's own cover again.
        covers::heal_originals(&library, &covers_dir, &books_dir);
        library.with(|conn| covers::list(conn, &covers_dir))
    })
    .await
    .map_err(|err| crate::error::AppError::Message(format!("读取封面被中断：{err}")))?
}

/// `cover.retire` — take downloaded covers off their books into the bin.
#[tauri::command]
#[specta::specta]
pub async fn cover_retire(
    state: State<'_, AppState>,
    keys: Vec<String>,
) -> AppResult<CoverOpResult> {
    let library = state.library.clone();
    let covers_dir = state.layout.covers_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        library.with(|conn| covers::retire(conn, &covers_dir, &keys))
    })
    .await
    .map_err(|err| crate::error::AppError::Message(format!("取下封面被中断：{err}")))?
}

/// `cover.restore` — put retired covers back onto their books.
#[tauri::command]
#[specta::specta]
pub async fn cover_restore(
    state: State<'_, AppState>,
    keys: Vec<String>,
) -> AppResult<CoverOpResult> {
    let library = state.library.clone();
    let covers_dir = state.layout.covers_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        library.with(|conn| covers::restore(conn, &covers_dir, &keys))
    })
    .await
    .map_err(|err| crate::error::AppError::Message(format!("恢复封面被中断：{err}")))?
}

/// `cover.purge` — permanently delete retired covers. Irreversible.
#[tauri::command]
#[specta::specta]
pub async fn cover_purge(
    state: State<'_, AppState>,
    keys: Vec<String>,
) -> AppResult<CoverOpResult> {
    let library = state.library.clone();
    let covers_dir = state.layout.covers_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        library.with(|conn| covers::purge(conn, &covers_dir, &keys))
    })
    .await
    .map_err(|err| crate::error::AppError::Message(format!("删除封面被中断：{err}")))?
}

/// `cover.cleanup_orphans` — permanently delete unreferenced `.dl.` files.
/// Re-checks each path against the database on the blocking task before touching
/// it; the UI's list is a hint, never the authority.
#[tauri::command]
#[specta::specta]
pub async fn cover_cleanup_orphans(
    state: State<'_, AppState>,
    keys: Vec<String>,
) -> AppResult<CleanupResult> {
    let library = state.library.clone();
    let covers_dir = state.layout.covers_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        library.with(|conn| covers::cleanup_orphans(conn, &covers_dir, &keys))
    })
    .await
    .map_err(|err| crate::error::AppError::Message(format!("清理无主封面被中断：{err}")))?
}

/// `cover.dedupe` — hard-link redundant copies of one picture to the keeper.
#[tauri::command]
#[specta::specta]
pub async fn cover_dedupe(
    state: State<'_, AppState>,
    keeper: String,
    keys: Vec<String>,
) -> AppResult<CleanupResult> {
    let library = state.library.clone();
    let covers_dir = state.layout.covers_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        library.with(|conn| covers::dedupe(conn, &covers_dir, &keeper, &keys))
    })
    .await
    .map_err(|err| crate::error::AppError::Message(format!("合并重复封面被中断：{err}")))?
}

/// `cover.export` — copy the chosen cover files into a folder the reader
/// picked, named after their books (`三体.jpg`) rather than the opaque storage
/// key. Names are sanitised in the domain layer and no path can escape the
/// chosen directory. A name that is already taken gets a ` (2)` suffix, so a
/// second export never overwrites the first. Returns the number written.
#[tauri::command]
#[specta::specta]
pub async fn cover_export(
    state: State<'_, AppState>,
    keys: Vec<String>,
    dest: String,
) -> AppResult<usize> {
    let library = state.library.clone();
    let covers_dir = state.layout.covers_dir.clone();
    let target = std::path::PathBuf::from(&dest);
    if !target.is_dir() {
        return Err(AppError::InvalidArgument("目标文件夹不存在".into()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        // The only DB work is reading titles; do it in one short lock, then
        // copy files outside it so a slow disk never blocks other commands.
        let names = library.with(|conn| Ok::<_, AppError>(covers::export_plan(conn, &keys)))?;
        let mut written = 0;
        for (key, name) in names {
            let source = covers_dir.join(&key);
            if !source.is_file() {
                continue;
            }
            let file_name = covers::unique_export_name(&name, &target);
            if std::fs::copy(&source, target.join(file_name)).is_ok() {
                written += 1;
            }
        }
        Ok::<usize, AppError>(written)
    })
    .await
    .map_err(|err| crate::error::AppError::Message(format!("导出封面被中断：{err}")))?
}

/// `cover.export_originals` — extract the book's own embedded cover from its
/// source file at full resolution, bypassing the 800 px thumbnail in `covers/`.
///
/// Nothing is written back into the data directory: exporting an original
/// costs no disk space. `keys` are book ids. Books whose source is missing or
/// whose format has no embedded cover are skipped, and the existing
/// `cover.export` stays responsible for downloaded catalogue covers (whose
/// original bytes only existed on the network).
#[tauri::command]
#[specta::specta]
pub async fn cover_export_originals(
    state: State<'_, AppState>,
    keys: Vec<String>,
    dest: String,
) -> AppResult<usize> {
    let library = state.library.clone();
    let target = PathBuf::from(&dest);
    if !target.is_dir() {
        return Err(AppError::InvalidArgument("目标文件夹不存在".into()));
    }
    let wanted: HashSet<String> = keys.into_iter().collect();
    tauri::async_runtime::spawn_blocking(move || {
        let books = library.with(|conn| covers::source_books(conn, &wanted))?;
        let mut written = 0;
        for (_id, title, file_path, format) in books {
            let Some(format) = crate::document::BookFormat::parse(&format) else {
                continue;
            };
            let Ok(metadata) =
                crate::document::read_metadata(std::path::Path::new(&file_path), format)
            else {
                continue;
            };
            let Some(cover) = metadata.cover else { continue };
            let extension = crate::document::safe_image_extension(&cover.extension);
            let base = covers::export_name(Some(&title), &format!("orig.{extension}"));
            let file_name = covers::unique_export_name(&base, &target);
            if std::fs::write(target.join(file_name), &cover.bytes).is_ok() {
                written += 1;
            }
        }
        Ok::<usize, AppError>(written)
    })
    .await
    .map_err(|err| AppError::Message(format!("导出原书封面被中断：{err}")))?
}
