use crate::{db, events, services, AppError, AppResult};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn folder_basename(path: &Path) -> String {
    path.file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "未命名".to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateManualFromFolderArgs {
    pub folder_path: String,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkImportResult {
    pub conv_id: i64,
    pub imported: usize,
}

/// Create a `manual` conversation seeded with every media file inside
/// `folder_path` (recursive). After creation the conversation behaves
/// identically to a hand-built manual conversation — no watcher attaches.
///
/// Runs off the UI thread (see `run_blocking`): a big folder means thousands
/// of full-content hashes, which used to freeze the window for minutes.
#[tauri::command]
pub async fn create_manual_from_folder(
    lib: String,
    args: CreateManualFromFolderArgs,
) -> AppResult<BulkImportResult> {
    super::run_blocking(move || create_manual_from_folder_blocking(&lib, args)).await
}

fn create_manual_from_folder_blocking(
    lib: &str,
    args: CreateManualFromFolderArgs,
) -> AppResult<BulkImportResult> {
    let folder = PathBuf::from(&args.folder_path);
    if !folder.is_dir() {
        return Err(AppError::InvalidArg(format!(
            "not a directory: {}",
            folder.display()
        )));
    }
    let name = args
        .name
        .as_ref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| folder_basename(&folder));

    let job = services::jobs::ImportJob::begin()
        .ok_or_else(|| AppError::InvalidArg(super::media::BUSY.into()))?;

    let now = now_ms();
    let conv_id: i64 = db::with_lib(lib, |conn| {
        conn.execute(
            "INSERT INTO conversations
                (name, avatar_path, kind, source_volume_id, source_relpath,
                 pinned, archived, created_at, updated_at)
             VALUES (?1, NULL, 'manual', NULL, NULL, 0, 0, ?2, ?2)",
            params![name, now],
        )?;
        Ok::<i64, AppError>(conn.last_insert_rowid())
    })?;

    // total = 0 tells the UI "still counting files" (indeterminate bar).
    events::emit_import_progress(events::ImportProgress {
        lib: lib.to_string(),
        conv_id,
        done: 0,
        total: 0,
        current: None,
        finished: false,
        cancelled: false,
        failed: 0,
    });
    let paths = services::folder_scanner::enumerate_media(&folder);

    // No avatar is picked here: a conversation keeps the default one until
    // the user chooses a picture (ADR-050).
    let (imported, _cancelled) =
        super::media::ingest_batch(lib, conv_id, &paths, &job, true, true, |_, _| {});
    services::thumbs::wake(lib);

    Ok(BulkImportResult { conv_id, imported })
}
