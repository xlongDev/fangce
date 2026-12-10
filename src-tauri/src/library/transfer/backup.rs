//! Whole-library backup: the data directory in one ZIP.
//!
//! WebDAV sync carries reading progress, highlights and bookmarks — the book
//! files themselves, the dictionaries, the fonts, the AI key and the reading
//! history all live in the data directory and travel nowhere. Moving to a new
//! machine therefore means re-importing every book by hand, which is what this
//! module exists to avoid.
//!
//! The archive is the data directory verbatim: one manifest plus every file
//! under it. Nothing is re-encoded, so a restore is a copy rather than a
//! re-import — no re-parsing, no re-chunking, no re-hashing, and the shelf
//! comes back with its covers, tags and reading time already in it.
//!
//! A restore cannot replace the database of the process that is running it, so
//! it happens in two steps: [`stage`] unpacks the archive into a sibling
//! directory, the app restarts, and [`apply_pending`] swaps the directories
//! over during setup — before the database is opened. The displaced library is
//! renamed to `<data dir>-previous`, never deleted: whether a restore was the
//! right call is only known afterwards, and that directory is the one copy
//! left.
//!
//! The one thing that does not travel verbatim is the credentials in `settings`:
//! the AI key, the DeepL key and the WebDAV login are blanked on the way in,
//! because "put the backup in my cloud drive" should not also mean "publish
//! every credential this machine has". Re-typing a key costs a reader a
//! minute; the endpoint, the model names and the collection URL all still
//! travel with them, so nothing else has to be set up again.

use std::fs::{self, File};
use std::io::copy;
use std::path::{Path, PathBuf};

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::db::{DB_FILE, Library};
use crate::error::{AppError, AppResult};
use crate::library::now_seconds;
use crate::secrets::SECRET_FIELDS;

/// Identifies the archive: a ZIP has no magic of its own, so this entry is
/// what tells a backup from any other `.zip`.
const MANIFEST_ENTRY: &str = "backup.json";
const MANIFEST_FORMAT: &str = "fangce-backup";
const MANIFEST_VERSION: u32 = 1;

/// A backup may carry the whole data directory or only the database. The two
/// share a format so one "restore" picker handles both, but they must not be
/// applied the same way: a database-only archive has no books to put back.
const KIND_FULL: &str = "full";
const KIND_DATABASE: &str = "database";
/// Covers travel with the database: `books.cover_path` is only a file name, so
/// a database without them is a shelf pointing at missing images. They are a
/// fraction of the book files and a cover someone picked by hand cannot be
/// rebuilt by re-importing.
const COVERS_DIR: &str = "covers";
/// Written into the staging directory, never into the archive, so `apply_pending`
/// knows to leave the book files alone.
const DATABASE_ONLY: &str = ".database-only";
/// Displaced database, kept outside the data directory so a later whole-library
/// backup does not archive it again.
const PREVIOUS_DB: &str = "-previous-db.sqlite3";
/// Snapshots of irreversible deletes. A sibling, not a subdirectory: a whole
/// library backup must not drag every past snapshot along with it.
const SNAPSHOTS: &str = "-snapshots";
/// Default to one: each snapshot carries the whole database, so three copies
/// are a real disk cost. Stored in the library so the delete commands read
/// what the settings page shows, without a renderer being involved.
const SNAPSHOT_LIMIT_KEY: &str = "backup.snapshotLimit";
const DEFAULT_SNAPSHOT_LIMIT: usize = 1;
const MAX_SNAPSHOT_LIMIT: usize = 3;

/// Sibling directory a restore is unpacked into.
const STAGING: &str = "-restore";
/// The same directory while it is still being written. Only a complete one is
/// renamed into place, so a restore cut short never gets applied.
const STAGING_TMP: &str = "-restore.tmp";
/// Sibling directory holding the library a restore displaced.
const PREVIOUS: &str = "-previous";

/// What one backup or restore moved.
#[derive(specta::Type, Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSummary {
    /// Files written, manifest excluded.
    pub files: u64,
    /// Bytes before compression.
    pub bytes: u64,
}

/// One step of a backup or restore. Phases without a measurable numerator
/// (writing the database copy) are left with `total == 0` rather than given a
/// made-up percentage.
#[derive(specta::Type, Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BackupPhase {
    Prepare,
    Database,
    Files,
    Unpack,
    Relaunch,
}

/// What the settings page shows while a backup runs. `run_id` lets a slow UI
/// ignore events from a run it has already finished.
#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupProgress {
    pub run_id: String,
    pub phase: BackupPhase,
    pub done: u64,
    pub total: u64,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub label: String,
}

/// The caller supplies the transport (a Tauri event in the app, nothing in
/// tests). Six plain arguments beat a struct the only consumer builds once.
pub type ProgressFn<'a> = dyn Fn(BackupPhase, u64, u64, u64, u64, &str) + Send + Sync + 'a;

/// Only tests need a sink that throws progress away.
#[cfg(test)]
fn no_progress(_: BackupPhase, _: u64, _: u64, _: u64, _: u64, _: &str) {}

#[derive(Debug, Serialize, Deserialize)]
struct Manifest {
    format: String,
    version: u32,
    created_at: i64,
    /// Absent in archives written before this existed: those are full backups.
    #[serde(default)]
    kind: Option<String>,
}

/// Writes the whole data directory to `dest` as one ZIP.
///
/// The database is checkpointed first: recent commits live in the write-ahead
/// log rather than in the database file, so without this the archived copy
/// would silently miss whatever had not been folded back in yet.
pub fn export(
    library: &Library,
    data_dir: &Path,
    dest: &Path,
    progress: &ProgressFn<'_>,
) -> AppResult<BackupSummary> {
    progress(BackupPhase::Prepare, 0, 0, 0, 0, "正在检查书库…");
    library.with(|conn| {
        conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        Ok(())
    })?;

    let files = walk(data_dir)?;
    let bytes_total =
        files.iter().map(|(_, path)| fs::metadata(path).map(|m| m.len()).unwrap_or(0)).sum();
    // The database is the slow, silent part: VACUUM INTO has no incremental
    // number to report, so its phase stays indeterminate on purpose.
    progress(BackupPhase::Database, 0, 0, 0, 0, "正在生成数据库副本…");
    let redacted = redacted_db(library)?;
    let mut writer = ZipWriter::new(File::create(dest)?);

    writer.start_file(MANIFEST_ENTRY, options(CompressionMethod::Deflated))?;
    serde_json::to_writer(
        &mut writer,
        &Manifest {
            format: MANIFEST_FORMAT.to_string(),
            version: MANIFEST_VERSION,
            created_at: now_seconds(),
            kind: Some(KIND_FULL.to_string()),
        },
    )?;

    progress(BackupPhase::Files, 0, files.len() as u64, 0, bytes_total, "正在打包书库文件…");
    let mut summary = BackupSummary { files: 0, bytes: 0 };
    for (name, path) in &files {
        let size = fs::metadata(path)?.len();
        // Book files are archives already (epub, cbz) or mostly compressed
        // (pdf); deflating gigabytes of them costs minutes and buys nothing.
        // The database is the one member worth compressing.
        let method =
            if name == DB_FILE { CompressionMethod::Deflated } else { CompressionMethod::Stored };
        writer.start_file(name.as_str(), options(method))?;
        // One member is not a byte-for-byte copy: the database goes in with its
        // credentials blanked (see [`SECRET_FIELDS`]).
        let source = if name == DB_FILE { redacted.as_path() } else { path.as_path() };
        copy(&mut File::open(source)?, &mut writer)?;
        summary.files += 1;
        summary.bytes += size;
        progress(
            BackupPhase::Files,
            summary.files,
            files.len() as u64,
            summary.bytes,
            bytes_total,
            name,
        );
    }
    let _ = fs::remove_file(&redacted);
    writer.finish()?;
    progress(
        BackupPhase::Files,
        files.len() as u64,
        files.len() as u64,
        summary.bytes,
        bytes_total,
        "打包完成",
    );
    Ok(summary)
}

/// Writes the database — tags, notes, progress and the operation log — plus the
/// cover images it points at, to `dest`. Book files are not copied: they are
/// either re-importable or already read in place, so this snapshot should not
/// cost a whole shelf's worth of disk space. The archive uses the same format
/// as [`export`], and the existing restore path recognizes it from the manifest.
pub fn export_database(
    library: &Library,
    data_dir: &Path,
    dest: &Path,
    progress: &ProgressFn<'_>,
) -> AppResult<BackupSummary> {
    progress(BackupPhase::Prepare, 0, 0, 0, 0, "正在检查书库…");
    progress(BackupPhase::Database, 0, 0, 0, 0, "正在生成数据库副本…");
    let redacted = redacted_db(library)?;
    let mut writer = ZipWriter::new(File::create(dest)?);
    writer.start_file(MANIFEST_ENTRY, options(CompressionMethod::Deflated))?;
    serde_json::to_writer(
        &mut writer,
        &Manifest {
            format: MANIFEST_FORMAT.to_string(),
            version: MANIFEST_VERSION,
            created_at: now_seconds(),
            kind: Some(KIND_DATABASE.to_string()),
        },
    )?;
    writer.start_file(DB_FILE, options(CompressionMethod::Deflated))?;
    let mut summary =
        BackupSummary { files: 1, bytes: copy(&mut File::open(&redacted)?, &mut writer)? };
    let covers = data_dir.join(COVERS_DIR);
    let cover_files = if covers.is_dir() { walk(&covers)? } else { Vec::new() };
    let covers_bytes: u64 =
        cover_files.iter().map(|(_, path)| fs::metadata(path).map(|m| m.len()).unwrap_or(0)).sum();
    progress(
        BackupPhase::Files,
        0,
        cover_files.len() as u64,
        summary.bytes,
        covers_bytes,
        "正在打包封面…",
    );
    for (name, path) in &cover_files {
        // The full backup names entries relative to the data directory;
        // keep the same shape so `stage` needs no special case.
        writer.start_file(format!("{COVERS_DIR}/{name}"), options(CompressionMethod::Stored))?;
        summary.bytes += copy(&mut File::open(path)?, &mut writer)?;
        summary.files += 1;
        progress(
            BackupPhase::Files,
            summary.files - 1,
            cover_files.len() as u64,
            summary.bytes,
            covers_bytes,
            name,
        );
    }
    writer.finish()?;
    let _ = fs::remove_file(&redacted);
    progress(
        BackupPhase::Files,
        cover_files.len() as u64,
        cover_files.len() as u64,
        summary.bytes,
        covers_bytes,
        "打包完成",
    );
    Ok(summary)
}

/// How many pre-delete snapshots to keep. `0` turns the feature off entirely:
/// no archive is written, but snapshots already on disk stay restorable.
pub fn snapshot_limit(library: &Library) -> AppResult<usize> {
    let raw: Option<String> = library.with(|conn| {
        let raw = conn
            .query_row("SELECT value FROM settings WHERE key = ?1", [SNAPSHOT_LIMIT_KEY], |row| {
                row.get(0)
            })
            .optional()?;
        Ok(raw)
    })?;
    let Some(raw) = raw else { return Ok(DEFAULT_SNAPSHOT_LIMIT) };
    // A hand-edited or older value must not turn into an unbounded writer.
    let limit: usize = serde_json::from_str(&raw).unwrap_or(DEFAULT_SNAPSHOT_LIMIT);
    Ok(limit.min(MAX_SNAPSHOT_LIMIT))
}

/// The same three choices the settings page offers: off, one, three.
pub fn set_snapshot_limit(library: &Library, limit: usize) -> AppResult<()> {
    if !matches!(limit, 0 | 1 | MAX_SNAPSHOT_LIMIT) {
        return Err(AppError::InvalidArgument("快照份数只能是 0、1 或 3".into()));
    }
    library.with(|conn| {
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            rusqlite::params![
                SNAPSHOT_LIMIT_KEY,
                serde_json::to_string(&limit)?,
                now_seconds()
            ],
        )?;
        Ok(())
    })
}

/// A snapshot taken just before an irreversible delete: the lightweight
/// archive, kept in a sibling directory with a bounded history. `None` means
/// the reader switched the feature off, not that writing failed. The caller's
/// progress is the only thing telling the reader the delete is not stuck.
pub fn snapshot_before_delete(
    library: &Library,
    data_dir: &Path,
    progress: &ProgressFn<'_>,
) -> AppResult<Option<PathBuf>> {
    let limit = snapshot_limit(library)?;
    if limit == 0 {
        return Ok(None);
    }
    let dir = sibling(data_dir, SNAPSHOTS);
    fs::create_dir_all(&dir)?;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_nanos())
        .unwrap_or_default();
    let path = dir.join(format!("snapshot-{nanos}.zip"));
    export_database(
        library,
        data_dir,
        &path,
        &|phase, done, total, bytes_done, bytes_total, label| {
            progress(phase, done, total, bytes_done, bytes_total, &format!("删前快照 · {label}"));
        },
    )?;
    prune_snapshots(&dir, limit);
    Ok(Some(path))
}

/// Newest snapshot, for the settings restore button. `None` before the first
/// irreversible delete — the UI says that plainly instead of offering a dead
/// button.
pub fn latest_snapshot(data_dir: &Path) -> AppResult<Option<PathBuf>> {
    Ok(snapshot_files(&sibling(data_dir, SNAPSHOTS)).into_iter().next())
}

/// Best effort: a prune failure must never turn a successful delete into a
/// reported failure.
fn prune_snapshots(dir: &Path, limit: usize) {
    for old in snapshot_files(dir).into_iter().skip(limit) {
        if let Err(err) = fs::remove_file(&old) {
            tracing::warn!(error = %err, path = %old.display(), "清理旧快照失败");
        }
    }
}

/// Newest first: the timestamp is a fixed-width nanosecond count, so names
/// sort in the same order as the snapshots themselves.
fn snapshot_files(dir: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_file() && path.extension().is_some_and(|ext| ext == "zip"))
        .collect();
    found.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
    found
}

/// A standalone copy of the database with the credentials in `settings` blanked.
///
/// `VACUUM INTO` rather than `fs::copy`: it folds the WAL back in and hands
/// over a single file with no sidecars, so the caller has exactly one path to
/// read and one to delete. The live database is opened read-through it and
/// never written — the reader's own keys stay in place, only the archive's
/// copy loses them.
fn redacted_db(library: &Library) -> AppResult<PathBuf> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_nanos())
        .unwrap_or_default();
    let tmp = std::env::temp_dir().join(format!("fangce-backup-{}-{nanos}.db", std::process::id()));
    let _ = fs::remove_file(&tmp);
    library.with(|conn| {
        // `VACUUM INTO` takes the target as SQL text, so a quote in the path
        // would end the literal. The temp directory is the only thing we do not
        // choose here, so double it rather than trust it.
        let target = tmp.to_string_lossy().replace('\'', "''");
        conn.execute_batch(&format!("VACUUM INTO '{target}'"))?;
        Ok(())
    })?;

    let conn = rusqlite::Connection::open(&tmp)?;
    // Back to a rollback journal so the writes below land in this one file and
    // the archive never has to ship a sidecar to go with it.
    conn.pragma_update(None, "journal_mode", "DELETE")?;
    for (key, _) in SECRET_FIELDS {
        let stored: Option<String> = conn
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| row.get(0))
            .optional()?;
        let Some(raw) = stored else { continue };
        let mut value: serde_json::Value = serde_json::from_str(&raw)
            .map_err(|err| AppError::Message(format!("设置「{key}」已损坏，未能脱敏：{err}")))?;
        // The walk lives in `secrets` so "what is encrypted" and "what a backup
        // blanks" cannot drift — including the `profileKeys.*` shape, which a
        // loop of its own here used to write out as a literal `"profileKeys.*"`
        // key while leaving the real map in the archive.
        crate::secrets::blank_secrets(key, &mut value);
        conn.execute(
            "UPDATE settings SET value = ?2 WHERE key = ?1",
            rusqlite::params![key, serde_json::to_string(&value)?],
        )?;
    }
    // Closed before the caller reads it: a WAL checkpoint happens here.
    drop(conn);
    Ok(tmp)
}

/// Unpacks a backup beside the data directory, ready for the next start.
///
/// Nothing is replaced yet — [`apply_pending`] does that on the way up.
pub fn stage(
    data_dir: &Path,
    archive: &Path,
    progress: &ProgressFn<'_>,
) -> AppResult<BackupSummary> {
    progress(BackupPhase::Prepare, 0, 0, 0, 0, "正在读取备份…");
    let mut zip = ZipArchive::new(File::open(archive)?)?;

    let manifest: Manifest = serde_json::from_reader(
        zip.by_name(MANIFEST_ENTRY)
            .map_err(|_| AppError::Message("这个文件不是 方册 书库备份".into()))?,
    )?;
    if manifest.format != MANIFEST_FORMAT {
        return Err(AppError::UnsupportedFormat(manifest.format));
    }
    if manifest.version > MANIFEST_VERSION {
        return Err(AppError::InvalidArgument(format!(
            "备份版本 {} 高于当前支持的 {MANIFEST_VERSION}",
            manifest.version
        )));
    }
    if !zip.file_names().any(|name| name.is_ok_and(|name| name == DB_FILE)) {
        return Err(AppError::Message("备份里没有书库数据库".into()));
    }
    let database_only = manifest.kind.as_deref() == Some(KIND_DATABASE);

    let tmp = sibling(data_dir, STAGING_TMP);
    let staging = sibling(data_dir, STAGING);
    for dir in [&tmp, &staging] {
        if dir.exists() {
            fs::remove_dir_all(dir)?;
        }
    }
    fs::create_dir_all(&tmp)?;

    // The manifest is read above and never unpacked; counting it in the total
    // would leave the bar one short at the end.
    let total = zip.len().saturating_sub(1) as u64;
    progress(BackupPhase::Unpack, 0, total, 0, 0, "正在解包备份…");
    let mut summary = BackupSummary { files: 0, bytes: 0 };
    for index in 0..zip.len() {
        let mut entry = zip.by_index(index)?;
        // The manifest has said everything it has to say; unpacking it would
        // drop a stray `backup.json` into the data directory.
        // zip 9 decodes names lazily, so this is a `Result`; a name that does
        // not decode is certainly not the manifest we wrote.
        if entry.is_dir() || entry.name().is_ok_and(|name| name == MANIFEST_ENTRY) {
            continue;
        }
        // `enclosed_name` is what keeps an entry named `../../x` inside.
        let Some(name) = entry.enclosed_name() else { continue };
        let out = tmp.join(&name);
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut file = File::create(&out)?;
        summary.bytes += copy(&mut entry, &mut file)?;
        summary.files += 1;
        progress(
            BackupPhase::Unpack,
            summary.files,
            total,
            summary.bytes,
            0,
            &name.to_string_lossy(),
        );
    }

    if database_only {
        fs::write(tmp.join(DATABASE_ONLY), b"")?;
    }

    // Renamed only once every entry is on disk: a restore interrupted here
    // leaves the `.tmp` behind, and the next start discards it.
    fs::rename(&tmp, &staging)?;
    progress(BackupPhase::Relaunch, total, total, summary.bytes, 0, "解包完成，即将重启…");
    Ok(summary)
}

/// Swaps in a restore staged by [`stage`].
///
/// Runs from setup, before the database is open, because a process cannot
/// replace the database file it holds. Returns whether anything was restored.
pub fn apply_pending(data_dir: &Path) -> AppResult<bool> {
    let tmp = sibling(data_dir, STAGING_TMP);
    if tmp.exists() {
        fs::remove_dir_all(&tmp)?;
    }

    let staging = sibling(data_dir, STAGING);
    if !staging.exists() {
        return Ok(false);
    }

    if staging.join(DATABASE_ONLY).exists() {
        apply_database(data_dir, &staging)?;
        fs::remove_dir_all(&staging)?;
        return Ok(true);
    }

    let previous = sibling(data_dir, PREVIOUS);
    if previous.exists() {
        fs::remove_dir_all(&previous)?;
    }
    fs::rename(data_dir, &previous)?;
    // Both are same-volume renames, which is as close to atomic as swapping a
    // directory gets. The second one failing would otherwise leave the app
    // starting with no data directory at all, so the original is put back.
    if let Err(err) = fs::rename(&staging, data_dir) {
        let _ = fs::rename(&previous, data_dir);
        return Err(err.into());
    }

    tracing::info!(previous = %previous.display(), "已从备份恢复书库");
    Ok(true)
}

/// Replaces the database and its cover images, leaving books and the other
/// files in place. The displaced database is kept beside the data directory
/// for the same reason a full restore keeps `-previous`: regret is only
/// knowable later.
fn apply_database(data_dir: &Path, staging: &Path) -> AppResult<()> {
    let staged_db = staging.join(DB_FILE);
    if !staged_db.is_file() {
        return Err(AppError::Message("数据库备份不完整".into()));
    }
    // Covers go first: the database that is about to come back names them by
    // file, so arriving at that database without them is worse than doing these
    // copies twice. Same-named files are overwritten; covers added since the
    // snapshot are left alone as orphans.
    let staged_covers = staging.join(COVERS_DIR);
    if staged_covers.is_dir() {
        let target = data_dir.join(COVERS_DIR);
        fs::create_dir_all(&target)?;
        for (name, path) in walk(&staged_covers)? {
            let out = target.join(name);
            if let Some(parent) = out.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::copy(&path, &out)?;
        }
    }
    let current = data_dir.join(DB_FILE);
    let previous = sibling(data_dir, PREVIOUS_DB);
    if previous.exists() {
        fs::remove_file(&previous)?;
    }
    if current.exists() {
        fs::rename(&current, &previous)?;
    }
    // These belong to the database that just moved away. Leaving them would
    // let SQLite replay its WAL onto the restored file on the next open.
    for suffix in ["-wal", "-shm"] {
        let sidecar = data_dir.join(format!("{DB_FILE}{suffix}"));
        match fs::remove_file(&sidecar) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.into()),
        }
    }
    if let Err(err) = fs::rename(&staged_db, &current) {
        if previous.exists() {
            let _ = fs::rename(&previous, &current);
        }
        return Err(err.into());
    }
    tracing::info!(previous = %previous.display(), "已从备份恢复数据库");
    Ok(())
}

/// Every file under `data_dir`, as its archive name.
///
/// The WAL sidecars are left out: the checkpoint folded their content into the
/// database, and `-shm` is shared memory that means nothing once the process
/// that created it is gone.
fn walk(root: &Path) -> AppResult<Vec<(String, PathBuf)>> {
    let mut found = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir)? {
            let path = entry?.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let Ok(relative) = path.strip_prefix(root) else { continue };
            let name = relative.to_string_lossy().replace('\\', "/");
            if name.ends_with("-wal") || name.ends_with("-shm") {
                continue;
            }
            found.push((name, path));
        }
    }
    Ok(found)
}

fn options(method: CompressionMethod) -> SimpleFileOptions {
    // The chapters table alone can outgrow 4 GiB; ZIP64 is the format for that.
    SimpleFileOptions::default().compression_method(method).large_file(true)
}

/// The directory next to `dir` carrying `suffix`, on the same volume — which is
/// what makes the swap in [`apply_pending`] a rename rather than a copy.
fn sibling(dir: &Path, suffix: &str) -> PathBuf {
    match dir.file_name().map(|name| name.to_string_lossy().into_owned()) {
        Some(name) => dir.with_file_name(format!("{name}{suffix}")),
        // A data directory without a name is not a case worth more than this.
        None => dir.join(suffix),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::db::Layout;
    use crate::document::fixture::temp_dir;

    fn data(tag: &str) -> (PathBuf, Library) {
        let dir = temp_dir(tag);
        Layout::create(dir.clone()).expect("layout");
        let library = Library::open(&dir).expect("open library");
        (dir, library)
    }

    #[test]
    fn a_backup_reports_counted_phases_without_inventing_percentages() {
        let (dir, library) = data("backup-progress");
        fs::write(dir.join("books/one.epub"), b"book").expect("book");
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        let archive = dir.parent().unwrap().join("progress.zip");
        export(&library, &dir, &archive, &|phase, done, total, _, _, _| {
            sink.lock().expect("lock").push((phase, done, total));
        })
        .expect("export");

        let rows = seen.lock().expect("rows").clone();
        assert!(
            rows.iter().any(|(phase, _, total)| { *phase == BackupPhase::Database && *total == 0 }),
            "the database copy has no measurable total"
        );
        let files: Vec<_> =
            rows.iter().filter(|(phase, _, _)| *phase == BackupPhase::Files).collect();
        let last = files.last().expect("a file phase");
        assert_eq!(last.1, last.2, "the counted phase has to finish at 100%");
        assert!(last.2 > 0);
    }

    #[test]
    fn a_round_trip_restores_every_file_and_the_database() {
        let (dir, library) = data("backup-source");
        let books = dir.join("books");
        fs::write(books.join("one.epub"), b"book bytes").expect("write book");
        fs::create_dir_all(dir.join("covers")).expect("covers");
        fs::write(dir.join("covers/one.png"), b"cover bytes").expect("write cover");
        // A row the restore has to carry across.
        library
            .with(|conn| Ok(conn.execute("INSERT INTO tags (name) VALUES ('科幻')", [])?))
            .expect("insert");

        let archive = dir.parent().unwrap().join("backup.zip");
        let exported = export(&library, &dir, &archive, &no_progress).expect("export");
        assert!(archive.exists());
        // The database, the book and the cover — but not the WAL sidecars.
        assert_eq!(exported.files, 3, "{exported:?}");

        // A second, empty library: what a fresh install on the new machine
        // looks like before the restore lands.
        let (target, _) = data("backup-target");
        fs::write(target.join(DB_FILE), b"stale database").expect("stale db");
        let staged = stage(&target, &archive, &no_progress).expect("stage");
        assert_eq!(staged.files, exported.files);

        assert!(apply_pending(&target).expect("apply"));
        assert_eq!(fs::read_to_string(target.join("books/one.epub")).expect("book"), "book bytes");
        assert_eq!(
            fs::read_to_string(target.join("covers/one.png")).expect("cover"),
            "cover bytes"
        );
        // The database that came back is the archived one, not the stale one.
        let restored = Library::open(&target).expect("reopen");
        let tags: Vec<String> = restored
            .with(|conn| {
                let mut statement = conn.prepare("SELECT name FROM tags")?;
                let names = statement
                    .query_map([], |row| row.get(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(names)
            })
            .expect("read tags");
        assert_eq!(tags, vec!["科幻".to_string()]);

        // The displaced library is kept, not dropped.
        assert!(sibling(&target, PREVIOUS).join(DB_FILE).exists());
        // And the staging directory is gone, so the next start is a no-op.
        assert!(!sibling(&target, STAGING).exists());
        assert!(!apply_pending(&target).expect("second apply"));
    }

    #[test]
    fn a_delete_snapshot_is_kept_outside_the_library_and_pruned() {
        let (dir, library) = data("snapshot-history");
        fs::create_dir_all(dir.join(COVERS_DIR)).expect("covers");
        fs::write(dir.join(COVERS_DIR).join("one.dl.jpg"), b"cover").expect("cover");

        let labels = Arc::new(Mutex::new(Vec::new()));
        let sink = labels.clone();
        let path = snapshot_before_delete(&library, &dir, &|_, _, _, _, _, label| {
            sink.lock().expect("lock").push(label.to_string());
        })
        .expect("snapshot")
        .expect("enabled");
        assert!(labels.lock().expect("lock").iter().any(|label| label.starts_with("删前快照 ·")));
        assert_eq!(path.parent(), Some(sibling(&dir, SNAPSHOTS).as_path()));
        assert_eq!(stage(&dir, &path, &no_progress).expect("stage").files, 2);

        let store = sibling(&dir, SNAPSHOTS);
        for n in 0..(DEFAULT_SNAPSHOT_LIMIT + 2) {
            fs::write(store.join(format!("snapshot-{n}.zip")), b"stale").expect("write");
        }
        prune_snapshots(&store, DEFAULT_SNAPSHOT_LIMIT);
        assert_eq!(snapshot_files(&store).len(), DEFAULT_SNAPSHOT_LIMIT);
        let latest = latest_snapshot(&dir).expect("latest").expect("one");
        let newest = format!("snapshot-{}.zip", DEFAULT_SNAPSHOT_LIMIT + 1);
        assert_eq!(latest.file_name().unwrap().to_string_lossy(), newest);
    }

    #[test]
    fn a_snapshot_level_of_zero_writes_nothing_but_keeps_old_snapshots() {
        let (dir, library) = data("snapshot-off");
        fs::create_dir_all(dir.join(COVERS_DIR)).expect("covers");
        assert_eq!(snapshot_limit(&library).expect("default"), DEFAULT_SNAPSHOT_LIMIT);
        set_snapshot_limit(&library, MAX_SNAPSHOT_LIMIT).expect("set three");
        assert_eq!(snapshot_limit(&library).expect("three"), MAX_SNAPSHOT_LIMIT);
        set_snapshot_limit(&library, 1).expect("set one");
        assert_eq!(snapshot_limit(&library).expect("limit"), 1);
        let first =
            snapshot_before_delete(&library, &dir, &no_progress).expect("snapshot").expect("one");
        assert!(first.exists());

        set_snapshot_limit(&library, 0).expect("set off");
        assert_eq!(snapshot_limit(&library).expect("limit"), 0);
        assert!(snapshot_before_delete(&library, &dir, &no_progress).expect("none").is_none());
        assert!(latest_snapshot(&dir).expect("latest").is_some(), "old snapshots stay restorable");
        assert!(set_snapshot_limit(&library, 2).is_err(), "only 0, 1 and 3 are valid");
    }

    #[test]
    fn a_lightweight_backup_restores_the_database_and_covers() {
        let (dir, library) = data("backup-database-only");
        let books = dir.join("books");
        fs::write(books.join("one.epub"), b"book bytes").expect("write book");
        let covers = dir.join(COVERS_DIR);
        fs::create_dir_all(&covers).expect("covers");
        fs::write(covers.join("one.dl.jpg"), b"chosen cover").expect("write cover");
        library
            .with(|conn| Ok(conn.execute("INSERT INTO tags (name) VALUES ('科幻')", [])?))
            .expect("insert");

        let archive = dir.parent().unwrap().join("database-backup.zip");
        let exported = export_database(&library, &dir, &archive, &no_progress).expect("export");
        assert_eq!(exported.files, 2, "{exported:?}");

        // Everything below happens after the snapshot: the new book's file is
        // not in the archive and must survive, the new tag must not, and a
        // changed cover must come back as it was when the backup was made.
        fs::write(books.join("two.epub"), b"new book").expect("write new book");
        fs::write(covers.join("one.dl.jpg"), b"later cover").expect("change cover");
        fs::write(covers.join("two.dl.jpg"), b"later cover").expect("new cover");
        library
            .with(|conn| Ok(conn.execute("INSERT INTO tags (name) VALUES ('后来')", [])?))
            .expect("insert later tag");
        drop(library);

        assert_eq!(stage(&dir, &archive, &no_progress).expect("stage").files, 2);
        assert!(apply_pending(&dir).expect("apply"));
        assert_eq!(fs::read_to_string(books.join("one.epub")).expect("book"), "book bytes");
        assert_eq!(fs::read_to_string(books.join("two.epub")).expect("new book"), "new book");
        assert_eq!(
            fs::read_to_string(covers.join("one.dl.jpg")).expect("restored cover"),
            "chosen cover"
        );
        assert!(covers.join("two.dl.jpg").exists(), "newer cover must be left alone");

        let restored = Library::open(&dir).expect("reopen");
        let tags: Vec<String> = restored
            .with(|conn| {
                let mut statement = conn.prepare("SELECT name FROM tags")?;
                let names = statement
                    .query_map([], |row| row.get(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(names)
            })
            .expect("read tags");
        assert_eq!(tags, vec!["科幻".to_string()]);
        assert!(sibling(&dir, PREVIOUS_DB).exists());
        assert!(!sibling(&dir, STAGING).exists());
        assert!(!apply_pending(&dir).expect("second apply"));
    }

    #[test]
    fn a_backup_travels_the_settings_but_not_the_credentials() {
        let (dir, library) = data("backup-secrets");
        crate::ai::set_config(
            &library,
            &crate::ai::AiConfig {
                api_key: "sk-do-not-leak".into(),
                model: "gpt-4o-mini".into(),
                ..Default::default()
            },
        )
        .expect("ai config");
        crate::library::sync::set_config(
            &library,
            &crate::library::sync::SyncConfig {
                url: "https://dav.example.com/dav".into(),
                username: "reader".into(),
                password: "hunter2".into(),
            },
        )
        .expect("sync config");

        let archive = dir.parent().unwrap().join("backup-secrets.zip");
        export(&library, &dir, &archive, &no_progress).expect("export");

        // Read the archived database back the way a restore would.
        let mut zip = ZipArchive::new(File::open(&archive).expect("open zip")).expect("zip");
        let mut bytes = Vec::new();
        {
            use std::io::Read;
            zip.by_name(DB_FILE).expect("database member").read_to_end(&mut bytes).expect("read");
        }
        let unpacked = dir.parent().unwrap().join("backup-secrets.db");
        fs::write(&unpacked, &bytes).expect("unpack");
        let conn = rusqlite::Connection::open(&unpacked).expect("open archived");
        let setting = |key: &str| -> serde_json::Value {
            let raw: String = conn
                .query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| row.get(0))
                .expect("row");
            serde_json::from_str(&raw).expect("json")
        };

        let ai = setting("ai.config");
        assert_eq!(ai["apiKey"], "", "the key must not travel");
        assert_eq!(ai["deeplKey"], "", "nor the translation key");
        // Everything that is not a secret still has to be there, or restoring
        // means re-entering the whole provider setup instead of one field.
        assert_eq!(ai["model"], "gpt-4o-mini");
        assert_eq!(ai["baseUrl"], "https://api.openai.com/v1");

        let sync = setting("sync.webdav");
        assert_eq!(sync["username"], "", "half a credential pair is useless anyway");
        assert_eq!(sync["password"], "", "the password must not travel");
        assert_eq!(sync["url"], "https://dav.example.com/dav");

        // And the live library keeps its own keys: only the archive is redacted.
        assert_eq!(crate::ai::config(&library).expect("local ai").api_key, "sk-do-not-leak");
    }

    #[test]
    fn a_zip_that_is_not_a_backup_is_refused() {
        let (dir, _library) = data("backup-refuse");
        let not_a_backup = dir.parent().unwrap().join("random.zip");
        let mut writer = ZipWriter::new(File::create(&not_a_backup).expect("create"));
        writer.start_file("hello.txt", options(CompressionMethod::Stored)).expect("start");
        std::io::Write::write_all(&mut writer, b"hello").expect("write");
        writer.finish().expect("finish");

        assert!(stage(&dir, &not_a_backup, &no_progress).is_err());
        assert!(!sibling(&dir, STAGING).exists());
    }
}
