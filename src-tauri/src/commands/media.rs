use crate::{db, events, services, AppError, AppResult};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedMessage {
    pub message_id: i64,
    pub media_id: i64,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub(crate) fn mtime_ms(metadata: &std::fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(now_ms)
}

/// When a file was taken, else its mtime: the order a batch is sent in.
fn file_time_of(path: &Path) -> i64 {
    services::exif::read_meta(path, classify(path))
        .taken
        .map(|t| t.at)
        .or_else(|| std::fs::metadata(path).ok().map(|m| mtime_ms(&m)))
        .unwrap_or(0)
}

fn classify(path: &Path) -> &'static str {
    // HEIC/HEIF aren't reliably mapped by mime_guess; pin them to "image" so the
    // frontend routes them through the (HEIC-aware) image renderer.
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    if matches!(ext.as_deref(), Some("heic") | Some("heif")) {
        return "image";
    }
    if ext.as_deref().is_some_and(services::audio::is_audio_ext) {
        return "audio";
    }
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    match mime.type_().as_str() {
        "image" => "image",
        "video" => "video",
        _ => "other",
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFilesArgs {
    pub conv_id: i64,
    pub paths: Vec<String>,
}

/// Shown when a second import is attempted while one is still running.
pub(crate) const BUSY: &str = "正在导入其他文件，请等待完成或先停止";

/// How many files to get through between progress events. One event per file
/// would flood the IPC channel on a 10k-file folder; 10 keeps the bar smooth.
const PROGRESS_EVERY: usize = 10;

/// Ingest `paths` into `conv_id`, reporting progress and honouring cancel.
///
/// Shared by both import entry points (manual upload, bulk-from-folder) so
/// they emit the same event stream and stop the same way. Returns
/// `(imported, cancelled)`; per-file errors are logged and skipped, exactly as
/// before — one unreadable file must not abort a 10k-file scan.
pub(crate) fn ingest_batch(
    lib: &str,
    conv_id: i64,
    paths: &[PathBuf],
    job: &services::jobs::ImportJob,
    allow_message_dup: bool,
    file_time: bool,
    mut on_imported: impl FnMut(&Path, ImportedMessage),
) -> (usize, bool) {
    // Files sent "now" all land at the bottom; within the batch they go in
    // the order they were taken (ADR-053). This reads each file's metadata a
    // second time — only the header, next to a full-content hash.
    let sorted: Vec<PathBuf>;
    let paths = if file_time {
        paths
    } else {
        let mut keyed: Vec<(i64, &PathBuf)> = paths.iter().map(|p| (file_time_of(p), p)).collect();
        keyed.sort_by_key(|(t, _)| *t);
        sorted = keyed.into_iter().map(|(_, p)| p.clone()).collect();
        &sorted
    };
    let total = paths.len();
    let mut imported = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;

    for (idx, path) in paths.iter().enumerate() {
        if job.cancelled() {
            cancelled = true;
            break;
        }
        if idx % PROGRESS_EVERY == 0 {
            events::emit_import_progress(events::ImportProgress {
                lib: lib.to_string(),
                conv_id,
                done: idx,
                total,
                current: path
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string()),
                finished: false,
                cancelled: false,
                failed,
            });
        }
        match ingest_one(lib, conv_id, path, allow_message_dup, file_time) {
            Ok(Some(msg)) => {
                imported += 1;
                on_imported(path, msg);
            }
            Ok(None) => {}
            Err(e) => {
                failed += 1;
                log::warn!("import failed: {e}");
            }
        }
    }

    // Always land a final event, cancelled or not, so the UI clears its bar.
    events::emit_import_progress(events::ImportProgress {
        lib: lib.to_string(),
        conv_id,
        done: total,
        total,
        current: None,
        finished: true,
        cancelled,
        failed,
    });
    (imported, cancelled)
}

/// Ask the running import to stop at the next file boundary. Safe to call
/// when nothing is running.
#[tauri::command]
pub fn cancel_import() {
    services::jobs::request_cancel();
}

/// Import hand-picked files into a `manual` conversation.
///
/// `async` + `run_blocking` is load-bearing: every file gets a full-content
/// BLAKE3 hash and an EXIF read, which on the WebView callback thread froze
/// the window until the whole batch was done.
#[tauri::command]
pub async fn import_files(lib: String, args: ImportFilesArgs) -> AppResult<Vec<ImportedMessage>> {
    super::run_blocking(move || import_files_blocking(&lib, args)).await
}

fn import_files_blocking(lib: &str, args: ImportFilesArgs) -> AppResult<Vec<ImportedMessage>> {
    if args.paths.is_empty() {
        return Ok(vec![]);
    }
    let kind: String = db::with_lib(lib, |conn| {
        conn.query_row(
            "SELECT kind FROM conversations WHERE id = ?1",
            params![args.conv_id],
            |r| r.get(0),
        )
        .map_err(AppError::from)
    })?;
    if kind == "folder_watch" {
        return Err(AppError::InvalidArg(
            "folder_watch conversations don't accept manual uploads".into(),
        ));
    }

    let job = services::jobs::ImportJob::begin()
        .ok_or_else(|| AppError::InvalidArg(BUSY.into()))?;
    let paths = expand_paths(lib, args.conv_id, &args.paths);
    if paths.is_empty() {
        // Only folders came in (a drop or paste) and none held media. Without
        // this the import would end silently.
        events::emit_import_progress(events::ImportProgress {
            lib: lib.to_string(),
            conv_id: args.conv_id,
            done: 0,
            total: 0,
            current: None,
            finished: true,
            cancelled: false,
            failed: 0,
        });
        return Err(AppError::InvalidArg("文件夹中没有图片、视频或录音".into()));
    }

    let mut imported = Vec::with_capacity(paths.len());
    ingest_batch(lib, args.conv_id, &paths, &job, true, false, |_, msg| {
        imported.push(msg)
    });

    if !imported.is_empty() {
        let now = now_ms();
        db::with_lib(lib, |conn| -> AppResult<()> {
            conn.execute(
                "UPDATE conversations SET updated_at = ?1 WHERE id = ?2",
                params![now, args.conv_id],
            )?;
            Ok(())
        })?;
    }
    services::thumbs::wake(lib);

    Ok(imported)
}

/// Files as given; folders (dropped or pasted) become the media inside them,
/// the same set「导入文件夹」takes. Hand-picked files of any type stay.
fn expand_paths(lib: &str, conv_id: i64, raw: &[String]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut announced = false;
    for p in raw.iter().map(PathBuf::from) {
        if p.is_file() {
            out.push(p);
        } else if p.is_dir() {
            if !announced {
                // A big folder takes a while to list: show「正在查找文件」.
                announced = true;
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
            }
            out.extend(services::folder_scanner::enumerate_media(&p));
        }
    }
    let mut seen = std::collections::HashSet::new();
    out.retain(|p| seen.insert(p.clone()));
    out
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathInfo {
    /// `folder`, `image`, `video`, `audio`, `other`; `missing` if gone.
    pub kind: &'static str,
}

/// What is being dragged in, for the drop overlay: one stat per path.
#[tauri::command]
pub fn inspect_paths(paths: Vec<String>) -> Vec<PathInfo> {
    paths
        .iter()
        .map(|raw| {
            let p = Path::new(raw);
            let kind = match std::fs::metadata(p) {
                Ok(m) if m.is_dir() => "folder",
                Ok(_) => classify(p),
                Err(_) => "missing",
            };
            PathInfo { kind }
        })
        .collect()
}

/// Files copied in Explorer (Ctrl+C), for pasting into a conversation.
#[tauri::command]
pub fn clipboard_files() -> Vec<String> {
    services::clipboard::files()
}

/// Insert a media file into the DB and (optionally) attach a message to a
/// conversation. Used by manual uploads, bulk-from-folder, and the watcher.
///
/// `allow_message_dup`:
///   - `true`  → always create a new `messages` row (manual upload semantics)
///   - `false` → only create a message if no existing message in this conv
///               already references the same media (folder scan / watcher)
///
/// `file_time`:
///   - `false` → the message is dated now (composer "I'm sending this right now")
///   - `true`  → the message is dated when the file was taken, else its mtime
///               (folder scans / watcher — a mirror of a collection, ADR-053)
///
/// Returns `None` when the file was an exact duplicate skipped by the dedup
/// path; `Some` when a fresh message was created.
pub(crate) fn ingest_one(
    lib: &str,
    conv_id: i64,
    path: &Path,
    allow_message_dup: bool,
    file_time: bool,
) -> AppResult<Option<ImportedMessage>> {
    let resolved = services::volume_resolver::resolve(path).map_err(AppError::InvalidArg)?;

    let metadata = std::fs::metadata(path)?;
    let size_bytes = metadata.len() as i64;
    let mtime = mtime_ms(&metadata);
    let blake3 = services::hasher::blake3_file(path)?;
    let kind = classify(path);
    // Best-effort GPS + capture time. Done before the DB transaction since
    // it's pure file I/O and must not hold the DB lock.
    let meta = services::exif::read_meta(path, kind);
    let (lat, lon) = (meta.geo.map(|g| g.0), meta.geo.map(|g| g.1));
    let (taken_at, taken_offset) = (meta.taken.map(|t| t.at), meta.taken.map(|t| t.offset));
    let created_at = if file_time { taken_at.unwrap_or(mtime) } else { now_ms() };

    let result = db::with_lib(lib, |conn| -> AppResult<Option<(i64, i64)>> {
        let volume_id =
            super::conversations::ensure_volume(conn, &resolved.platform_id, &resolved.label, &resolved.mount_point)?;
        let existing: Option<i64> = conn
            .query_row(
                "SELECT id FROM media WHERE volume_id = ?1 AND relpath = ?2",
                params![volume_id, resolved.relpath],
                |r| r.get(0),
            )
            .optional()?;
        let media_id = if let Some(id) = existing {
            // Re-reading metadata on re-import keeps it current if the file
            // was edited (e.g. GPS stripped). meta_scanned is set so the
            // backfill pass skips this row.
            conn.execute(
                "UPDATE media SET thumb_scanned = CASE WHEN blake3 = ?3 THEN thumb_scanned ELSE 0 END,
                    size_bytes = ?1, mtime = ?2, blake3 = ?3, state = 'live',
                    lat = ?4, lon = ?5, taken_at = ?6, taken_offset = ?7, meta_scanned = 1
                 WHERE id = ?8",
                params![size_bytes, mtime, blake3, lat, lon, taken_at, taken_offset, id],
            )?;
            conn.execute(
                "DELETE FROM broken_pointers WHERE media_id = ?1",
                params![id],
            )?;
            id
        } else {
            conn.execute(
                "INSERT INTO media
                    (volume_id, relpath, size_bytes, mtime, blake3, kind, state,
                     lat, lon, taken_at, taken_offset, meta_scanned)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'live', ?7, ?8, ?9, ?10, 1)",
                params![
                    volume_id,
                    resolved.relpath,
                    size_bytes,
                    mtime,
                    blake3,
                    kind,
                    lat,
                    lon,
                    taken_at,
                    taken_offset
                ],
            )?;
            conn.last_insert_rowid()
        };

        if !allow_message_dup {
            let already: Option<i64> = conn
                .query_row(
                    "SELECT id FROM messages WHERE conv_id = ?1 AND media_id = ?2 LIMIT 1",
                    params![conv_id, media_id],
                    |r| r.get(0),
                )
                .optional()?;
            if already.is_some() {
                return Ok(None);
            }
        }

        // The user's own time for the file wins over what it says (ADR-065).
        let created_at = if file_time {
            conn.query_row("SELECT set_at FROM media WHERE id = ?1", params![media_id], |r| r.get::<_, Option<i64>>(0))?
                .unwrap_or(created_at)
        } else {
            created_at
        };
        conn.execute(
            // No caption: it's the user's to write (the file name shows meanwhile).
            "INSERT INTO messages (conv_id, media_id, caption, play_count, created_at)
             VALUES (?1, ?2, NULL, 0, ?3)",
            params![conv_id, media_id, created_at],
        )?;
        let msg_id = conn.last_insert_rowid();
        Ok(Some((media_id, msg_id)))
    })?;

    let Some((media_id, message_id)) = result else {
        return Ok(None);
    };

    Ok(Some(ImportedMessage {
        message_id,
        media_id,
    }))
}
