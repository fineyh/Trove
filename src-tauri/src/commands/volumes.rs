use crate::{db, services, AppResult};
use rusqlite::params;
use serde::Serialize;
use std::collections::HashMap;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumePayload {
    pub id: i64,
    pub platform_id: String,
    pub label: String,
    pub last_mount: Option<String>,
    pub current_mount: Option<String>,
    pub online: bool,
    pub media_count: i64,
    pub broken_count: i64,
}

/// `enumerate_mounted` probes every drive letter, which can block for seconds
/// on an empty card reader or an offline network mapping — never on the thread
/// that paints the window (ADR-034).
#[tauri::command]
pub async fn list_volumes(lib: String) -> AppResult<Vec<VolumePayload>> {
    super::run_blocking(move || list_volumes_blocking(&lib)).await
}

fn list_volumes_blocking(lib: &str) -> AppResult<Vec<VolumePayload>> {
    let mounted = services::volume_resolver::enumerate_mounted();
    let mounted_map: HashMap<String, String> = mounted
        .into_iter()
        .map(|v| (v.platform_id, v.mount_point.to_string_lossy().to_string()))
        .collect();

    db::with_lib(lib, |conn| {
        let mut stmt = conn.prepare(
            "SELECT v.id, v.platform_id, v.label, v.last_mount,
                    (SELECT COUNT(*) FROM media WHERE volume_id = v.id) AS total,
                    (SELECT COUNT(*) FROM media WHERE volume_id = v.id AND state = 'broken' AND v.online = 1) AS broken
             FROM volumes v
             ORDER BY v.id",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let pid: String = row.get(1)?;
                let current = mounted_map.get(&pid).cloned();
                let online = current.is_some();
                Ok(VolumePayload {
                    id: row.get(0)?,
                    platform_id: pid,
                    label: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    last_mount: row.get(3)?,
                    current_mount: current,
                    online,
                    media_count: row.get(4)?,
                    broken_count: row.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })
}

/// Same full reconciliation opening the library does, on demand from the
/// data tab: known files against the disks, then synced folders for new ones.
/// Both emit their own events, so the UI refreshes as they land. Returns how
/// many files were added.
#[tauri::command]
pub async fn rescan_volumes(lib: String) -> AppResult<usize> {
    super::run_blocking(move || {
        services::volume_monitor::scan_library(&lib);
        super::conversations::boot_existing_watchers(&lib)?;
        Ok(services::folder_sync::sync_library(&lib))
    })
    .await
}

#[tauri::command]
pub fn forget_volume(lib: String, id: i64) -> AppResult<()> {
    db::with_lib(&lib, |conn| {
        conn.execute("DELETE FROM volumes WHERE id = ?1", params![id])?;
        Ok(())
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumeStat {
    pub volume_id: i64,
    pub label: String,
    pub media_count: i64,
    pub size_bytes: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageStats {
    pub data_dir: String,
    pub total_media: i64,
    pub total_bytes: i64,
    pub by_volume: Vec<VolumeStat>,
}

#[tauri::command]
pub fn get_storage_stats(lib: String) -> AppResult<StorageStats> {
    let lib = lib.as_str();
    let data_dir = services::session::data_dir()
        .to_string_lossy()
        .into_owned();

    db::with_lib(lib, |conn| {
        let (total_media, total_bytes) = conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM media",
            [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )?;

        let mut stmt = conn.prepare(
            "SELECT v.id, v.label,
                    (SELECT COUNT(*) FROM media WHERE volume_id = v.id) AS cnt,
                    (SELECT COALESCE(SUM(size_bytes), 0) FROM media WHERE volume_id = v.id) AS sz
             FROM volumes v
             ORDER BY v.id",
        )?;
        let by_volume = stmt
            .query_map([], |row| {
                Ok(VolumeStat {
                    volume_id: row.get(0)?,
                    label: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    media_count: row.get(2)?,
                    size_bytes: row.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        Ok(StorageStats {
            data_dir,
            total_media,
            total_bytes,
            by_volume,
        })
    })
}
