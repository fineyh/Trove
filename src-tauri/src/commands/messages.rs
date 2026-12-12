use crate::{db, services, AppError, AppResult};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaPayload {
    pub id: i64,
    pub kind: String,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub duration_ms: Option<i64>,
    pub size_bytes: i64,
    /// Lower-case extension, so the UI can pick a decoder (HEIC) without
    /// ever seeing the path. Paths stay in Rust: media reaches the WebView
    /// through `trove://` by id (ADR-037).
    pub ext: String,
    /// The file's name with its extension, no folders. What a media message
    /// is called when the user hasn't written a caption.
    pub name: String,
    /// "ok" | "offline" (volume not mounted) | "missing" (volume mounted,
    /// file gone) — ADR-035.
    pub status: String,
    pub has_thumb: bool,
    /// No thumbnail yet but one is still to be made: the UI waits for it
    /// instead of calling the item broken.
    pub thumb_pending: bool,
    /// Has a GPS position, so the UI can offer "show on map". The coordinates
    /// themselves only travel with the map's own query.
    pub has_geo: bool,
    /// Capture time, UTC ms, and the UTC offset (minutes) where it was taken.
    /// Shown as the clock time there (ADR-053). The user's, if they set one
    /// (ADR-065).
    pub taken_at: Option<i64>,
    pub taken_offset: Option<i32>,
    /// Audio: loudness bars, 0–255 (ADR-058). Absent until made.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peaks: Option<Vec<u8>>,
    /// A favorite (ADR-063). On the file, so every message of it agrees.
    pub favorite: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePayload {
    pub id: i64,
    pub conv_id: i64,
    pub caption: Option<String>,
    pub play_count: i64,
    pub created_at: i64,
    pub media: Option<MediaPayload>,
}

/// Columns every message query selects, in the order [`row_to_message`] reads.
pub(crate) const MESSAGE_COLUMNS: &str = "
    m.id, m.conv_id, m.caption, m.play_count, m.created_at,
    md.id, md.kind, md.width, md.height, md.duration_ms, md.size_bytes,
    md.relpath, md.state, COALESCE(v.online, 0),
    EXISTS (SELECT 1 FROM thumbs t WHERE t.media_id = md.id),
    md.kind IN ('image', 'video') AND md.lat IS NOT NULL AND md.lon IS NOT NULL,
    COALESCE(md.set_at, md.taken_at), COALESCE(md.set_offset, md.taken_offset), md.peaks,
    COALESCE(md.thumb_scanned, 0) = 0 AND md.kind IN ('image', 'video'),
    md.favorited_at IS NOT NULL";

pub(crate) const MESSAGE_FROM: &str = "
    FROM messages m
    LEFT JOIN media md ON md.id = m.media_id
    LEFT JOIN volumes v ON v.id = md.volume_id";

pub(crate) fn media_status(state: &str, online: bool) -> &'static str {
    if !online {
        "offline"
    } else if state == "broken" {
        "missing"
    } else {
        "ok"
    }
}

/// The last part of a stored relpath, whichever separator it was stored with.
pub(crate) fn file_name_of(relpath: &str) -> &str {
    relpath.rsplit(['/', '\\']).next().unwrap_or(relpath)
}

/// [file_name_of] in SQL, for queries that fall back to the file name where
/// a media message has no caption.
pub(crate) fn sql_file_name(col: &str) -> String {
    let p = format!("replace({col}, '\\', '/')");
    // rtrim strips the name's own characters, leaving the folders (up to the
    // last '/'); what's left after removing them is the name.
    format!("replace({p}, rtrim({p}, replace({p}, '/', '')), '')")
}

/// The file name without its extension: what imports used to store as the
/// caption (cleared in v11).
pub(crate) fn file_stem_of(relpath: &str) -> &str {
    let name = file_name_of(relpath);
    match name.rfind('.') {
        Some(i) if i > 0 => &name[..i],
        _ => name,
    }
}

pub(crate) fn ext_of(relpath: &str) -> String {
    std::path::Path::new(relpath)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

pub(crate) fn row_to_message(row: &rusqlite::Row) -> rusqlite::Result<MessagePayload> {
    let media_id: Option<i64> = row.get(5)?;
    let media = match media_id {
        Some(id) => {
            let relpath: String = row.get(11)?;
            let state: String = row.get(12)?;
            let online = row.get::<_, i64>(13)? != 0;
            Some(MediaPayload {
                id,
                kind: row.get(6)?,
                width: row.get(7)?,
                height: row.get(8)?,
                duration_ms: row.get(9)?,
                size_bytes: row.get(10)?,
                ext: ext_of(&relpath),
                name: file_name_of(&relpath).to_string(),
                status: media_status(&state, online).to_string(),
                has_thumb: row.get::<_, i64>(14)? != 0,
                has_geo: row.get::<_, i64>(15)? != 0,
                taken_at: row.get(16)?,
                taken_offset: row.get(17)?,
                peaks: row.get(18)?,
                thumb_pending: row.get::<_, Option<i64>>(19)?.unwrap_or(0) != 0,
                favorite: row.get::<_, Option<i64>>(20)?.unwrap_or(0) != 0,
            })
        }
        None => None,
    };
    Ok(MessagePayload {
        id: row.get(0)?,
        conv_id: row.get(1)?,
        caption: row.get(2)?,
        play_count: row.get(3)?,
        created_at: row.get(4)?,
        media,
    })
}

fn load_message_row(conn: &rusqlite::Connection, msg_id: i64) -> AppResult<MessagePayload> {
    let sql = format!("SELECT {MESSAGE_COLUMNS} {MESSAGE_FROM} WHERE m.id = ?1");
    Ok(conn.query_row(&sql, params![msg_id], row_to_message)?)
}

/// Cursor for paging *backwards* (toward older messages).
///
/// Composite on purpose: `created_at` is not monotonic with `id`, because
/// folder scans and the watcher store the file's time (see `ingest_one`), so
/// an older photo imported later gets a higher id. An id-only cursor would
/// skip or repeat rows around every such boundary.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageCursor {
    pub created_at: i64,
    pub id: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListMessagesArgs {
    pub conv_id: i64,
    /// Omit for the first page, which is the *newest* `limit` messages. To
    /// load more, pass the oldest message the UI currently holds.
    #[serde(default)]
    pub before: Option<MessageCursor>,
    /// Inclusive lower bound. Pass the oldest held message to re-fetch the
    /// span the UI already shows, after the watcher changed it (todo 2.5).
    #[serde(default)]
    pub from: Option<MessageCursor>,
    #[serde(default = "default_limit")]
    pub limit: i64,
}

fn default_limit() -> i64 {
    60
}

/// The paging query, newest-first, returning whole rows in one statement
/// (it used to fetch ids, then run one 4-table JOIN per id — todo 4.1).
///
/// Params: `?1` conv_id, `?2`/`?3` the cursor (created_at, id), `?4` limit,
/// `?5` hide-offline flag, `?6`/`?7` the inclusive lower bound (`i64::MIN`
/// when unbounded). The cursor comparison is a row-value `<` written
/// out longhand — `?2`/`?3` are `i64::MAX` on the first page, which no real
/// row can match, so one statement serves every page.
///
/// `media_only` narrows the page to messages that carry media: the sequence
/// the fullscreen viewer and the profile drawer's grid page over.
fn page_sql(media_only: bool) -> String {
    let mut sql = format!(
        "SELECT {MESSAGE_COLUMNS} {MESSAGE_FROM}
         WHERE m.conv_id = ?1
           AND (m.created_at < ?2 OR (m.created_at = ?2 AND m.id < ?3))
           AND (m.created_at > ?6 OR (m.created_at = ?6 AND m.id >= ?7))
           AND (?5 = 0 OR m.media_id IS NULL OR v.online = 1)"
    );
    if media_only {
        sql.push_str(" AND m.media_id IS NOT NULL");
    }
    sql.push_str(" ORDER BY m.created_at DESC, m.id DESC LIMIT ?4");
    sql
}

fn fetch_page(
    lib: &str,
    conv_id: i64,
    before: Option<&MessageCursor>,
    from: Option<&MessageCursor>,
    limit: i64,
    media_only: bool,
) -> AppResult<Vec<MessagePayload>> {
    let hide = super::conversations::hide_offline(lib)? as i64;
    let (cursor_ts, cursor_id) = before
        .map(|c| (c.created_at, c.id))
        .unwrap_or((i64::MAX, i64::MAX));
    let (from_ts, from_id) = from
        .map(|c| (c.created_at, c.id))
        .unwrap_or((i64::MIN, i64::MIN));
    db::with_lib(lib, |conn| {
        let mut stmt = conn.prepare(&page_sql(media_only))?;
        let mut rows: Vec<MessagePayload> = stmt
            .query_map(
                params![conv_id, cursor_ts, cursor_id, limit, hide, from_ts, from_id],
                row_to_message,
            )?
            .collect::<rusqlite::Result<_>>()?;
        rows.reverse();
        Ok(rows)
    })
}

/// One page of a conversation, oldest → newest, cut from the newest end.
#[tauri::command]
pub fn list_messages(lib: String, args: ListMessagesArgs) -> AppResult<Vec<MessagePayload>> {
    fetch_page(&lib, args.conv_id, args.before.as_ref(), args.from.as_ref(), args.limit, false)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListConvMediaArgs {
    pub conv_id: i64,
    #[serde(default)]
    pub before: Option<MessageCursor>,
    /// Re-fetch everything from here on, for a refresh in place.
    #[serde(default)]
    pub from: Option<MessageCursor>,
    #[serde(default = "default_media_limit")]
    pub limit: i64,
}

fn default_media_limit() -> i64 {
    80
}

/// One page of a conversation's media messages, oldest -> newest.
#[tauri::command]
pub fn list_conv_media(lib: String, args: ListConvMediaArgs) -> AppResult<Vec<MessagePayload>> {
    fetch_page(&lib, args.conv_id, args.before.as_ref(), args.from.as_ref(), args.limit, true)
}

/// Fetch specific messages (e.g. the ones an import just created).
#[tauri::command]
pub fn get_messages(lib: String, ids: Vec<i64>) -> AppResult<Vec<MessagePayload>> {
    db::with_lib(&lib, |conn| {
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Ok(m) = load_message_row(conn, id) {
                out.push(m);
            }
        }
        Ok(out)
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTextArgs {
    pub conv_id: i64,
    pub text: String,
}

#[tauri::command]
pub fn send_text(lib: String, args: SendTextArgs) -> AppResult<MessagePayload> {
    let text = args.text.trim().to_string();
    if text.is_empty() {
        return Err(AppError::InvalidArg("text is empty".into()));
    }
    let now = chrono::Utc::now().timestamp_millis();
    db::with_lib(&lib, |conn| {
        conn.execute(
            "INSERT INTO messages (conv_id, media_id, caption, play_count, created_at)
             VALUES (?1, NULL, ?2, 0, ?3)",
            params![args.conv_id, text, now],
        )?;
        let id = conn.last_insert_rowid();
        conn.execute(
            "UPDATE conversations SET updated_at = ?1 WHERE id = ?2",
            params![now, args.conv_id],
        )?;
        load_message_row(conn, id)
    })
}

/// The caption a media message carries: what the user wrote about it.
/// Blank clears it, and the file name shows in its place. A text message
/// *is* its caption, so it can't be emptied this way.
#[tauri::command]
pub fn set_caption(lib: String, message_id: i64, caption: String) -> AppResult<()> {
    let text = caption.trim();
    db::with_lib(&lib, |conn| {
        let has_media: Option<bool> = conn
            .query_row(
                "SELECT media_id IS NOT NULL FROM messages WHERE id = ?1",
                params![message_id],
                |r| r.get(0),
            )
            .optional()?;
        match has_media {
            None => return Err(AppError::NotFound(format!("message {message_id}"))),
            Some(false) if text.is_empty() => {
                return Err(AppError::InvalidArg("text is empty".into()))
            }
            _ => {}
        }
        conn.execute(
            "UPDATE messages SET caption = ?1 WHERE id = ?2",
            params![(!text.is_empty()).then_some(text), message_id],
        )?;
        Ok(())
    })
}

/// Resolve the on-disk absolute path of a media row from its volume's last
/// known mount. Stays in Rust; the WebView never sees it.
pub(crate) fn media_abs_path(
    conn: &rusqlite::Connection,
    media_id: i64,
) -> AppResult<Option<std::path::PathBuf>> {
    let row: Option<(Option<String>, String)> = conn
        .query_row(
            "SELECT v.last_mount, md.relpath
             FROM media md JOIN volumes v ON v.id = md.volume_id
             WHERE md.id = ?1",
            params![media_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(match row {
        Some((Some(mount), rel)) => Some(services::volume_resolver::absolute_for(
            std::path::Path::new(&mount),
            &rel,
        )),
        _ => None,
    })
}

#[tauri::command]
pub fn delete_message(lib: String, message_id: i64, delete_file: bool) -> AppResult<()> {
    db::with_lib(&lib, |conn| {
        let media_id: Option<i64> = conn
            .query_row(
                "SELECT media_id FROM messages WHERE id = ?1",
                params![message_id],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        conn.execute("DELETE FROM messages WHERE id = ?1", params![message_id])?;
        if let Some(mid) = media_id {
            let still_referenced: i64 = conn.query_row(
                "SELECT COUNT(*) FROM messages WHERE media_id = ?1",
                params![mid],
                |r| r.get(0),
            )?;
            if still_referenced == 0 {
                // Orphaned now. If asked, move the original to the recycle bin
                // first; an unreachable file just leaves the DB cleanup to run.
                if delete_file {
                    if let Some(path) = media_abs_path(conn, mid)? {
                        if path.exists() {
                            if let Err(e) = trash::delete(&path) {
                                log::warn!("trash::delete failed: {e}");
                            }
                        }
                    }
                }
                // CASCADE clears broken_pointers and thumbs.
                conn.execute("DELETE FROM media WHERE id = ?1", params![mid])?;
                crate::services::volume_monitor::prune_unused(conn)?;
            }
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::{page_sql, row_to_message};
    use rusqlite::{params, Connection};

    /// `created_at` deliberately does NOT follow `id`: ids 4 and 5 carry the
    /// two oldest timestamps, the way a folder scan writes mtimes after a
    /// conversation already has hand-added messages. Ids 2 and 3 share a
    /// timestamp, which is what forces the cursor to be a pair.
    fn fixture() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE volumes (id INTEGER PRIMARY KEY, online INTEGER NOT NULL);
             CREATE TABLE media (id INTEGER PRIMARY KEY, volume_id INTEGER, kind TEXT, width INTEGER,
                                 height INTEGER, duration_ms INTEGER, size_bytes INTEGER,
                                 relpath TEXT, state TEXT NOT NULL, lat REAL, lon REAL,
                                 taken_at INTEGER, taken_offset INTEGER, peaks BLOB,
                                 set_at INTEGER, set_offset INTEGER,
                                 thumb_scanned INTEGER NOT NULL DEFAULT 0, favorited_at INTEGER);
             CREATE TABLE thumbs (media_id INTEGER PRIMARY KEY);
             CREATE TABLE messages (
               id INTEGER PRIMARY KEY, conv_id INTEGER NOT NULL, media_id INTEGER,
               caption TEXT, play_count INTEGER DEFAULT 0, created_at INTEGER NOT NULL
             );
             INSERT INTO volumes VALUES (1, 0), (2, 1);
             INSERT INTO media VALUES (1, 1, 'image', NULL, NULL, NULL, 1, 'a.HEIC', 'live', 35.0, 135.7, 1556881200000, 540, NULL, NULL, NULL, 1, NULL);",
        )
        .unwrap();
        let rows = [
            (1i64, 500i64, None),
            (2, 300, None),
            (3, 300, None),
            (4, 100, None),
            (5, 200, Some(1i64)), // media on an offline volume
            (6, 700, None),
            (7, 900, None),
        ];
        for (id, ts, media) in rows {
            conn.execute(
                "INSERT INTO messages (id, conv_id, media_id, created_at) VALUES (?1, 1, ?2, ?3)",
                params![id, media, ts],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO messages (id, conv_id, media_id, created_at) VALUES (99, 2, NULL, 800)",
            [],
        )
        .unwrap();
        conn
    }

    fn page_opts(
        conn: &Connection,
        hide: bool,
        media_only: bool,
        cursor: Option<(i64, i64)>,
        limit: i64,
    ) -> Vec<i64> {
        page_window(conn, hide, media_only, cursor, None, limit)
    }

    fn page_window(
        conn: &Connection,
        hide: bool,
        media_only: bool,
        cursor: Option<(i64, i64)>,
        from: Option<(i64, i64)>,
        limit: i64,
    ) -> Vec<i64> {
        let (ts, id) = cursor.unwrap_or((i64::MAX, i64::MAX));
        let (fts, fid) = from.unwrap_or((i64::MIN, i64::MIN));
        let mut stmt = conn.prepare(&page_sql(media_only)).unwrap();
        let mut ids: Vec<i64> = stmt
            .query_map(params![1i64, ts, id, limit, hide as i64, fts, fid], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        ids.reverse();
        ids
    }

    fn page(conn: &Connection, hide: bool, cursor: Option<(i64, i64)>, limit: i64) -> Vec<i64> {
        page_opts(conn, hide, false, cursor, limit)
    }

    fn cursor_of(conn: &Connection, msg_id: i64) -> (i64, i64) {
        let ts: i64 = conn
            .query_row(
                "SELECT created_at FROM messages WHERE id = ?1",
                params![msg_id],
                |r| r.get(0),
            )
            .unwrap();
        (ts, msg_id)
    }

    #[test]
    fn first_page_is_the_newest_messages() {
        assert_eq!(page(&fixture(), false, None, 3), vec![1, 6, 7]);
    }

    #[test]
    fn walking_back_covers_every_row_exactly_once() {
        let conn = fixture();
        let mut seen: Vec<i64> = Vec::new();
        let mut cursor = None;
        loop {
            let got = page(&conn, false, cursor, 2);
            if got.is_empty() {
                break;
            }
            cursor = Some(cursor_of(&conn, got[0]));
            let mut next = got;
            next.extend(seen);
            seen = next;
        }
        assert_eq!(seen, vec![4, 5, 2, 3, 1, 6, 7]);
    }

    #[test]
    fn tied_timestamps_do_not_repeat_or_skip() {
        let conn = fixture();
        assert_eq!(page(&conn, false, Some((500, 1)), 1), vec![3]);
        assert_eq!(page(&conn, false, Some(cursor_of(&conn, 3)), 1), vec![2]);
    }

    #[test]
    fn hide_offline_drops_only_offline_media_rows() {
        assert_eq!(page(&fixture(), true, None, 10), vec![4, 2, 3, 1, 6, 7]);
    }

    #[test]
    fn missing_files_are_never_hidden() {
        let conn = fixture();
        conn.execute_batch(
            "INSERT INTO media VALUES (2, 2, 'image', NULL, NULL, NULL, 1, 'b.jpg', 'broken', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL);
             INSERT INTO messages (id, conv_id, media_id, created_at) VALUES (20, 1, 2, 950);",
        )
        .unwrap();
        assert!(page(&conn, true, None, 10).contains(&20));
    }

    #[test]
    fn from_bound_refetches_the_held_window() {
        let conn = fixture();
        // The UI holds 3..7; id 2 shares 3's timestamp but sits below the bound.
        let from = Some(cursor_of(&conn, 3));
        assert_eq!(page_window(&conn, false, false, None, from, 100), vec![3, 1, 6, 7]);
        // A file the watcher adds with an mtime inside the window shows up in place.
        conn.execute(
            "INSERT INTO messages (id, conv_id, media_id, created_at) VALUES (30, 1, NULL, 600)",
            [],
        )
        .unwrap();
        assert_eq!(page_window(&conn, false, false, None, from, 100), vec![3, 1, 30, 6, 7]);
    }

    #[test]
    fn file_names_from_either_separator() {
        use super::{file_name_of, file_stem_of};
        assert_eq!(file_name_of("2024/05/IMG_1.HEIC"), "IMG_1.HEIC");
        assert_eq!(file_name_of(r"2024\05\IMG_1.HEIC"), "IMG_1.HEIC");
        assert_eq!(file_stem_of("a/b.tar.gz"), "b.tar");
        assert_eq!(file_stem_of(".hidden"), ".hidden");
        assert_eq!(file_stem_of("noext"), "noext");
    }

    #[test]
    fn sql_file_name_matches_rust() {
        let conn = Connection::open_in_memory().unwrap();
        for p in ["2024/05/IMG_1.HEIC", r"a\b\c.jpg", "top.png", "a/aa/a.a"] {
            let got: String = conn
                .query_row(&format!("SELECT {}", super::sql_file_name("?1")), [p], |r| r.get(0))
                .unwrap();
            assert_eq!(got, super::file_name_of(p), "{p}");
        }
    }

    #[test]
    fn other_conversations_never_leak_in() {
        assert!(!page(&fixture(), false, None, 10).contains(&99));
    }

    #[test]
    fn media_only_keeps_just_the_media_rows() {
        let conn = fixture();
        assert_eq!(page_opts(&conn, false, true, None, 10), vec![5]);
        assert_eq!(page_opts(&conn, true, true, None, 10), Vec::<i64>::new());
    }

    #[test]
    fn rows_carry_status_and_extension_not_paths() {
        let conn = fixture();
        let mut stmt = conn.prepare(&page_sql(true)).unwrap();
        let msgs: Vec<_> = stmt
            .query_map(
                params![1i64, i64::MAX, i64::MAX, 10i64, 0i64, i64::MIN, i64::MIN],
                row_to_message,
            )
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        let m = msgs[0].media.as_ref().unwrap();
        assert_eq!(
            (m.status.as_str(), m.ext.as_str(), m.has_thumb),
            ("offline", "heic", false)
        );
        assert_eq!(m.name, "a.HEIC");
        // Whether it has a position travels with the row; the position doesn't.
        assert!(m.has_geo);
        assert_eq!((m.taken_at, m.taken_offset), (Some(1556881200000), Some(540)));
    }
}
