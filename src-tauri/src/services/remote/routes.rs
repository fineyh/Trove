//! What a phone can ask for. Everything here only reads.

use super::auth::{device_name, DEVICE_TTL};
use super::{files, Remote};
use crate::commands::{conversations, messages};
use crate::services::{preview, thumbs};
use crate::{db, events, AppResult};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::middleware::{from_fn_with_state, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;

type App = State<Arc<Remote>>;

const COOKIE: &str = "trove_device";
const MAX_PAGE: i64 = 100;

const PAGE_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
    img-src 'self' data:; media-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; \
    form-action 'none'; frame-ancestors 'none'";

pub fn router(remote: Arc<Remote>) -> Router {
    let private = Router::new()
        .route("/api/spaces", get(spaces))
        .route("/api/{lib}/conversations", get(conversation_list))
        .route("/api/{lib}/conversations/{id}/messages", get(conversation_messages))
        .route("/api/{lib}/conversations/{id}/media", get(conversation_media))
        .route("/m/{lib}/avatar/{id}", get(avatar))
        .route("/m/{lib}/thumb/{id}", get(thumb))
        .route("/m/{lib}/preview/{id}", get(preview_jpeg))
        .route("/m/{lib}/media/{id}", get(original))
        .layer(from_fn_with_state(remote.clone(), paired_only));
    let behind_the_lock = Router::new()
        .route("/api/pair", post(pair).layer(DefaultBodyLimit::max(1024)))
        .merge(private)
        .layer(from_fn_with_state(remote.clone(), unlocked_only));
    Router::new()
        .route("/", get(page))
        .route("/assets/{*file}", get(page))
        .route("/manifest.webmanifest", get(manifest))
        .route("/icons/{name}", get(icon))
        .merge(behind_the_lock)
        .layer(from_fn_with_state(remote.clone(), envelope))
        .with_state(remote)
}

// ─── checks ─────────────────────────────────────────────────────────────────

/// The address bar must hold an IP address (or localhost). A web page on
/// some domain that was made to resolve to this computer stops here.
fn host_ok(headers: &HeaderMap) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let name = host.rsplit_once(':').map_or(host, |(n, _)| n);
    name == "localhost" || name.parse::<std::net::Ipv4Addr>().is_ok()
}

/// Around every response, errors included.
async fn envelope(State(r): App, req: Request, next: Next) -> Response {
    let mut res = if !r.is_on() {
        StatusCode::SERVICE_UNAVAILABLE.into_response()
    } else if host_ok(req.headers()) {
        next.run(req).await
    } else {
        StatusCode::FORBIDDEN.into_response()
    };
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    // Other websites may not even embed a picture from here.
    h.insert("cross-origin-resource-policy", HeaderValue::from_static("same-origin"));
    // Only the page itself sets its own: nothing else runs scripts, not even
    // an SVG from the library opened on its own.
    h.entry(header::CONTENT_SECURITY_POLICY)
        .or_insert(HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'; sandbox"));
    res
}

fn token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|c| c.trim().strip_prefix(COOKIE)?.strip_prefix('='))
}

/// The phones are listed in the main library, so they can be told apart only
/// once the app is unlocked.
async fn unlocked_only(State(r): App, req: Request, next: Next) -> Response {
    if !(r.app_unlocked)() {
        return StatusCode::LOCKED.into_response();
    }
    if !r.auth.is_loaded() {
        let auth = r.auth.clone();
        if !matches!(tokio::task::spawn_blocking(move || auth.ensure_loaded()).await, Ok(Ok(()))) {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
    }
    next.run(req).await
}

async fn paired_only(State(r): App, req: Request, next: Next) -> Response {
    if !token(req.headers()).is_some_and(|t| r.admit(t)) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if r.auth.needs_save() {
        let auth = r.auth.clone();
        tokio::task::spawn_blocking(move || auth.save_seen());
    }
    next.run(req).await
}

/// Run database work off the network threads. A space that is locked, not
/// opened to phones or made up all answer the same 404.
async fn read<T, F>(r: &Arc<Remote>, lib: String, f: F) -> Result<T, StatusCode>
where
    T: Send + 'static,
    F: FnOnce(String) -> AppResult<T> + Send + 'static,
{
    if !r.may_see(&lib) {
        // The list may be older than the space (the app was restarted, the
        // space was just unlocked): look once more before saying no.
        let fresh = r.clone();
        let _ = tokio::task::spawn_blocking(move || fresh.spaces()).await;
        if !r.may_see(&lib) {
            return Err(StatusCode::NOT_FOUND);
        }
    }
    let asked = lib.clone();
    match tokio::task::spawn_blocking(move || f(lib)).await {
        Ok(Ok(v)) => Ok(v),
        // Locked while the query was on its way.
        Ok(Err(_)) if !r.may_see(&asked) => Err(StatusCode::NOT_FOUND),
        Ok(Err(e)) => {
            log::warn!("remote query failed: {e}");
            Err(StatusCode::INTERNAL_SERVER_ERROR)
        }
        Err(_) => Err(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

// ─── the page, pairing ──────────────────────────────────────────────────────

async fn page(State(r): App, uri: Uri) -> Response {
    let path = match uri.path() {
        "/" => "mobile.html",
        p => p.trim_start_matches('/'),
    };
    // In development this reads from dist/, so it must not walk out of it.
    if path.contains("..") || path.contains(['\\', '%', ':']) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match (r.asset)(path) {
        Some((bytes, mime)) => (
            [(header::CONTENT_TYPE, mime), (header::CONTENT_SECURITY_POLICY, PAGE_CSP.to_string())],
            bytes,
        )
            .into_response(),
        // `tauri dev` has no built page of its own.
        None if cfg!(debug_assertions) && path == "mobile.html" => {
            (StatusCode::NOT_FOUND, "dist/mobile.html is missing, run `npm run build` first").into_response()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

// ─── home screen ────────────────────────────────────────────────────────────

/// What a phone needs to put the page on its home screen like an app. The
/// same for everyone, so nothing here asks who is looking.
const MANIFEST: &str = r##"{
  "id": "/",
  "name": "Trove",
  "short_name": "Trove",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "background_color": "#ffffff",
  "theme_color": "#ffffff",
  "icons": [
    { "src": "/icons/icon-192.png", "sizes": "192x192", "type": "image/png" },
    { "src": "/icons/icon-512.png", "sizes": "512x512", "type": "image/png" },
    { "src": "/icons/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
  ]
}"##;

async fn manifest() -> Response {
    ([(header::CONTENT_TYPE, "application/manifest+json")], MANIFEST).into_response()
}

/// Drawn from `icons/source-web.svg` by `npm run icons`.
async fn icon(Path(name): Path<String>) -> Response {
    let png: &'static [u8] = match name.as_str() {
        "apple-touch-icon.png" => include_bytes!("../../../icons/web/apple-touch-icon.png"),
        "icon-192.png" => include_bytes!("../../../icons/web/icon-192.png"),
        "icon-512.png" => include_bytes!("../../../icons/web/icon-512.png"),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([(header::CONTENT_TYPE, "image/png")], png).into_response()
}

#[derive(Deserialize)]
struct PairArgs {
    code: String,
    /// Has a touch screen.
    #[serde(default)]
    touch: bool,
}

/// The browser drops it after as long as the computer does, counted from
/// the last time it was sent.
fn cookie(token: &str) -> [(header::HeaderName, String); 1] {
    let age = DEVICE_TTL.as_secs();
    [(header::SET_COOKIE, format!("{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={age}"))]
}

async fn pair(State(r): App, headers: HeaderMap, body: Bytes) -> Response {
    let Ok(args) = serde_json::from_slice::<PairArgs>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    // Scanned again by a phone that is already in: nothing to add.
    if token(&headers).is_some_and(|t| r.auth.check(t)) {
        return StatusCode::NO_CONTENT.into_response();
    }
    let ua = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let name = device_name(ua, args.touch);
    match tokio::task::spawn_blocking(move || r.auth.redeem(&args.code, &name)).await {
        Ok(Some(t)) => {
            events::emit_remote_changed();
            (StatusCode::NO_CONTENT, cookie(&t)).into_response()
        }
        Ok(None) => StatusCode::UNAUTHORIZED.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

// ─── lists ──────────────────────────────────────────────────────────────────

/// Asked for whenever the page opens, so this is where the cookie is renewed.
async fn spaces(State(r): App, headers: HeaderMap) -> Response {
    let renewed = cookie(token(&headers).unwrap_or_default());
    match tokio::task::spawn_blocking(move || r.spaces()).await {
        Ok(list) => (renewed, Json(list)).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn conversation_list(State(r): App, Path(lib): Path<String>) -> Result<Response, StatusCode> {
    let list = read(&r, lib, conversations::list_conversations).await?;
    Ok(Json(list).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageArgs {
    before_at: Option<i64>,
    before_id: Option<i64>,
    limit: Option<i64>,
}

#[derive(Serialize)]
struct MessagePage {
    items: Vec<messages::MessagePayload>,
    more: bool,
}

/// Newest page first; inside a page oldest → newest, as on the desktop.
async fn page_of(r: App, lib: String, conv_id: i64, q: PageArgs, media_only: bool) -> Result<Response, StatusCode> {
    let limit = q.limit.unwrap_or(60).clamp(1, MAX_PAGE);
    let before = q
        .before_at
        .zip(q.before_id)
        .map(|(created_at, id)| messages::MessageCursor { created_at, id });
    let items = read(&r, lib, move |lib| {
        if media_only {
            messages::list_conv_media(lib, messages::ListConvMediaArgs { conv_id, before, from: None, limit })
        } else {
            messages::list_messages(lib, messages::ListMessagesArgs { conv_id, before, from: None, limit })
        }
    })
    .await?;
    Ok(Json(MessagePage { more: items.len() as i64 == limit, items }).into_response())
}

async fn conversation_messages(
    r: App,
    Path((lib, id)): Path<(String, i64)>,
    Query(q): Query<PageArgs>,
) -> Result<Response, StatusCode> {
    page_of(r, lib, id, q, false).await
}

async fn conversation_media(
    r: App,
    Path((lib, id)): Path<(String, i64)>,
    Query(q): Query<PageArgs>,
) -> Result<Response, StatusCode> {
    page_of(r, lib, id, q, true).await
}

// ─── media ──────────────────────────────────────────────────────────────────

async fn thumb(State(r): App, Path((lib, id)): Path<(String, i64)>) -> Result<Response, StatusCode> {
    let found = read(&r, lib, move |lib| thumbs::get(&lib, id)).await?;
    let (data, mime) = found.ok_or(StatusCode::NOT_FOUND)?;
    Ok(([(header::CONTENT_TYPE, mime)], data).into_response())
}

/// The picture the user chose for a conversation, as kept in the library.
/// Without one the page draws the first letter.
async fn avatar(State(r): App, Path((lib, id)): Path<(String, i64)>) -> Result<Response, StatusCode> {
    type Row = (Option<String>, Option<Vec<u8>>, Option<String>);
    let found = read(&r, lib, move |lib| {
        let row: Option<Row> = db::with_lib(&lib, |c| {
            let sql = "SELECT avatar_path, avatar_data, avatar_mime FROM conversations WHERE id = ?1";
            Ok(c.query_row(sql, [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?)
        })?;
        let Some((Some(kind), data, mime)) = row else { return Ok(None) };
        match kind.strip_prefix("media:").and_then(|m| m.parse().ok()) {
            Some(media) => thumbs::get(&lib, media),
            None => Ok(data.map(|d| (d, mime.unwrap_or_else(|| "image/webp".into())))),
        }
    })
    .await?;
    let (data, mime) = found.ok_or(StatusCode::NOT_FOUND)?;
    Ok(([(header::CONTENT_TYPE, mime)], data).into_response())
}

fn ext(p: &std::path::Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default()
}

fn is_heic(ext: &str) -> bool {
    matches!(ext, "heic" | "heif")
}

/// The file behind a picture, video or recording. Other files aren't served:
/// the phone only shows their names.
async fn media_file(r: &Arc<Remote>, lib: String, id: i64) -> Result<PathBuf, StatusCode> {
    let found = read(r, lib, move |lib| {
        db::with_lib(&lib, |c| {
            let kind: Option<String> =
                c.query_row("SELECT kind FROM media WHERE id = ?1", [id], |r| r.get(0)).optional()?;
            Ok(messages::media_abs_path(c, id)?.zip(kind))
        })
    })
    .await?;
    match found {
        // Old rows may have HEIC down as "other".
        Some((p, kind)) if kind != "other" || is_heic(&ext(&p)) => Ok(p),
        _ => Err(StatusCode::NOT_FOUND),
    }
}

async fn serve_original(r: Arc<Remote>, lib: String, path: PathBuf, headers: HeaderMap) -> Response {
    let who = token(&headers).unwrap_or_default().to_string();
    files::serve(&path, &headers, move || (r.app_unlocked)() && r.may_see(&lib) && r.admit(&who)).await
}

async fn original(
    State(r): App,
    Path((lib, id)): Path<(String, i64)>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let path = media_file(&r, lib.clone(), id).await?;
    Ok(serve_original(r, lib, path, headers).await)
}

/// A picture sized for a phone. Formats that move or that WIC doesn't know
/// go out as they are; a HEIC that can't be decoded is a 501, so the page
/// keeps the thumbnail.
async fn preview_jpeg(
    State(r): App,
    Path((lib, id)): Path<(String, i64)>,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let path = media_file(&r, lib.clone(), id).await?;
    let ext = ext(&path);
    if !matches!(ext.as_str(), "gif" | "webp" | "svg" | "avif") {
        if !tokio::fs::try_exists(&path).await.unwrap_or(false) {
            return Err(StatusCode::NOT_FOUND);
        }
        let size = if uri.query() == Some("inline") { preview::INLINE } else { preview::FULL };
        match preview::jpeg(path.clone(), size).await {
            // Decoding takes a moment; the space may have been locked.
            Ok(_) if !r.may_see(&lib) => return Err(StatusCode::NOT_FOUND),
            Ok(data) => return Ok(([(header::CONTENT_TYPE, "image/jpeg")], data).into_response()),
            Err(e) => log::warn!("preview failed: {e}"),
        }
        if is_heic(&ext) {
            return Err(StatusCode::NOT_IMPLEMENTED);
        }
    }
    Ok(serve_original(r, lib, path, headers).await)
}
