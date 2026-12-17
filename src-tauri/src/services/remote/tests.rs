//! The server end to end: a real socket, an in-memory library, real files.

use super::auth::tests::no_store;
use super::*;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct Fixture {
    remote: Arc<Remote>,
    addr: SocketAddr,
    lib: String,
    hidden: String,
    dir: PathBuf,
    stop: Option<oneshot::Sender<()>>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        db::close(&self.lib);
        db::close(&self.hidden);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn space(id: &str) -> Space {
    Space { id: id.into(), name: "测试".into(), icon: None, color: None }
}

/// One conversation; one media row per (file name, kind).
fn fill(lib: &str, mount: &Path, files: &[(&str, &str)]) {
    db::with_lib(lib, |c| {
        c.execute(
            "INSERT INTO volumes (id, platform_id, last_mount, online, created_at) VALUES (1, 'v', ?1, 1, 0)",
            [mount.to_string_lossy()],
        )?;
        c.execute(
            "INSERT INTO conversations (id, name, kind, created_at, updated_at) VALUES (1, '相册', 'manual', 0, 0)",
            [],
        )?;
        for (i, (name, kind)) in files.iter().enumerate() {
            let id = i as i64 + 1;
            let size = std::fs::metadata(mount.join(name)).map(|m| m.len() as i64).unwrap_or(0);
            c.execute(
                "INSERT INTO media (id, volume_id, relpath, size_bytes, mtime, blake3, kind)
                 VALUES (?1, 1, ?2, ?3, 0, ?2, ?4)",
                rusqlite::params![id, name, size, kind],
            )?;
            c.execute("INSERT INTO messages (conv_id, media_id, created_at) VALUES (1, ?1, ?1)", [id])?;
        }
        Ok(())
    })
    .unwrap();
}

/// App-wide settings live in the main library; one for all tests here.
fn main_library() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        db::open_for_test("remote-main");
        db::set_main("remote-main");
    });
}

async fn fixture(unlocked: fn() -> bool) -> Fixture {
    static N: AtomicUsize = AtomicUsize::new(0);
    main_library();
    let n = format!("{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed));
    let dir = std::env::temp_dir().join(format!("trove-remote-{n}"));
    std::fs::create_dir_all(&dir).unwrap();
    // Big enough to still be on its way when the test locks the space.
    std::fs::write(dir.join("a.mp4"), (0..64 * 1024 * 1024u32).map(|i| i as u8).collect::<Vec<_>>()).unwrap();
    std::fs::write(dir.join("empty.mp4"), b"").unwrap();
    std::fs::write(dir.join("notes.html"), b"<script>alert(1)</script>").unwrap();
    std::fs::write(dir.join("x.svg"), b"<svg xmlns='http://www.w3.org/2000/svg'/>").unwrap();

    let (lib, hidden) = (format!("remote-{n}"), format!("remote-hidden-{n}"));
    for l in [&lib, &hidden] {
        db::open_for_test(l);
        fill(
            l,
            &dir,
            &[("a.mp4", "video"), ("empty.mp4", "video"), ("notes.html", "other"), ("x.svg", "image"), ("gone.mp4", "video")],
        );
    }
    let opened = lib.clone();
    let remote = Arc::new(Remote::new(
        Arc::new(Auth::new(no_store())),
        Box::new(move || vec![space(&opened), space("no-such-space")]),
        unlocked,
        Box::new(|p| (p == "mobile.html").then(|| (b"page".to_vec(), "text/html".into()))),
    ));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    tokio::spawn(serve(remote.clone(), listener, stopped));
    Fixture { remote, addr, lib, hidden, dir, stop: Some(stop) }
}

impl Fixture {
    async fn send(&self, head: &str) -> (u16, String, Vec<u8>) {
        let mut s = TcpStream::connect(self.addr).await.unwrap();
        s.write_all(head.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        // A connection cut off half way is an answer too.
        let _ = s.read_to_end(&mut out).await;
        let end = out.windows(4).position(|w| w == b"\r\n\r\n").expect("headers");
        let head = String::from_utf8_lossy(&out[..end]).to_ascii_lowercase();
        let code = head.split(' ').nth(1).unwrap().parse().unwrap();
        (code, head, out[end + 4..].to_vec())
    }

    fn request(&self, path: &str, token: &str, extra: &str) -> String {
        format!(
            "GET {path} HTTP/1.1\r\nHost: {}\r\nCookie: a=b; trove_device={token}\r\n{extra}Connection: close\r\n\r\n",
            self.addr
        )
    }

    async fn get(&self, path: &str, token: &str) -> (u16, String, Vec<u8>) {
        self.send(&self.request(path, token, "")).await
    }

    async fn pair(&self, code: &str) -> (u16, String, Vec<u8>) {
        let body = format!("{{\"code\":\"{code}\"}}");
        self.send(&format!(
            "POST /api/pair HTTP/1.1\r\nHost: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            self.addr,
            body.len()
        ))
        .await
    }

    async fn paired(&self) -> String {
        let code = self.remote.auth.new_code();
        let (status, head, _) = self.pair(&code).await;
        assert_eq!(status, 204);
        assert!(head.contains("httponly") && head.contains("samesite=strict"));
        head.split("trove_device=").nth(1).unwrap().split(';').next().unwrap().to_string()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_without_pairing() {
    let f = fixture(|| true).await;
    let l = &f.lib;
    for p in [
        "/api/spaces".to_string(),
        format!("/api/{l}/conversations"),
        format!("/api/{l}/conversations/1/messages"),
        format!("/api/{l}/conversations/1/media"),
        format!("/m/{l}/avatar/1"),
        format!("/m/{l}/thumb/1"),
        format!("/m/{l}/preview/4"),
        format!("/m/{l}/media/1"),
    ] {
        assert_eq!(f.get(&p, "").await.0, 401, "{p}");
        assert_eq!(f.get(&p, "made-up").await.0, 401, "{p}");
    }
    // The page itself has to load so it can say what to do.
    assert_eq!(f.get("/", "").await.0, 200);
    assert_eq!(f.get("/assets/../Cargo.toml", "").await.0, 404);

    let code = f.remote.auth.new_code();
    assert_eq!(f.pair("wrong").await.0, 401);
    assert_eq!(f.pair(&code).await.0, 204);
    assert_eq!(f.pair(&code).await.0, 401, "a code works once");
}

#[tokio::test(flavor = "multi_thread")]
async fn spaces_that_are_not_open_look_the_same_as_none() {
    let f = fixture(|| true).await;
    let t = f.paired().await;
    let (status, _, body) = f.get("/api/spaces", &t).await;
    let body = String::from_utf8(body).unwrap();
    assert_eq!(status, 200);
    assert!(body.contains(&f.lib) && !body.contains("no-such-space") && !body.contains("keyfile"));

    assert_eq!(f.get(&format!("/m/{}/media/2", f.lib), &t).await.0, 200);
    let made_up = f.get("/m/nothing/media/2", &t).await;
    let hidden = f.get(&format!("/m/{}/media/2", f.hidden), &t).await;
    db::close(&f.lib);
    let locked = f.get(&format!("/m/{}/media/2", f.lib), &t).await;
    assert_eq!(made_up.0, 404);
    // The date header may tick over between requests.
    let strip = |h: &str| h.lines().filter(|l| !l.starts_with("date:")).collect::<Vec<_>>().join("\n");
    for other in [hidden, locked] {
        assert_eq!((strip(&made_up.1), &made_up.2), (strip(&other.1), &other.2));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn lists_page_and_carry_no_paths() {
    let f = fixture(|| true).await;
    let t = f.paired().await;
    let (status, _, body) = f.get(&format!("/api/{}/conversations", f.lib), &t).await;
    let list = String::from_utf8(body).unwrap();
    assert_eq!(status, 200, "{list}");
    assert!(list.contains("相册"));

    let p = format!("/api/{}/conversations/1/media", f.lib);
    let (status, _, body) = f.get(&format!("{p}?limit=3"), &t).await;
    let page: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let ids = |v: &serde_json::Value| {
        v["items"].as_array().unwrap().iter().map(|m| m["id"].as_i64().unwrap()).collect::<Vec<_>>()
    };
    assert_eq!((status, ids(&page), page["more"].as_bool()), (200, vec![3, 4, 5], Some(true)));
    let (_, _, rest) = f.get(&format!("{p}?limit=3&beforeAt=3&beforeId=3"), &t).await;
    let rest: serde_json::Value = serde_json::from_slice(&rest).unwrap();
    assert_eq!((ids(&rest), rest["more"].as_bool()), (vec![1, 2], Some(false)));

    // Messages include the text ones, which the media list leaves out.
    db::with_lib(&f.lib, |c| {
        c.execute("INSERT INTO messages (conv_id, caption, created_at) VALUES (1, '你好', 9)", [])?;
        Ok(())
    })
    .unwrap();
    let (_, _, all) = f.get(&format!("/api/{}/conversations/1/messages?limit=2", f.lib), &t).await;
    let all: serde_json::Value = serde_json::from_slice(&all).unwrap();
    assert_eq!((ids(&all), all["items"][1]["caption"].as_str()), (vec![5, 6], Some("你好")));

    let folder = f.dir.file_name().unwrap().to_string_lossy().to_string();
    for text in [list, page.to_string()] {
        assert!(!text.contains(&folder), "a disk path got out");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn ranges() {
    let f = fixture(|| true).await;
    let t = f.paired().await;
    let p = format!("/m/{}/media/1", f.lib);
    let len = 64 * 1024 * 1024u64;
    let ask = |r: &str| f.request(&p, &t, &format!("Range: bytes={r}\r\n"));

    // What an iPhone asks first.
    let (status, head, body) = f.send(&ask("0-1")).await;
    assert_eq!((status, body.as_slice()), (206, &[0u8, 1][..]));
    assert!(head.contains(&format!("content-range: bytes 0-1/{len}")) && head.contains("content-length: 2"));
    assert!(head.contains("content-type: video/mp4") && head.contains("cache-control: no-store"));

    let (status, head, body) = f.send(&ask(&format!("{}-", len - 3))).await;
    assert_eq!((status, body.as_slice()), (206, &[253u8, 254, 255][..]));
    assert!(head.contains(&format!("content-range: bytes {}-{}/{len}", len - 3, len - 1)));

    // Pieces are only put together while the file is the same.
    let tag = head.lines().find_map(|l| l.strip_prefix("etag: ")).expect("etag").to_string();
    for (known, want) in [(tag.as_str(), 206), ("\"other\"", 200)] {
        let extra = format!("Range: bytes=0-1\r\nIf-Range: {known}\r\n");
        assert_eq!(f.send(&f.request(&p, &t, &extra)).await.0, want, "{known}");
    }

    // More than the desktop protocol's 4 MB slice, in one answer.
    let (_, _, body) = f.send(&ask("10-9000009")).await;
    assert_eq!(body.len(), 9_000_000);
    assert!(body.iter().enumerate().all(|(i, b)| *b == (i + 10) as u8));

    assert_eq!(f.send(&ask(&format!("{len}-"))).await.0, 416);
    assert_eq!(f.get(&p, &t).await.2.len() as u64, len);
    let empty = format!("/m/{}/media/2", f.lib);
    assert_eq!(f.get(&empty, &t).await.0, 200);
    assert_eq!(f.send(&f.request(&empty, &t, "Range: bytes=0-1\r\n")).await.0, 416);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_video_is_cut_off_at_once() {
    for how in ["lock the space", "remove the phone", "switch off"] {
        let mut f = fixture(|| true).await;
        let t = f.paired().await;
        let mut s = TcpStream::connect(f.addr).await.unwrap();
        s.write_all(f.request(&format!("/m/{}/media/1", f.lib), &t, "").as_bytes()).await.unwrap();
        let mut first = vec![0u8; 100_000];
        s.read_exact(&mut first).await.unwrap();
        match how {
            "lock the space" => db::close(&f.lib),
            "remove the phone" => {
                let phones = f.remote.auth.devices().unwrap();
                f.remote.auth.remove(&phones[0].id).unwrap();
            }
            _ => {
                f.remote.turn_off();
                f.stop.take();
            }
        }
        let mut rest = Vec::new();
        let _ = s.read_to_end(&mut rest).await;
        assert!(rest.len() < 32 * 1024 * 1024, "{how}: got {} more bytes", rest.len());
        if how == "switch off" {
            assert!(TcpStream::connect(f.addr).await.is_err(), "still listening");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn phones_are_named_and_their_cookie_renewed() {
    let f = fixture(|| true).await;
    let t = f.paired().await;
    let (_, head, _) = f.get("/api/spaces", &t).await;
    assert!(head.contains(&format!("trove_device={t};")) && head.contains("max-age=2592000"));
    assert!(!f.get("/api/spaces", "made-up").await.1.contains("set-cookie"));

    let code = f.remote.auth.new_code();
    let body = format!("{{\"code\":\"{code}\"}}");
    let ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)";
    let post = |cookie: &str| {
        format!(
            "POST /api/pair HTTP/1.1\r\nHost: {}\r\nUser-Agent: {ua}\r\n{cookie}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            f.addr,
            body.len()
        )
    };
    // Already in: no second entry, and the code stays good for another phone.
    assert_eq!(f.send(&post(&format!("Cookie: trove_device={t}\r\n"))).await.0, 204);
    assert_eq!(f.remote.auth.devices().unwrap().len(), 1);
    assert_eq!(f.send(&post("")).await.0, 204);
    let names: Vec<String> = f.remote.auth.devices().unwrap().into_iter().map(|d| d.name).collect();
    assert_eq!(names.len(), 2);
    assert!(names.contains(&"iPhone".to_string()));
}

/// The settings table is one for all tests, so this is the only one using it.
#[test]
fn lists_are_kept_in_the_main_library() {
    main_library();
    assert!(service::read_list::<String>("remote_test").unwrap().is_empty());
    service::write_list("remote_test", &["a", "b"]).unwrap();
    service::write_list("remote_test", &["b"]).unwrap();
    assert_eq!(service::read_list::<String>("remote_test").unwrap(), ["b"]);
    // Damaged: nobody gets in, rather than an error on every page.
    assert!(service::read_list::<u64>("remote_test").unwrap().is_empty());
    let shown = crate::commands::settings::get_all_settings().unwrap();
    assert!(!shown.contains_key("remote_test"));
}

#[tokio::test(flavor = "multi_thread")]
async fn only_media_files_are_served() {
    let f = fixture(|| true).await;
    let t = f.paired().await;
    let m = |id: u8| format!("/m/{}/media/{id}", f.lib);
    assert_eq!(f.get(&m(3), &t).await.0, 404, "an HTML file could run scripts here");
    assert_eq!(f.get(&m(5), &t).await.0, 404, "missing file");
    assert_eq!(f.get(&m(99), &t).await.0, 404);
    let (status, head, _) = f.get(&m(4), &t).await;
    assert_eq!(status, 200);
    assert!(head.contains("sandbox") && head.contains("nosniff"), "SVG must not run scripts");
    assert!(head.contains("cross-origin-resource-policy: same-origin"));
}

#[tokio::test(flavor = "multi_thread")]
async fn avatars_come_from_the_library_only() {
    let f = fixture(|| true).await;
    let t = f.paired().await;
    let p = format!("/m/{}/avatar/1", f.lib);
    let set = |path: &str, data: Option<&[u8]>| {
        db::with_lib(&f.lib, |c| {
            c.execute("UPDATE conversations SET avatar_path = ?1, avatar_data = ?2", rusqlite::params![path, data])?;
            Ok(())
        })
        .unwrap();
    };
    assert_eq!(f.get(&p, &t).await.0, 404, "none chosen");
    set("blob", Some(b"pic"));
    assert_eq!(f.get(&p, &t).await.2, b"pic");
    // Left over from before v7: a path on the computer.
    set(&f.dir.join("x.svg").to_string_lossy(), None);
    assert_eq!(f.get(&p, &t).await.0, 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn domain_names_are_refused() {
    let f = fixture(|| true).await;
    let (status, ..) = f.send("GET / HTTP/1.1\r\nHost: evil.example:47632\r\nConnection: close\r\n\r\n").await;
    assert_eq!(status, 403);
}

#[tokio::test(flavor = "multi_thread")]
async fn app_lock_shuts_everything_but_the_page() {
    let f = fixture(|| false).await;
    let code = f.remote.auth.new_code();
    assert_eq!(f.pair(&code).await.0, 423);
    assert_eq!(f.get("/api/spaces", "").await.0, 423);
    assert_eq!(f.get("/", "").await.0, 200);
}

/// A phone fetches these when it puts the page on its home screen, maybe
/// without the cookie and while the app is locked.
#[tokio::test(flavor = "multi_thread")]
async fn home_screen_icon_for_anyone() {
    let f = fixture(|| false).await;
    let (status, head, body) = f.get("/manifest.webmanifest", "").await;
    assert_eq!(status, 200);
    assert!(head.contains("content-type: application/manifest+json"));
    let m: serde_json::Value = serde_json::from_slice(&body).unwrap();
    for icon in m["icons"].as_array().unwrap() {
        let (status, head, png) = f.get(icon["src"].as_str().unwrap(), "").await;
        assert_eq!(status, 200);
        assert!(head.contains("content-type: image/png") && png.starts_with(b"\x89PNG"));
    }
    assert_eq!(f.get("/icons/apple-touch-icon.png", "").await.0, 200);
    assert_eq!(f.get("/icons/source-web.svg", "").await.0, 404);
}

/// Try the phone's page without the app or a real library, on this computer
/// only. Every `<id>.sql` in `TROVE_REMOTE_DIR` is a space: it fills an empty
/// library whose volume 1 is that folder, and its first line is the name and
/// colour (`-- name|color`). Thumbnails are in `thumbs/<id>/<media id>.jpg`.
/// `cargo test remote::tests::demo -- --ignored --nocapture`
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn demo() {
    let Ok(dir) = std::env::var("TROVE_REMOTE_DIR") else { return };
    let dir = PathBuf::from(dir);
    main_library();
    let mut spaces = Vec::new();
    for file in std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().path()) {
        if file.extension().is_none_or(|e| e != "sql") {
            continue;
        }
        let id = file.file_stem().unwrap().to_string_lossy().to_string();
        let sql = std::fs::read_to_string(&file).unwrap();
        let (name, color) = sql.lines().next().unwrap().trim_start_matches("-- ").split_once('|').unwrap();
        spaces.push(Space { name: name.into(), color: Some(color.into()), ..space(&id) });
        db::open_for_test(&id);
        db::with_lib(&id, |c| {
            c.execute(
                "INSERT INTO volumes (id, platform_id, last_mount, online, created_at) VALUES (1, 'v', ?1, 1, 0)",
                [dir.to_string_lossy()],
            )?;
            c.execute_batch(&sql)?;
            for thumb in std::fs::read_dir(dir.join("thumbs").join(&id)).into_iter().flatten().map(|e| e.unwrap().path()) {
                let media: i64 = thumb.file_stem().unwrap().to_string_lossy().parse().unwrap();
                c.execute(
                    "INSERT INTO thumbs SELECT ?1, ?2, 'image/jpeg', 320, 320, 0",
                    rusqlite::params![media, std::fs::read(&thumb).unwrap()],
                )?;
            }
            Ok(())
        })
        .unwrap();
    }
    let dist = Path::new(env!("CARGO_MANIFEST_DIR")).join("../dist");
    let listed = spaces.clone();
    let remote = Arc::new(Remote::new(
        Arc::new(Auth::new(no_store())),
        Box::new(move || listed.clone()),
        || true,
        Box::new(move |p| {
            let mime = mime_guess::from_path(p).first_or_octet_stream().to_string();
            std::fs::read(dist.join(p)).ok().map(|b| (b, mime))
        }),
    ));
    // Another port while the app itself is running.
    let port: u16 = std::env::var("TROVE_REMOTE_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(PORT);
    println!("http://localhost:{port}/#p={}", remote.auth.new_code());
    // Lock the spaces by creating this file, to see what the phone does.
    let lock = dir.join("lock");
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            if lock.exists() {
                spaces.iter().for_each(|s| db::close(&s.id));
                println!("locked");
                return;
            }
        }
    });
    let (_stop, stopped) = oneshot::channel();
    serve(remote, TcpListener::bind(("127.0.0.1", port)).await.unwrap(), stopped).await.unwrap();
}
