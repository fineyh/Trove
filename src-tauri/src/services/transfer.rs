//! Move a conversation from one library to another (ADR-038 §5).
//!
//! Copy first, delete second: rows are written to the target in one
//! transaction, and only after that commits is the source deleted (another
//! transaction). A crash in between leaves a duplicate, never a loss. The
//! source has `secure_delete` on, so its freed pages are zeroed.

use crate::{db, AppError, AppResult};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;

struct ConvRow {
    name: String,
    avatar_path: Option<String>,
    avatar_data: Option<Vec<u8>>,
    avatar_mime: Option<String>,
    kind: String,
    source_volume_id: Option<i64>,
    source_relpath: Option<String>,
    pinned: i64,
    created_at: i64,
    updated_at: i64,
}

struct VolumeRow {
    platform_id: String,
    label: Option<String>,
    last_mount: Option<String>,
    online: i64,
    created_at: i64,
}

struct MediaRow {
    id: i64,
    volume_id: i64,
    relpath: String,
    size_bytes: i64,
    mtime: i64,
    blake3: String,
    kind: String,
    width: Option<i64>,
    height: Option<i64>,
    duration_ms: Option<i64>,
    state: String,
    lat: Option<f64>,
    lon: Option<f64>,
    meta_scanned: i64,
    thumb_scanned: i64,
    taken_at: Option<i64>,
    taken_offset: Option<i64>,
    /// Set by the user (ADR-065): time and offset.
    set_time: Option<(i64, i64)>,
    /// Audio waveform (ADR-058). `thumb_scanned` says it is done, so it must
    /// travel with it or the new library never makes it again.
    peaks: Option<Vec<u8>>,
    /// Favorite and tags are the file's (ADR-063); they go where it goes.
    favorited_at: Option<i64>,
    tags: Vec<(String, i64)>,
}

struct MsgRow {
    id: i64,
    media_id: Option<i64>,
    caption: Option<String>,
    play_count: i64,
    created_at: i64,
}

struct Snapshot {
    conv: ConvRow,
    volumes: HashMap<i64, VolumeRow>,
    media: Vec<MediaRow>,
    thumbs: Vec<(i64, Vec<u8>, String, i64, i64, i64)>,
    broken: Vec<(i64, i64, Option<i64>, Option<String>)>,
    messages: Vec<MsgRow>,
    views: Vec<ViewRow>,
}

/// Viewing history of the conversation (ADR-054); it moves with it.
struct ViewRow {
    message_id: Option<i64>,
    media_id: Option<i64>,
    kind: String,
    surface: String,
    started_at: i64,
    tz_offset: i64,
    watch_ms: i64,
    covered_ms: Option<i64>,
    last_pos_ms: Option<i64>,
    duration_ms: Option<i64>,
    counted: i64,
    spans: Vec<(i64, i64)>,
}

fn read(c: &Connection, conv_id: i64) -> AppResult<Snapshot> {
    let conv = c
        .query_row(
            "SELECT name, avatar_path, kind, source_volume_id, source_relpath, pinned, created_at, updated_at,
                    avatar_data, avatar_mime
             FROM conversations WHERE id = ?1",
            [conv_id],
            |r| {
                Ok(ConvRow {
                    name: r.get(0)?,
                    avatar_path: r.get(1)?,
                    kind: r.get(2)?,
                    source_volume_id: r.get(3)?,
                    source_relpath: r.get(4)?,
                    pinned: r.get(5)?,
                    created_at: r.get(6)?,
                    updated_at: r.get(7)?,
                    avatar_data: r.get(8)?,
                    avatar_mime: r.get(9)?,
                })
            },
        )
        .optional()?
        .ok_or_else(|| AppError::NotFound(format!("conversation #{conv_id}")))?;

    let messages = c
        .prepare("SELECT id, media_id, caption, play_count, created_at FROM messages WHERE conv_id = ?1 ORDER BY id")?
        .query_map([conv_id], |r| {
            Ok(MsgRow {
                id: r.get(0)?,
                media_id: r.get(1)?,
                caption: r.get(2)?,
                play_count: r.get(3)?,
                created_at: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let media = c
        .prepare(
            "SELECT id, volume_id, relpath, size_bytes, mtime, blake3, kind, width, height, duration_ms,
                    state, lat, lon, meta_scanned, thumb_scanned, taken_at, taken_offset, peaks, favorited_at,
                    set_at, set_offset
             FROM media WHERE id IN (SELECT media_id FROM messages WHERE conv_id = ?1)",
        )?
        .query_map([conv_id], |r| {
            Ok(MediaRow {
                id: r.get(0)?,
                volume_id: r.get(1)?,
                relpath: r.get(2)?,
                size_bytes: r.get(3)?,
                mtime: r.get(4)?,
                blake3: r.get(5)?,
                kind: r.get(6)?,
                width: r.get(7)?,
                height: r.get(8)?,
                duration_ms: r.get(9)?,
                state: r.get(10)?,
                lat: r.get(11)?,
                lon: r.get(12)?,
                meta_scanned: r.get(13)?,
                thumb_scanned: r.get(14)?,
                taken_at: r.get(15)?,
                taken_offset: r.get(16)?,
                peaks: r.get(17)?,
                favorited_at: r.get(18)?,
                set_time: r.get::<_, Option<i64>>(19)?.zip(r.get(20)?),
                tags: Vec::new(),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut media = media;
    {
        let mut tags = c.prepare(
            "SELECT t.name, mt.created_at FROM media_tags mt JOIN tags t ON t.id = mt.tag_id
             WHERE mt.media_id = ?1 ORDER BY mt.created_at, t.id",
        )?;
        for m in &mut media {
            m.tags = tags
                .query_map([m.id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?;
        }
    }

    let thumbs = c
        .prepare(
            "SELECT media_id, data, mime, width, height, created_at FROM thumbs
             WHERE media_id IN (SELECT media_id FROM messages WHERE conv_id = ?1)",
        )?
        .query_map([conv_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let broken = c
        .prepare(
            "SELECT media_id, detected_at, last_known_volume, last_known_relpath FROM broken_pointers
             WHERE media_id IN (SELECT media_id FROM messages WHERE conv_id = ?1)",
        )?
        .query_map([conv_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut vol_ids: Vec<i64> = media.iter().map(|m| m.volume_id).collect();
    vol_ids.extend(conv.source_volume_id);
    vol_ids.extend(broken.iter().filter_map(|b| b.2));
    vol_ids.sort_unstable();
    vol_ids.dedup();
    let mut volumes = HashMap::new();
    for vid in vol_ids {
        if let Some(v) = c
            .query_row(
                "SELECT platform_id, label, last_mount, online, created_at FROM volumes WHERE id = ?1",
                [vid],
                |r| {
                    Ok(VolumeRow {
                        platform_id: r.get(0)?,
                        label: r.get(1)?,
                        last_mount: r.get(2)?,
                        online: r.get(3)?,
                        created_at: r.get(4)?,
                    })
                },
            )
            .optional()?
        {
            volumes.insert(vid, v);
        }
    }
    let mut views = c
        .prepare(
            "SELECT id, message_id, media_id, kind, surface, started_at, tz_offset, watch_ms,
                    covered_ms, last_pos_ms, duration_ms, counted
             FROM views WHERE conv_id = ?1 ORDER BY id",
        )?
        .query_map([conv_id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                ViewRow {
                    message_id: r.get(1)?,
                    media_id: r.get(2)?,
                    kind: r.get(3)?,
                    surface: r.get(4)?,
                    started_at: r.get(5)?,
                    tz_offset: r.get(6)?,
                    watch_ms: r.get(7)?,
                    covered_ms: r.get(8)?,
                    last_pos_ms: r.get(9)?,
                    duration_ms: r.get(10)?,
                    counted: r.get(11)?,
                    spans: Vec::new(),
                },
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut spans_stmt = c.prepare("SELECT start_at, end_at FROM view_spans WHERE view_id = ?1")?;
    for (id, v) in &mut views {
        v.spans = spans_stmt
            .query_map([*id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
    }
    let views = views.into_iter().map(|(_, v)| v).collect();

    Ok(Snapshot { conv, volumes, media, thumbs, broken, messages, views })
}

fn write(c: &Connection, s: &Snapshot) -> AppResult<i64> {
    let tx = c.unchecked_transaction()?;
    // Volumes are matched by platform id, since the target may know them.
    let mut vmap: HashMap<i64, i64> = HashMap::new();
    for (old, v) in &s.volumes {
        let existing: Option<i64> = tx
            .query_row("SELECT id FROM volumes WHERE platform_id = ?1", [&v.platform_id], |r| r.get(0))
            .optional()?;
        let id = match existing {
            Some(id) => id,
            None => {
                tx.execute(
                    "INSERT INTO volumes (platform_id, label, last_mount, online, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![v.platform_id, v.label, v.last_mount, v.online, v.created_at],
                )?;
                tx.last_insert_rowid()
            }
        };
        vmap.insert(*old, id);
    }
    // Media are matched by (volume, relpath): the same file may already be
    // in the target library through another conversation.
    let mut mmap: HashMap<i64, i64> = HashMap::new();
    for m in &s.media {
        let vid = vmap[&m.volume_id];
        let existing: Option<i64> = tx
            .query_row(
                "SELECT id FROM media WHERE volume_id = ?1 AND relpath = ?2",
                params![vid, m.relpath],
                |r| r.get(0),
            )
            .optional()?;
        let id = match existing {
            Some(id) => id,
            None => {
                tx.execute(
                    "INSERT INTO media (volume_id, relpath, size_bytes, mtime, blake3, kind, width, height,
                        duration_ms, state, lat, lon, meta_scanned, thumb_scanned, taken_at, taken_offset, peaks)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
                    params![
                        vid, m.relpath, m.size_bytes, m.mtime, m.blake3, m.kind, m.width, m.height,
                        m.duration_ms, m.state, m.lat, m.lon, m.meta_scanned, m.thumb_scanned,
                        m.taken_at, m.taken_offset, m.peaks
                    ],
                )?;
                tx.last_insert_rowid()
            }
        };
        mmap.insert(m.id, id);
        // The file may already be there through another conversation: merge.
        if let Some(at) = m.favorited_at {
            tx.execute(
                "UPDATE media SET favorited_at = COALESCE(favorited_at, ?1) WHERE id = ?2",
                params![at, id],
            )?;
        }
        if let Some((at, offset)) = m.set_time {
            tx.execute(
                "UPDATE media SET set_at = ?1, set_offset = ?2 WHERE id = ?3 AND set_at IS NULL",
                params![at, offset, id],
            )?;
        }
        for (name, at) in &m.tags {
            tx.execute(
                "INSERT OR IGNORE INTO tags (name, created_at) VALUES (?1, ?2)",
                params![name, at],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO media_tags (media_id, tag_id, created_at)
                 SELECT ?1, id, ?3 FROM tags WHERE name = ?2",
                params![id, name, at],
            )?;
        }
    }
    for (mid, data, mime, w, h, at) in &s.thumbs {
        tx.execute(
            "INSERT OR IGNORE INTO thumbs (media_id, data, mime, width, height, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![mmap[mid], data, mime, w, h, at],
        )?;
    }
    for (mid, at, vol, rel) in &s.broken {
        tx.execute(
            "INSERT OR IGNORE INTO broken_pointers (media_id, detected_at, last_known_volume, last_known_relpath)
             VALUES (?1, ?2, ?3, ?4)",
            params![mmap[mid], at, vol.and_then(|v| vmap.get(&v).copied()), rel],
        )?;
    }
    let avatar = match &s.conv.avatar_path {
        Some(a) if a.starts_with("media:") => a[6..]
            .parse::<i64>()
            .ok()
            .and_then(|old| mmap.get(&old))
            .map(|new| format!("media:{new}")),
        other => other.clone(),
    };
    tx.execute(
        "INSERT INTO conversations (name, avatar_path, kind, source_volume_id, source_relpath, pinned, archived,
                                    created_at, updated_at, avatar_data, avatar_mime)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?10)",
        params![
            s.conv.name,
            avatar,
            s.conv.kind,
            s.conv.source_volume_id.and_then(|v| vmap.get(&v).copied()),
            s.conv.source_relpath,
            s.conv.pinned,
            s.conv.created_at,
            s.conv.updated_at,
            s.conv.avatar_data,
            s.conv.avatar_mime
        ],
    )?;
    let conv_id = tx.last_insert_rowid();
    let mut msgmap: HashMap<i64, i64> = HashMap::new();
    for m in &s.messages {
        tx.execute(
            "INSERT INTO messages (conv_id, media_id, caption, play_count, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![conv_id, m.media_id.map(|x| mmap[&x]), m.caption, m.play_count, m.created_at],
        )?;
        msgmap.insert(m.id, tx.last_insert_rowid());
    }
    for v in &s.views {
        // A message deleted since keeps its time without a name, as at home.
        tx.execute(
            "INSERT INTO views (message_id, media_id, conv_id, kind, surface, started_at, tz_offset,
                                watch_ms, covered_ms, last_pos_ms, duration_ms, counted)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                v.message_id.and_then(|x| msgmap.get(&x).copied()),
                v.media_id.and_then(|x| mmap.get(&x).copied()),
                conv_id,
                v.kind,
                v.surface,
                v.started_at,
                v.tz_offset,
                v.watch_ms,
                v.covered_ms,
                v.last_pos_ms,
                v.duration_ms,
                v.counted
            ],
        )?;
        let view_id = tx.last_insert_rowid();
        for (start, end) in &v.spans {
            tx.execute(
                "INSERT INTO view_spans (view_id, start_at, end_at) VALUES (?1, ?2, ?3)",
                params![view_id, start, end],
            )?;
        }
    }
    tx.commit()?;
    Ok(conv_id)
}

fn delete_source(c: &Connection, conv_id: i64) -> AppResult<()> {
    let tx = c.unchecked_transaction()?;
    let media: Vec<i64> = tx
        .prepare("SELECT DISTINCT media_id FROM messages WHERE conv_id = ?1 AND media_id IS NOT NULL")?
        .query_map([conv_id], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // Its viewing history went along; don't leave a nameless copy here.
    tx.execute(
        "DELETE FROM view_spans WHERE view_id IN (SELECT id FROM views WHERE conv_id = ?1)",
        [conv_id],
    )?;
    tx.execute("DELETE FROM views WHERE conv_id = ?1", [conv_id])?;
    tx.execute("DELETE FROM conversations WHERE id = ?1", [conv_id])?;
    for mid in media {
        tx.execute(
            "DELETE FROM media WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM messages WHERE media_id = ?1)",
            [mid],
        )?;
    }
    crate::services::volume_monitor::prune_unused(&tx)?;
    tx.commit()?;
    Ok(())
}

/// Returns the conversation's id in the target library.
pub fn move_conversation(from: &str, conv_id: i64, to: &str) -> AppResult<i64> {
    if from == to {
        return Err(AppError::InvalidArg("会话已在此空间中".into()));
    }
    if !db::is_open(to) {
        return Err(AppError::Locked(to.to_string()));
    }
    crate::services::file_watcher::stop(from, conv_id);
    let snap = db::with_lib(from, |c| read(c, conv_id))?;
    let new_id = db::with_lib(to, |c| write(c, &snap))?;
    db::with_lib(from, |c| delete_source(c, conv_id))?;
    if snap.conv.kind == "folder_watch" {
        crate::services::volume_monitor::try_start_watcher(to, new_id);
    }
    Ok(new_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lib() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        crate::db::run_migrations_for_test(&c);
        c.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        c
    }

    #[test]
    fn moves_rows_and_leaves_no_orphans() {
        let a = lib();
        let b = lib();
        a.execute_batch(
            "INSERT INTO volumes (id, platform_id, label, online, created_at) VALUES (1, 'v', 'D', 1, 0);
             INSERT INTO conversations (id, name, kind, avatar_path, created_at, updated_at) VALUES (1, 'x', 'manual', 'media:5', 0, 0);
             INSERT INTO conversations (id, name, kind, avatar_path, avatar_data, avatar_mime, created_at, updated_at)
               VALUES (2, 'y', 'manual', 'blob', x'0102', 'image/webp', 0, 0);
             INSERT INTO media (id, volume_id, relpath, size_bytes, mtime, blake3, kind) VALUES (5, 1, 'a.jpg', 1, 0, 'h', 'image');
             INSERT INTO media (id, volume_id, relpath, size_bytes, mtime, blake3, kind) VALUES (6, 1, 'b.jpg', 1, 0, 'h2', 'image');
             INSERT INTO thumbs (media_id, data, mime, width, height, created_at) VALUES (5, x'00', 'image/webp', 1, 1, 0);
             INSERT INTO messages (conv_id, media_id, caption, created_at) VALUES (1, 5, 'a', 1), (1, NULL, 'hi', 2);
             INSERT INTO messages (conv_id, media_id, caption, created_at) VALUES (1, 6, 'b', 3), (2, 6, 'b', 3);
             INSERT INTO views (id, message_id, media_id, conv_id, kind, surface, started_at, tz_offset, watch_ms, counted)
               VALUES (1, 1, 5, 1, 'image', 'viewer', 100, 480, 2000, 1),
                      (2, 4, 6, 2, 'image', 'viewer', 100, 480, 1000, 1);
             INSERT INTO view_spans (view_id, start_at, end_at) VALUES (1, 100, 2100), (2, 100, 1100);",
        )
        .unwrap();
        let snap = read(&a, 1).unwrap();
        let new_id = write(&b, &snap).unwrap();
        delete_source(&a, 1).unwrap();

        let n: i64 = b.query_row("SELECT COUNT(*) FROM messages WHERE conv_id = ?1", [new_id], |r| r.get(0)).unwrap();
        assert_eq!(n, 3);
        let thumbs: i64 = b.query_row("SELECT COUNT(*) FROM thumbs", [], |r| r.get(0)).unwrap();
        assert_eq!(thumbs, 1);
        let avatar: String = b.query_row("SELECT avatar_path FROM conversations", [], |r| r.get(0)).unwrap();
        let mid: i64 = b.query_row("SELECT id FROM media WHERE relpath = 'a.jpg'", [], |r| r.get(0)).unwrap();
        assert_eq!(avatar, format!("media:{mid}"));

        // A picture stored in the library moves with its conversation.
        let other = write(&b, &read(&a, 2).unwrap()).unwrap();
        let stored: (String, Vec<u8>, String) = b
            .query_row(
                "SELECT avatar_path, avatar_data, avatar_mime FROM conversations WHERE id = ?1",
                [other],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(stored, ("blob".to_string(), vec![1, 2], "image/webp".to_string()));

        // Source: conv 1 gone, media 5 gone (with its thumb), media 6 kept for conv 2.
        let left: Vec<i64> = a.prepare("SELECT id FROM media ORDER BY id").unwrap()
            .query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect();
        assert_eq!(left, vec![6]);
        let t: i64 = a.query_row("SELECT COUNT(*) FROM thumbs", [], |r| r.get(0)).unwrap();
        assert_eq!(t, 0);

        // Viewing history moved with conv 1 and points at the new rows.
        let (vm, vmed, spans): (i64, i64, i64) = b
            .query_row(
                "SELECT v.message_id, v.media_id, (SELECT COUNT(*) FROM view_spans WHERE view_id = v.id)
                 FROM views v WHERE v.conv_id = ?1",
                [new_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        let cap: String = b.query_row("SELECT caption FROM messages WHERE id = ?1", [vm], |r| r.get(0)).unwrap();
        assert_eq!((cap.as_str(), vmed, spans), ("a", mid, 1));
        let left: Vec<i64> = a.prepare("SELECT id FROM views").unwrap()
            .query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect();
        assert_eq!(left, vec![2]);
        let s: i64 = a.query_row("SELECT COUNT(*) FROM view_spans", [], |r| r.get(0)).unwrap();
        assert_eq!(s, 1);
    }

    #[test]
    fn audio_waveform_moves_with_it() {
        let a = lib();
        let b = lib();
        a.execute_batch(
            "INSERT INTO volumes (id, platform_id, label, online, created_at) VALUES (1, 'v', 'D', 1, 0);
             INSERT INTO conversations (id, name, kind, created_at, updated_at) VALUES (1, 'x', 'manual', 0, 0);
             INSERT INTO media (id, volume_id, relpath, size_bytes, mtime, blake3, kind, duration_ms, thumb_scanned, peaks)
               VALUES (1, 1, 'a.m4a', 1, 0, 'h', 'audio', 5000, 1, x'0a14ff');
             INSERT INTO messages (conv_id, media_id, caption, created_at) VALUES (1, 1, 'a', 1);",
        )
        .unwrap();
        write(&b, &read(&a, 1).unwrap()).unwrap();
        let (peaks, scanned): (Vec<u8>, i64) = b
            .query_row("SELECT peaks, thumb_scanned FROM media", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((peaks, scanned), (vec![10, 20, 255], 1));
    }

    #[test]
    fn favorites_and_tags_move_and_merge() {
        let a = lib();
        let b = lib();
        let seed = "INSERT INTO volumes (id, platform_id, label, online, created_at) VALUES (1, 'v', 'D', 1, 0);
             INSERT INTO conversations (id, name, kind, created_at, updated_at) VALUES (1, 'x', 'manual', 0, 0);
             INSERT INTO media (id, volume_id, relpath, size_bytes, mtime, blake3, kind) VALUES (1, 1, 'a.jpg', 1, 0, 'h', 'image');
             INSERT INTO messages (conv_id, media_id, created_at) VALUES (1, 1, 1);";
        a.execute_batch(seed).unwrap();
        b.execute_batch(seed).unwrap();
        a.execute_batch(
            "UPDATE media SET favorited_at = 42, set_at = 77, set_offset = 480;
             INSERT INTO tags (id, name, created_at) VALUES (1, 'Sea', 5), (2, 'cat', 6);
             INSERT INTO media_tags VALUES (1, 1, 5), (1, 2, 6);",
        )
        .unwrap();
        // The target already has the same file, tagged 'sea' in other case.
        b.execute_batch(
            "INSERT INTO tags (id, name, created_at) VALUES (7, 'sea', 1);
             INSERT INTO media_tags VALUES (1, 7, 1);",
        )
        .unwrap();
        write(&b, &read(&a, 1).unwrap()).unwrap();
        let fav: Option<i64> = b.query_row("SELECT favorited_at FROM media", [], |r| r.get(0)).unwrap();
        assert_eq!(fav, Some(42));
        let set: (i64, i64) = b.query_row("SELECT set_at, set_offset FROM media", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(set, (77, 480));
        let names: Vec<String> = b
            .prepare("SELECT t.name FROM media_tags mt JOIN tags t ON t.id = mt.tag_id ORDER BY t.name")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(names, vec!["cat", "sea"]);
    }
}
