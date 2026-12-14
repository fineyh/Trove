//! Switching phone viewing on and off, and what it remembers.
//!
//! The switch is in `ui.json`: it belongs to this computer, and restoring a
//! backup made elsewhere must not turn it on here. The opened spaces and the
//! paired phones are in the main library (encrypted, unreadable while the
//! app is locked).

use super::auth::{Auth, Device, Store};
use super::{serve, Remote, Space, PORT};
use crate::commands::settings::{ui_pref, write_ui_pref};
use crate::services::session;
use crate::{db, AppError, AppResult};
use anyhow::anyhow;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use rusqlite::OptionalExtension;
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;
use tauri::AppHandle;
use tokio::net::{TcpListener, TcpSocket};
use tokio::sync::oneshot;

const SWITCH: &str = "remote_access";
const SPACES: &str = "remote_spaces";
const DEVICES: &str = "remote_devices";

struct Running {
    remote: Arc<Remote>,
    /// Dropping it stops the server.
    _stop: oneshot::Sender<()>,
}

static AUTH: Lazy<Arc<Auth>> =
    Lazy::new(|| Arc::new(Auth::new(Store { load: || read_list(DEVICES), save: |d: &[Device]| write_list(DEVICES, d) })));
static RUNNING: Mutex<Option<Running>> = Mutex::new(None);
/// Why it isn't running although it is switched on.
static PROBLEM: Mutex<Option<String>> = Mutex::new(None);
/// One switch at a time.
static SWITCHING: Lazy<tokio::sync::Mutex<()>> = Lazy::new(Default::default);

// ─── what is remembered ─────────────────────────────────────────────────────

pub(super) fn read_list<T: DeserializeOwned>(key: &str) -> AppResult<Vec<T>> {
    let text: Option<String> = db::with_main(|c| {
        Ok(c.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0)).optional()?)
    })?;
    // Unreadable means nobody is let in, not that the page can't open.
    Ok(text.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default())
}

pub(super) fn write_list<T: Serialize>(key: &str, list: &[T]) -> AppResult<()> {
    let text = serde_json::to_string(list).map_err(|e| AppError::Other(anyhow!(e)))?;
    db::with_main(|c| {
        c.execute(
            "INSERT INTO settings(key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [key, &text],
        )?;
        Ok(())
    })
}

/// The spaces opened to phones, in the order of the list on the left.
fn opened() -> Vec<Space> {
    let Ok(ids) = read_list::<String>(SPACES) else { return Vec::new() };
    if ids.is_empty() {
        return Vec::new();
    }
    session::list_libraries()
        .unwrap_or_default()
        .into_iter()
        .filter(|l| ids.contains(&l.id))
        .map(|l| Space { id: l.id, name: l.name, icon: l.icon, color: l.color })
        .collect()
}

// ─── on and off ─────────────────────────────────────────────────────────────

pub fn start_if_enabled(app: &AppHandle) {
    if ui_pref(SWITCH).as_deref() != Some("on") {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _one = SWITCHING.lock().await;
        if let Err(e) = start(&app).await {
            log::warn!("phone viewing didn't start: {e}");
        }
    });
}

pub async fn set_enabled(app: &AppHandle, on: bool) -> AppResult<()> {
    let _one = SWITCHING.lock().await;
    if on {
        start(app).await?;
        write_ui_pref(SWITCH, "on").inspect_err(|_| stop())
    } else {
        stop();
        *PROBLEM.lock() = None;
        write_ui_pref(SWITCH, "off")
    }
}

async fn start(app: &AppHandle) -> AppResult<()> {
    if RUNNING.lock().is_some() {
        return Ok(());
    }
    let listener = match bind().await {
        Ok(l) => l,
        Err(e) => {
            let text = if e.kind() == std::io::ErrorKind::AddrInUse {
                format!("端口 {PORT} 已被其他程序占用")
            } else {
                format!("无法使用端口 {PORT}：{e}")
            };
            *PROBLEM.lock() = Some(text.clone());
            return Err(AppError::Other(anyhow!(text)));
        }
    };
    let app = app.clone();
    let remote = Arc::new(Remote::new(
        AUTH.clone(),
        Box::new(opened),
        session::is_app_unlocked,
        Box::new(move |path| app.asset_resolver().get(path.to_string()).map(|a| (a.bytes, a.mime_type))),
    ));
    let (stop, stopped) = oneshot::channel();
    *RUNNING.lock() = Some(Running { remote: remote.clone(), _stop: stop });
    *PROBLEM.lock() = None;
    tauri::async_runtime::spawn(async move {
        if let Err(e) = serve(remote, listener, stopped).await {
            log::warn!("phone viewing stopped: {e}");
        }
    });
    Ok(())
}

/// Switched off and on again quickly, the old socket may still be closing.
async fn bind() -> std::io::Result<TcpListener> {
    for _ in 0..5 {
        if let Ok(l) = listen((Ipv4Addr::UNSPECIFIED, PORT).into()) {
            return Ok(l);
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    listen((Ipv4Addr::UNSPECIFIED, PORT).into())
}

/// Windows keeps 64 KB on their way by default and doesn't raise that for
/// sockets used like this. A phone on Wi-Fi answers slowly (tens of
/// milliseconds), so it would get far less than the network can do.
/// Connections inherit the size from the listener.
pub(super) fn listen(at: std::net::SocketAddr) -> std::io::Result<TcpListener> {
    const SEND_BUFFER: u32 = 1024 * 1024;
    let socket = TcpSocket::new_v4()?;
    if let Err(e) = socket.set_send_buffer_size(SEND_BUFFER) {
        log::warn!("phone viewing: send buffer: {e}");
    }
    socket.bind(at)?;
    socket.listen(128)
}

fn stop() {
    if let Some(r) = RUNNING.lock().take() {
        r.remote.turn_off();
    }
    AUTH.clear_code();
}

// ─── for the settings page ──────────────────────────────────────────────────

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Phone {
    pub id: String,
    pub name: String,
    pub last_seen: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub enabled: bool,
    pub running: bool,
    pub problem: Option<String>,
    /// Ids of the spaces opened to phones.
    pub spaces: Vec<String>,
    pub devices: Vec<Phone>,
}

pub fn status() -> AppResult<Status> {
    let devices = AUTH.devices()?;
    Ok(Status {
        enabled: ui_pref(SWITCH).as_deref() == Some("on"),
        running: RUNNING.lock().is_some(),
        problem: PROBLEM.lock().clone(),
        spaces: opened().into_iter().map(|s| s.id).collect(),
        devices: devices.into_iter().map(|d| Phone { id: d.id, name: d.name, last_seen: d.last_seen }).collect(),
    })
}

/// Closing a space takes effect at once, also for a video on its way.
pub fn set_space(id: &str, open: bool) -> AppResult<()> {
    let mut ids: Vec<String> = opened().into_iter().map(|s| s.id).filter(|s| s != id).collect();
    if open {
        if !session::list_libraries()?.iter().any(|l| l.id == id) {
            return Err(AppError::NotFound("空间不存在".into()));
        }
        ids.push(id.to_string());
    }
    write_list(SPACES, &ids)?;
    let remote = RUNNING.lock().as_ref().map(|r| r.remote.clone());
    if let Some(r) = remote {
        r.spaces();
    }
    Ok(())
}

pub fn remove_device(id: &str) -> AppResult<()> {
    AUTH.remove(id)
}

/// A new code for the QR; the one before stops working.
pub fn new_code() -> AppResult<String> {
    if !session::is_app_unlocked() {
        return Err(AppError::Locked("app".into()));
    }
    if RUNNING.lock().is_none() {
        return Err(AppError::InvalidArg("移动端访问未开启".into()));
    }
    Ok(AUTH.new_code())
}

/// The settings page closed: the code it showed is of no more use.
pub fn clear_code() {
    AUTH.clear_code();
}
