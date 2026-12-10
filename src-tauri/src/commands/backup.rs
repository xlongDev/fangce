//! `backup.*` commands: the whole library in one file, and back.
//!
//! Both do real disk work over every file in the library, so both run on a
//! blocking task rather than on the async runtime the UI waits on. The long
//! ones emit [`BACKUP_PROGRESS_EVENT`] so a multi-gigabyte archive reads as
//! work in progress rather than a frozen settings page.

use std::path::Path;

use tauri::{AppHandle, Emitter, State};

use crate::error::{AppError, AppResult};
use crate::library;
use crate::library::backup::{BackupPhase, BackupProgress, BackupSummary};
use crate::state::AppState;

/// Event carrying one phase of a backup or restore. The renderer's helper in
/// `lib/ipc.ts` must spell this the same way.
pub const BACKUP_PROGRESS_EVENT: &str = "backup://progress";

/// One emitter per run: a fresh id lets a late event from a finished run be
/// told apart from the current one. Delete commands borrow it for their
/// pre-delete snapshot, which is the same disk work under a different label.
pub(crate) fn progress_of(
    app: AppHandle,
) -> impl Fn(BackupPhase, u64, u64, u64, u64, &str) + Send + Sync + 'static {
    let run_id = uuid::Uuid::new_v4().to_string();
    move |phase, done, total, bytes_done, bytes_total, label| {
        let _ = app.emit(
            BACKUP_PROGRESS_EVENT,
            BackupProgress {
                run_id: run_id.clone(),
                phase,
                done,
                total,
                bytes_done,
                bytes_total,
                label: label.to_string(),
            },
        );
    }
}

/// `backup.export`
#[tauri::command]
#[specta::specta]
pub async fn backup_export(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> AppResult<BackupSummary> {
    let library = state.library.clone();
    let data_dir = state.layout.data_dir.clone();
    let progress = progress_of(app);
    tauri::async_runtime::spawn_blocking(move || {
        library::backup::export(&library, &data_dir, Path::new(&path), &progress)
    })
    .await
    .map_err(|err| AppError::Message(format!("备份任务被中断：{err}")))?
}

/// `backup.export_database`
#[tauri::command]
#[specta::specta]
pub async fn backup_export_database(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> AppResult<BackupSummary> {
    let library = state.library.clone();
    let data_dir = state.layout.data_dir.clone();
    let progress = progress_of(app);
    tauri::async_runtime::spawn_blocking(move || {
        library::backup::export_database(&library, &data_dir, Path::new(&path), &progress)
    })
    .await
    .map_err(|err| AppError::Message(format!("数据库备份任务被中断：{err}")))?
}

/// `backup.snapshotLimit`
#[tauri::command]
#[specta::specta]
pub fn backup_snapshot_limit(state: State<'_, AppState>) -> AppResult<usize> {
    library::backup::snapshot_limit(&state.library)
}

/// `backup.setSnapshotLimit`
#[tauri::command]
#[specta::specta]
pub fn backup_set_snapshot_limit(state: State<'_, AppState>, limit: usize) -> AppResult<()> {
    library::backup::set_snapshot_limit(&state.library, limit)
}

/// `backup.latestSnapshot`
#[tauri::command]
#[specta::specta]
pub fn backup_latest_snapshot(state: State<'_, AppState>) -> AppResult<Option<String>> {
    Ok(library::backup::latest_snapshot(&state.layout.data_dir)?
        .map(|path| path.to_string_lossy().into_owned()))
}

/// `backup.stage`
///
/// Only unpacks the archive. Replacing the library happens on the next start,
/// which is why the caller is expected to restart the app afterwards.
#[tauri::command]
#[specta::specta]
pub async fn backup_stage(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> AppResult<BackupSummary> {
    let data_dir = state.layout.data_dir.clone();
    let progress = progress_of(app);
    tauri::async_runtime::spawn_blocking(move || {
        library::backup::stage(&data_dir, Path::new(&path), &progress)
    })
    .await
    .map_err(|err| AppError::Message(format!("恢复任务被中断：{err}")))?
}
