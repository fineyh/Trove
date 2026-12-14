//! The settings page 「移动端访问」 (ADR-069).

use super::run_blocking;
use crate::services::remote::{auth::CODE_TTL, net, service, PORT};
use crate::AppResult;
use serde::Serialize;
use tauri::AppHandle;

#[tauri::command]
pub async fn remote_status() -> AppResult<service::Status> {
    run_blocking(service::status).await
}

#[tauri::command]
pub async fn remote_set_enabled(app: AppHandle, enabled: bool) -> AppResult<()> {
    service::set_enabled(&app, enabled).await
}

#[tauri::command]
pub async fn remote_set_space(id: String, open: bool) -> AppResult<()> {
    run_blocking(move || service::set_space(&id, open)).await
}

#[tauri::command]
pub async fn remote_remove_device(id: String) -> AppResult<()> {
    run_blocking(move || service::remove_device(&id)).await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairAddress {
    /// What the phone opens later on; without the code.
    pub url: String,
    pub tailscale: bool,
    /// Modules per side of the QR, and the modules row by row: '1' is dark.
    pub size: usize,
    pub cells: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairCode {
    pub expires_in_ms: u64,
    /// The likeliest first; empty without a network.
    pub addresses: Vec<PairAddress>,
}

#[tauri::command]
pub async fn remote_pair_code() -> AppResult<PairCode> {
    run_blocking(|| {
        let code = service::new_code()?;
        let addresses = net::addresses()
            .into_iter()
            .filter_map(|ip| {
                let url = format!("http://{ip}:{PORT}/");
                let qr = qrcode::QrCode::new(format!("{url}#p={code}")).ok()?;
                Some(PairAddress {
                    url,
                    tailscale: net::is_tailscale(ip),
                    size: qr.width(),
                    cells: qr.to_colors().iter().map(|c| c.select('1', '0')).collect(),
                })
            })
            .collect();
        Ok(PairCode { expires_in_ms: CODE_TTL.as_millis() as u64, addresses })
    })
    .await
}

#[tauri::command]
pub fn remote_clear_code() {
    service::clear_code();
}
