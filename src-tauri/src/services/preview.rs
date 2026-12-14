//! JPEG previews for phones (ADR-069): made on request, never stored.
//!
//! Two threads of their own, which also caps how many run at once: a full
//! photo is ~36 MB of pixels while it is being worked on. They live as long
//! as the app, because each keeps a COM object (see `heic`).

use crate::services::heic;
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::oneshot;

/// Long edge. Sharp on any phone, with some room to zoom.
pub const FULL: u32 = 2560;
/// For a picture inside a conversation, where a thumbnail looks soft.
pub const INLINE: u32 = 1080;
const QUALITY: f32 = 0.85;
const WORKERS: usize = 2;

type Job = (PathBuf, u32, oneshot::Sender<Result<Vec<u8>, String>>);

fn pool() -> &'static Mutex<Sender<Job>> {
    static POOL: OnceLock<Mutex<Sender<Job>>> = OnceLock::new();
    POOL.get_or_init(|| {
        let (tx, rx) = channel::<Job>();
        let rx = Arc::new(Mutex::new(rx));
        for i in 0..WORKERS {
            let rx = rx.clone();
            std::thread::Builder::new()
                .name(format!("trove-preview-{i}"))
                .spawn(move || worker(rx))
                .expect("spawn preview worker");
        }
        Mutex::new(tx)
    })
}

fn worker(rx: Arc<Mutex<Receiver<Job>>>) {
    loop {
        let job = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
        let Ok((path, max_edge, reply)) = job else { return };
        // The phone has swiped on: don't decode a picture nobody waits for.
        if reply.is_closed() {
            continue;
        }
        let _ = reply.send(heic::encode_jpeg(&path, max_edge, QUALITY));
    }
}

pub async fn jpeg(path: PathBuf, max_edge: u32) -> Result<Vec<u8>, String> {
    let (tx, rx) = oneshot::channel();
    pool()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .send((path, max_edge, tx))
        .map_err(|_| "preview pool is gone".to_string())?;
    rx.await.map_err(|_| "preview worker failed".to_string())?
}
