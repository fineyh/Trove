//! Looking at Trove from a phone (ADR-069, notes/mobile.md).
//!
//! A read-only HTTP server on the home network, inside this process. A phone
//! pairs by scanning a code, then sees only the spaces opened to phones, and
//! only while they are unlocked. It can't reach any Tauri command. Off until
//! switched on in the settings (`service`).

pub mod auth;
mod awake;
pub mod files;
pub mod net;
mod routes;
pub mod service;
#[cfg(test)]
mod tests;

use crate::db;
use auth::Auth;
use awake::Awake;
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

/// Fixed, so a bookmark on the phone keeps working.
pub const PORT: u16 = 47632;

/// All a phone gets to know about a space. `LibraryInfo` also has the key
/// file's path, so it must not be sent as is.
#[derive(Debug, Clone, Serialize)]
pub struct Space {
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
    pub color: Option<String>,
}

type Opened = Box<dyn Fn() -> Vec<Space> + Send + Sync>;
/// Path → bytes and MIME type of a file of the phone's page.
type Asset = Box<dyn Fn(&str) -> Option<(Vec<u8>, String)> + Send + Sync>;

/// One run of the server, from switching it on to switching it off.
pub struct Remote {
    pub auth: Arc<Auth>,
    awake: Arc<Awake>,
    on: AtomicBool,
    /// The spaces the user opened to phones, locked or not.
    opened: Opened,
    app_unlocked: fn() -> bool,
    asset: Asset,
    /// Ids from the last call to `spaces`, for the check on every request.
    shared: RwLock<HashSet<String>>,
    /// Reading the list and noting it down go together: a slow request must
    /// not bring back a space that was closed in between.
    listing: Mutex<()>,
}

impl Remote {
    pub fn new(auth: Arc<Auth>, opened: Opened, app_unlocked: fn() -> bool, asset: Asset) -> Self {
        Self {
            auth,
            awake: Awake::new(),
            on: AtomicBool::new(true),
            opened,
            app_unlocked,
            asset,
            shared: RwLock::default(),
            listing: Mutex::new(()),
        }
    }

    /// For good: every answer stops here, also those already on their way.
    pub fn turn_off(&self) {
        self.on.store(false, Ordering::SeqCst);
        self.awake.stop();
    }

    pub fn is_on(&self) -> bool {
        self.on.load(Ordering::SeqCst)
    }

    /// Is this a paired phone? Being asked for something also keeps the
    /// computer from falling asleep.
    pub fn admit(&self, token: &str) -> bool {
        let known = self.is_on() && self.auth.check(token);
        if known {
            self.awake.used();
        }
        known
    }

    /// Opened to phones and unlocked right now.
    pub fn spaces(&self) -> Vec<Space> {
        let _one = self.listing.lock();
        let opened = (self.opened)();
        *self.shared.write() = opened.iter().map(|s| s.id.clone()).collect();
        opened.into_iter().filter(|s| db::is_open(&s.id)).collect()
    }

    pub fn may_see(&self, lib: &str) -> bool {
        self.is_on() && self.shared.read().contains(lib) && db::is_open(lib)
    }
}

/// Connections from outside the home network are dropped before anything is
/// read from them.
struct LocalOnly(TcpListener);

impl axum::serve::Listener for LocalOnly {
    type Io = TcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (TcpStream, SocketAddr) {
        loop {
            match self.0.accept().await {
                Ok((s, from)) if net::is_local(from.ip()) => {
                    let _ = s.set_nodelay(true);
                    return (s, from);
                }
                Ok(_) => {}
                Err(_) => tokio::time::sleep(std::time::Duration::from_millis(200)).await,
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.0.local_addr()
    }
}

/// Runs until `stop` is sent or dropped. Call `turn_off` first, or videos on
/// their way keep their connections.
pub async fn serve(remote: Arc<Remote>, listener: TcpListener, stop: oneshot::Receiver<()>) -> std::io::Result<()> {
    axum::serve(LocalOnly(listener), routes::router(remote))
        .with_graceful_shutdown(async {
            let _ = stop.await;
        })
        .await
}
