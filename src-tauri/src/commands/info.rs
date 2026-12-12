//! The info panel's facts that don't travel with every message row
//! (ADR-062): the position itself, what the camera recorded, and the times
//! the file carries. Setting a time of one's own is here too (ADR-065).

use super::media::mtime_ms;
use crate::{db, events, services::exif::Camera, AppError, AppResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDetails {
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    /// As displayed. Written when the thumbnail is made, which may be after
    /// the message rows the panel was opened from were loaded.
    pub width: Option<i64>,
    pub height: Option<i64>,
    /// Images only, and only while the file is reachable: read from the file
    /// each time the panel asks, not stored.
    pub camera: Option<Camera>,
    /// The user gave it a time; `file_taken_at` is what the file says.
    pub time_set: bool,
    pub file_taken_at: Option<i64>,
    pub file_taken_offset: Option<i32>,
    /// The two times the system's file properties show. Modified falls back
    /// to what was stored at import while the file is unreachable.
    pub file_modified_at: i64,
    pub file_created_at: Option<i64>,
}

#[tauri::command]
pub async fn media_details(lib: String, media_id: i64) -> AppResult<MediaDetails> {
    super::run_blocking(move || {
        let row = db::with_lib(&lib, |conn| {
            let row: Option<(MediaDetails, String)> = conn
                .query_row(
                    "SELECT lat, lon, width, height, set_at IS NOT NULL, taken_at, taken_offset, mtime, kind
                     FROM media WHERE id = ?1",
                    params![media_id],
                    |r| {
                        let d = MediaDetails {
                            lat: r.get(0)?,
                            lon: r.get(1)?,
                            width: r.get(2)?,
                            height: r.get(3)?,
                            camera: None,
                            time_set: r.get(4)?,
                            file_taken_at: r.get(5)?,
                            file_taken_offset: r.get(6)?,
                            file_modified_at: r.get(7)?,
                            file_created_at: None,
                        };
                        Ok((d, r.get(8)?))
                    },
                )
                .optional()?;
            let path = super::messages::media_abs_path(conn, media_id)?;
            Ok(row.map(|(d, kind)| (d, kind, path)))
        })?;
        let Some((mut details, kind, path)) = row else {
            return Err(AppError::NotFound(format!("media #{media_id}")));
        };
        // Outside the library lock: a slow disk mustn't hold up everything else.
        if let Some((path, meta)) = path.and_then(|p| std::fs::metadata(&p).ok().map(|m| (p, m))) {
            details.file_modified_at = mtime_ms(&meta);
            details.file_created_at = meta
                .created()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64);
            if kind == "image" {
                details.camera = crate::services::exif::read_camera(&path);
            }
        }
        Ok(details)
    })
    .await
}

/// 1900-01-01: a scan of an old print is the oldest thing anyone will date.
const EARLIEST_MS: i64 = -2_208_988_800_000;

/// Give a file a time of the user's own, or (`None`) go back to the file's.
#[tauri::command]
pub fn set_media_time(lib: String, media_id: i64, at: Option<i64>, offset: Option<i32>) -> AppResult<()> {
    let time = match at {
        None => None,
        Some(at) => {
            let offset = offset.unwrap_or(0);
            // A day of slack: it may already be tomorrow where it was taken.
            let latest = chrono::Utc::now().timestamp_millis() + 86_400_000;
            if !(EARLIEST_MS..=latest).contains(&at) || offset.abs() > 14 * 60 {
                return Err(AppError::InvalidArg("时间超出范围".into()));
            }
            Some((at, offset))
        }
    };
    let convs = db::with_lib(&lib, |conn| set_time(conn, media_id, time))?;
    for conv_id in convs {
        events::emit_conv_changed(events::ConvChanged {
            lib: lib.clone(),
            conv_id,
            added: 0,
            broken: 0,
            renamed: 0,
        });
    }
    Ok(())
}

/// Returns the conversations showing the file. Messages dated by it move
/// along: all in a synced folder, elsewhere those still at its old time. One
/// sent "now" keeps its place in the chat (ADR-053).
fn set_time(conn: &Connection, media_id: i64, time: Option<(i64, i32)>) -> AppResult<Vec<i64>> {
    const EFFECTIVE: &str = "SELECT COALESCE(set_at, taken_at, mtime) FROM media WHERE id = ?1";
    let tx = conn.unchecked_transaction()?;
    let before: i64 = tx
        .query_row(EFFECTIVE, [media_id], |r| r.get(0))
        .optional()?
        .ok_or_else(|| AppError::NotFound(format!("media #{media_id}")))?;
    tx.execute(
        "UPDATE media SET set_at = ?1, set_offset = ?2 WHERE id = ?3",
        params![time.map(|t| t.0), time.map(|t| t.1), media_id],
    )?;
    let after: i64 = tx.query_row(EFFECTIVE, [media_id], |r| r.get(0))?;
    tx.execute(
        "UPDATE messages SET created_at = ?1
         WHERE media_id = ?2
           AND (created_at = ?3
                OR conv_id IN (SELECT id FROM conversations WHERE kind = 'folder_watch'))",
        params![after, media_id, before],
    )?;
    let convs = tx
        .prepare("SELECT DISTINCT conv_id FROM messages WHERE media_id = ?1")?
        .query_map([media_id], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    tx.commit()?;
    Ok(convs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_set_time_moves_dated_messages_and_goes_back() {
        let c = Connection::open_in_memory().unwrap();
        crate::db::run_migrations_for_test(&c);
        c.execute_batch(
            "INSERT INTO volumes (id, platform_id, created_at) VALUES (1, 'v', 0);
             INSERT INTO conversations (id, name, kind, created_at, updated_at) VALUES
               (1, '聊天', 'manual', 0, 0), (2, '同步', 'folder_watch', 0, 0);
             INSERT INTO media (id, volume_id, relpath, size_bytes, mtime, blake3, kind, taken_at, taken_offset)
               VALUES (1, 1, 'a.mp4', 1, 5000, 'h', 'video', 4000, 480),
                      (2, 1, 'b.mp4', 1, 6000, 'h2', 'video', NULL, NULL);
             -- sent now / made from a folder / synced / synced, no time of its own
             INSERT INTO messages (id, conv_id, media_id, created_at) VALUES
               (1, 1, 1, 9000), (2, 1, 1, 4000), (3, 2, 1, 4000), (4, 2, 2, 6000);",
        )
        .unwrap();
        let dates = || -> Vec<i64> {
            c.prepare("SELECT created_at FROM messages ORDER BY id")
                .unwrap()
                .query_map([], |r| r.get(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };
        assert_eq!(set_time(&c, 1, Some((7000, 480))).unwrap(), vec![1, 2]);
        set_time(&c, 2, Some((1000, 480))).unwrap();
        assert_eq!(dates(), vec![9000, 7000, 7000, 1000]);
        // Again, then back to what the file says.
        set_time(&c, 1, Some((8000, 540))).unwrap();
        assert_eq!(dates(), vec![9000, 8000, 8000, 1000]);
        set_time(&c, 1, None).unwrap();
        set_time(&c, 2, None).unwrap();
        assert_eq!(dates(), vec![9000, 4000, 4000, 6000]);
        assert!(set_time(&c, 99, None).is_err());
    }
}
