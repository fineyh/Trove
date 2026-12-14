//! Original files over HTTP: ranges, sent as a stream.
//!
//! iPhones ask for `bytes=0-1` first and play nothing unless they get a 206
//! with exactly those two bytes. After that they ask for everything to the
//! end and hang up when they have enough, so nothing is read ahead here.

use crate::services::protocol::parse_range;
use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use std::io::SeekFrom;
use std::path::Path;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

const CHUNK: u64 = 256 * 1024;

/// `allowed` is asked again before every chunk: locking a space or removing
/// a phone cuts off a video that is already playing.
pub async fn serve<F>(path: &Path, headers: &HeaderMap, allowed: F) -> Response
where
    F: Fn() -> bool + Send + 'static,
{
    let Ok(mut file) = tokio::fs::File::open(path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (len, changed) = match file.metadata().await {
        Ok(m) if m.is_file() => (m.len(), m.modified().ok()),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    // Tells a player that fetches the file piece by piece that the pieces
    // belong together.
    let age = changed.and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).unwrap_or_default();
    let tag = format!("\"{len:x}-{:x}\"", age.as_nanos());
    let same = headers.get(header::IF_RANGE).map_or(true, |v| v.as_bytes() == tag.as_bytes());

    let range = headers
        .get(header::RANGE)
        .filter(|_| same)
        .and_then(|v| v.to_str().ok())
        .map(|h| parse_range(h, len));
    let (start, n, partial) = match range {
        Some(Some((s, e))) => (s, e - s + 1, true),
        Some(None) => {
            return (StatusCode::RANGE_NOT_SATISFIABLE, [(header::CONTENT_RANGE, format!("bytes */{len}"))])
                .into_response()
        }
        None => (0, len, false),
    };
    if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    let stream = futures_util::stream::try_unfold((file, n, allowed), |(mut file, left, allowed)| async move {
        if left == 0 {
            return Ok(None);
        }
        if !allowed() {
            return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        }
        let mut buf = vec![0u8; left.min(CHUNK) as usize];
        let got = file.read(&mut buf).await?;
        if got == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        buf.truncate(got);
        Ok(Some((buf, (file, left - got as u64, allowed))))
    });

    let mut res = Response::new(Body::from_stream(stream));
    let mime = mime_guess::from_path(path).first_or_octet_stream().to_string();
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&mime).unwrap_or(HeaderValue::from_static("application/octet-stream")),
    );
    h.insert(header::ETAG, HeaderValue::from_str(&tag).expect("hex"));
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(n));
    if partial {
        let v = format!("bytes {start}-{}/{len}", start + n - 1);
        h.insert(header::CONTENT_RANGE, HeaderValue::from_str(&v).expect("digits"));
        *res.status_mut() = StatusCode::PARTIAL_CONTENT;
    }
    res
}
