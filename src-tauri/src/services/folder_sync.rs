//! Bring a synced folder's conversation in line with what is on disk (ADR-064).
//!
//! The watcher only hears about changes made while Trove runs, and Windows
//! drops events when many land at once. This is the pass that doesn't depend
//! on events: list the folder, compare with the rows, read only the
//! difference. It runs when a library opens, when a disk comes online, on
//! 「重新扫描」, and when the watcher sees a whole directory move.
//!
//! A file counts as known by path and size. mtime is not compared: some
//! mounts report it differently each time, and a mismatch costs a full read.

use crate::commands::media;
use crate::events::{self, ConvChanged};
use crate::services::{file_watcher, folder_scanner, hasher, relocate, thumbs, volume_resolver};
use crate::{db, AppResult};
use parking_lot::Mutex;
use rusqlite::params;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// A long pass shows what it has so far this often.
const EMIT_EVERY: Duration = Duration::from_secs(3);

/// One pass at a time: two would hash the same new files.
static PASS: Mutex<()> = Mutex::new(());

#[derive(Debug, Default)]
pub struct Outcome {
    pub added: usize,
    /// No longer where they were; `renamed` of them turned up elsewhere.
    pub missing: usize,
    pub renamed: usize,
    /// Known files whose content changed, or that came back.
    pub updated: usize,
    /// Still being written by another program; not read.
    pub busy: Vec<PathBuf>,
}

impl Outcome {
    fn changes(&self) -> usize {
        self.added + self.missing + self.renamed + self.updated
    }
}

struct Known {
    media_id: i64,
    size: i64,
    live: bool,
}

/// Every synced folder of `lib` that is on a mounted disk. Returns how many
/// files were added.
pub fn sync_library(lib: &str) -> usize {
    let ids = db::with_lib(lib, |c| {
        let mut st = c.prepare("SELECT id FROM conversations WHERE kind = 'folder_watch' AND archived = 0")?;
        let r = st.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<Vec<i64>>>()?;
        Ok(r)
    });
    match ids {
        Ok(ids) => ids.into_iter().map(|id| sync_logged(lib, id).added).sum(),
        Err(e) => {
            log::warn!("folder sync [{lib}]: {e}");
            0
        }
    }
}

pub fn sync_logged(lib: &str, conv_id: i64) -> Outcome {
    sync(lib, conv_id).unwrap_or_else(|e| {
        log::warn!("folder sync [{lib}#{conv_id}]: {e}");
        Outcome::default()
    })
}

pub fn sync(lib: &str, conv_id: i64) -> AppResult<Outcome> {
    let _pass = PASS.lock();
    let mut out = Outcome::default();
    let Some(root) = file_watcher::conv_root(lib, conv_id)? else {
        return Ok(out);
    };
    let at = volume_resolver::resolve(&root).map_err(crate::AppError::InvalidArg)?;

    let mut known = known_files(lib, conv_id, &at.platform_id)?;
    let mut fresh: Vec<PathBuf> = Vec::new();
    for path in folder_scanner::enumerate_media(&root) {
        let Some(key) = key_under(&root, &at.relpath, &path) else { continue };
        let Some(row) = known.remove(&key) else {
            fresh.push(path);
            continue;
        };
        let same_size = std::fs::metadata(&path).is_ok_and(|m| m.len() as i64 == row.size);
        if !same_size {
            fresh.push(path);
        } else if !row.live {
            mark_live(lib, row.media_id)?;
            out.updated += 1;
        }
    }
    // The disk may have gone while we were listing: then nothing is missing.
    if !root.is_dir() {
        return Ok(Outcome::default());
    }
    for (_, row) in known.iter().filter(|(_, r)| r.live) {
        if mark_missing_if_gone(lib, row.media_id)? {
            out.missing += 1;
        }
    }

    let mut gone = missing_by_size(lib, conv_id)?;
    let mut last_emit = Instant::now();
    let mut shown = 0;
    for path in fresh {
        match take_in(lib, conv_id, &path, &mut gone) {
            Ok(Taken::Added) => out.added += 1,
            Ok(Taken::Renamed) => out.renamed += 1,
            Ok(Taken::Updated) => out.updated += 1,
            Ok(Taken::Busy) => out.busy.push(path),
            Err(e) => {
                log::warn!("folder sync: file skipped: {e}");
                // Locked, deleted or unplugged underneath us: every other
                // file would fail the same way.
                if !matches!(file_watcher::conv_root(lib, conv_id), Ok(Some(_))) {
                    break;
                }
            }
        }
        if last_emit.elapsed() >= EMIT_EVERY && out.changes() > shown {
            shown = out.changes();
            publish(lib, conv_id, &out);
            last_emit = Instant::now();
        }
    }
    if out.changes() > shown {
        publish(lib, conv_id, &out);
    }
    Ok(out)
}

enum Taken {
    Added,
    Renamed,
    Updated,
    Busy,
}

/// A path with no matching row: a missing file that moved here, or a new one.
fn take_in(
    lib: &str,
    conv_id: i64,
    path: &Path,
    gone: &mut HashMap<i64, Vec<(i64, String)>>,
) -> AppResult<Taken> {
    if being_written(path) {
        return Ok(Taken::Busy);
    }
    let size = std::fs::metadata(path)?.len() as i64;
    if let Some(candidates) = gone.get_mut(&size).filter(|c| !c.is_empty()) {
        let hash = hasher::blake3_file(path)?;
        if let Some(i) = candidates.iter().position(|(_, h)| *h == hash) {
            match relocate::relocate_media(lib, candidates[i].0, path) {
                Ok(_) => {
                    candidates.remove(i);
                    return Ok(Taken::Renamed);
                }
                Err(e) => log::warn!("folder sync: relocate failed: {e}"),
            }
        }
    }
    Ok(match media::ingest_one(lib, conv_id, path, false, true)? {
        Some(_) => Taken::Added,
        None => Taken::Updated,
    })
}

fn publish(lib: &str, conv_id: i64, out: &Outcome) {
    if out.added > 0 {
        let now = chrono::Utc::now().timestamp_millis();
        let _ = db::with_lib(lib, |c| {
            c.execute("UPDATE conversations SET updated_at = ?1 WHERE id = ?2", params![now, conv_id])?;
            Ok(())
        });
    }
    events::emit_conv_changed(ConvChanged {
        lib: lib.to_string(),
        conv_id,
        added: out.added,
        broken: out.missing,
        renamed: out.renamed,
    });
    thumbs::wake(lib);
}

/// Windows paths ignore case, and a folder renamed only in case must not make
/// every file in it look new.
fn path_key(relpath: &str) -> String {
    if cfg!(windows) {
        relpath.to_lowercase()
    } else {
        relpath.to_string()
    }
}

/// The row key of `path`, found by listing `root` (itself at `root_rel`).
fn key_under(root: &Path, root_rel: &str, path: &Path) -> Option<String> {
    let rest = path.strip_prefix(root).ok()?.to_string_lossy().replace('\\', "/");
    Some(path_key(&if root_rel.is_empty() { rest } else { format!("{root_rel}/{rest}") }))
}

fn known_files(lib: &str, conv_id: i64, platform_id: &str) -> AppResult<HashMap<String, Known>> {
    db::with_lib(lib, |c| {
        let mut st = c.prepare(
            "SELECT DISTINCT md.relpath, md.id, md.size_bytes, md.state = 'live'
             FROM messages m
             JOIN media md ON md.id = m.media_id
             JOIN volumes v ON v.id = md.volume_id
             WHERE m.conv_id = ?1 AND v.platform_id = ?2",
        )?;
        let r = st
            .query_map(params![conv_id, platform_id], |r| {
                let rel: String = r.get(0)?;
                Ok((path_key(&rel), Known { media_id: r.get(1)?, size: r.get(2)?, live: r.get(3)? }))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        Ok(r)
    })
}

/// Missing files of this conversation, by size → (media id, hash).
fn missing_by_size(lib: &str, conv_id: i64) -> AppResult<HashMap<i64, Vec<(i64, String)>>> {
    db::with_lib(lib, |c| {
        let mut st = c.prepare(
            "SELECT DISTINCT md.size_bytes, md.id, md.blake3 FROM messages m
             JOIN media md ON md.id = m.media_id
             WHERE m.conv_id = ?1 AND md.state = 'broken'",
        )?;
        let mut out: HashMap<i64, Vec<(i64, String)>> = HashMap::new();
        for row in st.query_map(params![conv_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))? {
            let (size, id, hash) = row?;
            out.entry(size).or_default().push((id, hash));
        }
        Ok(out)
    })
}

fn mark_live(lib: &str, media_id: i64) -> AppResult<()> {
    db::with_lib(lib, |c| {
        c.execute("UPDATE media SET state = 'live' WHERE id = ?1", params![media_id])?;
        c.execute("DELETE FROM broken_pointers WHERE media_id = ?1", params![media_id])?;
        Ok(())
    })
}

/// The listing didn't show it; it may still exist outside the folder.
fn mark_missing_if_gone(lib: &str, media_id: i64) -> AppResult<bool> {
    let (mount, rel): (String, String) = db::with_lib(lib, |c| {
        Ok(c.query_row(
            "SELECT COALESCE(v.last_mount, ''), md.relpath FROM media md
             JOIN volumes v ON v.id = md.volume_id WHERE md.id = ?1",
            params![media_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    })?;
    if volume_resolver::absolute_for(Path::new(&mount), &rel).is_file() {
        return Ok(false);
    }
    let now = chrono::Utc::now().timestamp_millis();
    db::with_lib(lib, |c| {
        c.execute("UPDATE media SET state = 'broken' WHERE id = ?1", params![media_id])?;
        c.execute(
            "INSERT OR REPLACE INTO broken_pointers
                (media_id, detected_at, last_known_volume, last_known_relpath)
             SELECT id, ?1, volume_id, relpath FROM media WHERE id = ?2",
            params![now, media_id],
        )?;
        Ok(())
    })?;
    Ok(true)
}

/// Whether another program has the file open for writing: a copy or download
/// in progress. Reading it now would fail, or record half a file.
#[cfg(windows)]
pub fn being_written(path: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION};
    use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_DELETE, FILE_SHARE_READ};
    // Not sharing write access is refused while a writer holds the file.
    let opened = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
        .open(path);
    let code = opened.err().and_then(|e| e.raw_os_error());
    code == Some(ERROR_SHARING_VIOLATION as i32) || code == Some(ERROR_LOCK_VIOLATION as i32)
}

#[cfg(not(windows))]
pub fn being_written(_path: &Path) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// A synced folder on the real disk, and an in-memory library holding it.
    struct Fixture {
        lib: String,
        root: PathBuf,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let lib = format!("sync-{name}-{}", std::process::id());
            let root = std::env::temp_dir().join(format!("trove-{lib}"));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(root.join("watched")).unwrap();
            db::open_for_test(&lib);
            let f = Self { lib, root };
            let at = volume_resolver::resolve(&f.dir()).unwrap();
            db::with_lib(&f.lib, |c| {
                c.execute(
                    "INSERT INTO volumes (id, platform_id, label, last_mount, online, created_at) VALUES (1, ?1, 'D', ?2, 1, 0)",
                    params![at.platform_id, at.mount_point.to_string_lossy()],
                )?;
                c.execute(
                    "INSERT INTO conversations (id, name, kind, source_volume_id, source_relpath, created_at, updated_at)
                     VALUES (1, 'c', 'folder_watch', 1, ?1, 0, 0)",
                    params![at.relpath],
                )?;
                Ok(())
            })
            .unwrap();
            f
        }

        fn dir(&self) -> PathBuf {
            self.root.join("watched")
        }

        fn sync(&self) -> (usize, usize, usize) {
            let o = sync(&self.lib, 1).unwrap();
            (o.added, o.renamed, o.missing)
        }

        /// (messages, missing files)
        fn counts(&self) -> (i64, i64) {
            db::with_lib(&self.lib, |c| {
                Ok(c.query_row(
                    "SELECT (SELECT COUNT(*) FROM messages), (SELECT COUNT(*) FROM media WHERE state = 'broken')",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?)
            })
            .unwrap()
        }

        fn wait_for(&self, want: (i64, i64)) {
            let until = Instant::now() + Duration::from_secs(20);
            while self.counts() != want && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(100));
            }
            assert_eq!(self.counts(), want);
        }

        fn watch(&self) {
            file_watcher::start(&self.lib, 1, file_watcher::conv_root(&self.lib, 1).unwrap().unwrap()).unwrap();
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            file_watcher::stop_library(&self.lib);
            db::close(&self.lib);
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn files_added_while_closed_are_found() {
        let f = Fixture::new("closed");
        fs::write(f.dir().join("a.jpg"), b"a").unwrap();
        assert_eq!(f.sync(), (1, 0, 0));
        fs::create_dir(f.dir().join("sub")).unwrap();
        fs::write(f.dir().join("sub/B.MP4"), b"bb").unwrap();
        fs::write(f.dir().join("notes.txt"), b"no").unwrap();
        assert_eq!(sync_library(&f.lib), 1);
        assert_eq!(f.sync(), (0, 0, 0));
        assert_eq!(f.counts(), (2, 0));
    }

    #[test]
    fn a_move_while_closed_keeps_the_message() {
        let f = Fixture::new("moved");
        fs::write(f.dir().join("a.jpg"), b"same").unwrap();
        fs::write(f.dir().join("b.jpg"), b"gone").unwrap();
        f.sync();
        fs::create_dir(f.dir().join("2024.05")).unwrap();
        fs::rename(f.dir().join("a.jpg"), f.dir().join("2024.05/c.jpg")).unwrap();
        fs::remove_file(f.dir().join("b.jpg")).unwrap();
        assert_eq!(f.sync(), (0, 1, 2));
        assert_eq!(f.counts(), (2, 1));
        // Back again: live, not a second message.
        fs::write(f.dir().join("b.jpg"), b"gone").unwrap();
        assert_eq!(f.sync(), (0, 0, 0));
        assert_eq!(f.counts(), (2, 0));
    }

    #[test]
    fn an_offline_disk_is_left_alone() {
        let f = Fixture::new("offline");
        fs::write(f.dir().join("a.jpg"), b"a").unwrap();
        db::with_lib(&f.lib, |c| Ok(c.execute("UPDATE volumes SET online = 0", [])?)).unwrap();
        assert_eq!(f.sync(), (0, 0, 0));
    }

    #[test]
    fn watcher_takes_in_a_folder_moved_in_and_renamed() {
        let f = Fixture::new("dir");
        f.watch();
        let outside = f.root.join("outside");
        fs::create_dir(&outside).unwrap();
        for i in 0..5 {
            fs::write(outside.join(format!("{i}.jpg")), [i; 3]).unwrap();
        }
        fs::rename(&outside, f.dir().join("trip")).unwrap();
        f.wait_for((5, 0));
        fs::rename(f.dir().join("trip"), f.dir().join("trip 2")).unwrap();
        std::thread::sleep(Duration::from_secs(2));
        f.wait_for((5, 0));
        fs::rename(f.dir().join("trip 2"), &outside).unwrap();
        f.wait_for((5, 5));
    }

    /// A copy in progress holds the file against reading; it used to be tried
    /// once, half a second in, and never again.
    #[cfg(windows)]
    #[test]
    fn watcher_waits_for_a_file_being_written() {
        use std::io::Write;
        use std::os::windows::fs::OpenOptionsExt;
        let f = Fixture::new("busy");
        f.watch();
        let path = f.dir().join("big.mp4");
        let mut w = fs::OpenOptions::new().create_new(true).write(true).share_mode(0).open(&path).unwrap();
        w.write_all(b"half").unwrap();
        std::thread::sleep(Duration::from_millis(1500));
        assert_eq!(f.counts(), (0, 0));
        w.write_all(b"done").unwrap();
        drop(w);
        f.wait_for((1, 0));
        let size: i64 = db::with_lib(&f.lib, |c| Ok(c.query_row("SELECT size_bytes FROM media", [], |r| r.get(0))?)).unwrap();
        assert_eq!(size, 8);
    }
}
