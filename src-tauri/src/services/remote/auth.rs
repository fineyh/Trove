//! Who may look: one-time pairing codes and the phones that used one.
//!
//! A code is shown as a QR on the computer. A phone trades it for a device
//! token, kept in a cookie; here only the token's hash is kept. The list of
//! phones is in the main library, so it can't be read while the app is locked.

use crate::AppResult;
use parking_lot::Mutex;
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

pub const CODE_TTL: Duration = Duration::from_secs(2 * 60);
/// A phone not seen for this long has to pair again.
pub const DEVICE_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// "Last used" is written at most this often.
const SAVE_EVERY_MS: i64 = 10 * 60 * 1000;

fn secret<const N: usize>() -> String {
    let mut b = [0u8; N];
    OsRng.fill_bytes(&mut b);
    hex::encode(b)
}

fn hash(s: &str) -> String {
    blake3::hash(s.as_bytes()).to_hex().to_string()
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Device {
    /// Names the phone in the settings page; the token's hash stays here.
    pub id: String,
    pub name: String,
    hash: String,
    pub added_at: i64,
    pub last_seen: i64,
}

/// Where the list of phones is kept between runs.
pub struct Store {
    pub load: fn() -> AppResult<Vec<Device>>,
    pub save: fn(&[Device]) -> AppResult<()>,
}

#[derive(Default)]
struct Inner {
    /// Hash of the code on show and when it was made.
    code: Option<(String, Instant)>,
    /// None until read from the store.
    devices: Option<Vec<Device>>,
    saved_at: i64,
}

pub struct Auth {
    inner: Mutex<Inner>,
    /// One writer at a time, so an older list never lands on a newer one.
    saving: Mutex<()>,
    store: Store,
    code_ttl: Duration,
    device_ttl: Duration,
}

impl Auth {
    pub fn new(store: Store) -> Self {
        Self::with_ttl(store, CODE_TTL, DEVICE_TTL)
    }

    pub fn with_ttl(store: Store, code_ttl: Duration, device_ttl: Duration) -> Self {
        Self { inner: Mutex::default(), saving: Mutex::new(()), store, code_ttl, device_ttl }
    }

    fn fresh(&self, d: &Device) -> bool {
        now_ms() - d.last_seen < self.device_ttl.as_millis() as i64
    }

    // ─── the list ───────────────────────────────────────────────────────────

    pub fn is_loaded(&self) -> bool {
        self.inner.lock().devices.is_some()
    }

    /// Read the list if it hasn't been. Touches the database.
    pub fn ensure_loaded(&self) -> AppResult<()> {
        let _one = self.saving.lock();
        if self.is_loaded() {
            return Ok(());
        }
        let mut list = (self.store.load)()?;
        list.retain(|d| self.fresh(d));
        self.inner.lock().devices = Some(list);
        Ok(())
    }

    fn save(&self) -> AppResult<()> {
        let _one = self.saving.lock();
        let list = {
            let mut s = self.inner.lock();
            let Some(devices) = s.devices.as_mut() else { return Ok(()) };
            devices.retain(|d| self.fresh(d));
            devices.clone()
        };
        (self.store.save)(&list)?;
        self.inner.lock().saved_at = now_ms();
        Ok(())
    }

    /// "Last used" moved on enough to be written down.
    pub fn needs_save(&self) -> bool {
        let s = self.inner.lock();
        s.devices.iter().flatten().any(|d| d.last_seen - s.saved_at > SAVE_EVERY_MS)
    }

    pub fn save_seen(&self) {
        if let Err(e) = self.save() {
            log::warn!("save paired phones: {e}");
        }
    }

    /// The paired phones, last used first. Touches the database.
    pub fn devices(&self) -> AppResult<Vec<Device>> {
        self.ensure_loaded()?;
        let mut list = self.inner.lock().devices.clone().unwrap_or_default();
        list.retain(|d| self.fresh(d));
        list.sort_by_key(|d| std::cmp::Reverse(d.last_seen));
        Ok(list)
    }

    /// Takes effect at once, also for a video on its way.
    pub fn remove(&self, id: &str) -> AppResult<()> {
        self.ensure_loaded()?;
        if let Some(list) = self.inner.lock().devices.as_mut() {
            list.retain(|d| d.id != id);
        }
        self.save()
    }

    // ─── pairing ────────────────────────────────────────────────────────────

    /// Make a new code; the one before stops working.
    pub fn new_code(&self) -> String {
        let code = secret::<16>();
        self.inner.lock().code = Some((hash(&code), Instant::now()));
        code
    }

    pub fn clear_code(&self) {
        self.inner.lock().code = None;
    }

    /// Trade a code for a device token. Works once per code. Touches the
    /// database.
    pub fn redeem(&self, code: &str, name: &str) -> Option<String> {
        self.ensure_loaded().ok()?;
        let token = {
            let mut s = self.inner.lock();
            let (want, at) = s.code.as_ref()?;
            if at.elapsed() >= self.code_ttl || hash(code) != *want {
                return None;
            }
            s.code = None;
            let token = secret::<32>();
            let now = now_ms();
            s.devices.as_mut()?.push(Device {
                id: secret::<8>(),
                name: name.to_string(),
                hash: hash(&token),
                added_at: now,
                last_seen: now,
            });
            token
        };
        // Not written: the phone works until Trove closes, then scans again.
        self.save_seen();
        Some(token)
    }

    /// Is this a paired phone? Counts as a use. Memory only, so it can be
    /// asked for every piece of a video.
    pub fn check(&self, token: &str) -> bool {
        let want = hash(token);
        let mut s = self.inner.lock();
        match s.devices.iter_mut().flatten().find(|d| d.hash == want) {
            Some(d) if self.fresh(d) => {
                d.last_seen = now_ms();
                true
            }
            _ => false,
        }
    }
}

/// What to call a device in the list, from its User-Agent. Chrome on Android
/// hides the model ("K"), other browsers may give it. An iPad says it is a
/// Mac, but no Mac has a touch screen.
pub fn device_name(ua: &str, touch: bool) -> String {
    if touch && ua.contains("Macintosh") {
        return "iPad".into();
    }
    for (mark, name) in [("iPhone", "iPhone"), ("iPad", "iPad")] {
        if ua.contains(mark) {
            return name.into();
        }
    }
    if let Some((_, rest)) = ua.split_once("Android") {
        let inside = rest.split(')').next().unwrap_or_default();
        let model = inside.split(';').nth(1).unwrap_or_default();
        let model = model.split(" Build").next().unwrap_or_default().trim();
        let model: String = model.chars().filter(|c| !c.is_control()).take(40).collect();
        // Firefox says only what kind of device it is.
        let known = model.len() > 1 && !matches!(model.as_str(), "Mobile" | "Tablet");
        return if known { model } else { "Android".into() };
    }
    for (mark, name) in [("Macintosh", "Mac"), ("Windows", "Windows")] {
        if ua.contains(mark) {
            return name.into();
        }
    }
    "未知设备".into()
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    /// Forgets everything; for tests that don't look at what is kept.
    pub fn no_store() -> Store {
        Store { load: || Ok(Vec::new()), save: |_| Ok(()) }
    }

    #[test]
    fn a_code_works_once() {
        let a = Auth::new(no_store());
        assert!(a.redeem("", "x").is_none(), "no code on show");
        let code = a.new_code();
        assert!(a.redeem("wrong", "x").is_none());
        let token = a.redeem(&code, "x").expect("a wrong guess must not use it up");
        assert!(a.redeem(&code, "x").is_none());
        assert!(a.check(&token));
        assert!(!a.check(&code));
        let id = a.devices().unwrap()[0].id.clone();
        a.remove(&id).unwrap();
        assert!(!a.check(&token));
    }

    #[test]
    fn a_new_code_replaces_the_old() {
        let a = Auth::new(no_store());
        let old = a.new_code();
        let new = a.new_code();
        assert!(a.redeem(&old, "x").is_none());
        assert!(a.redeem(&new, "x").is_some());
        let unused = a.new_code();
        a.clear_code();
        assert!(a.redeem(&unused, "x").is_none());
    }

    #[test]
    fn codes_and_devices_expire() {
        let a = Auth::with_ttl(no_store(), Duration::ZERO, DEVICE_TTL);
        let code = a.new_code();
        assert!(a.redeem(&code, "x").is_none());

        let a = Auth::with_ttl(no_store(), CODE_TTL, Duration::ZERO);
        let code = a.new_code();
        let token = a.redeem(&code, "x").unwrap();
        assert!(!a.check(&token));
        assert!(a.devices().unwrap().is_empty());
    }

    #[test]
    fn phones_survive_a_restart() {
        static KEPT: Mutex<Vec<Device>> = Mutex::new(Vec::new());
        let store = || Store {
            load: || Ok(KEPT.lock().clone()),
            save: |d| {
                *KEPT.lock() = d.to_vec();
                Ok(())
            },
        };
        let a = Auth::new(store());
        let c1 = a.new_code();
        let first = a.redeem(&c1, "iPhone").unwrap();
        let c2 = a.new_code();
        let second = a.redeem(&c2, "iPad").unwrap();
        assert!(!KEPT.lock().iter().any(|d| d.hash == first), "the token itself must not be kept");

        let b = Auth::new(store());
        assert!(!b.check(&first), "nothing is known before the list is read");
        b.ensure_loaded().unwrap();
        assert!(b.check(&first) && b.check(&second));
        let ipad = b.devices().unwrap().into_iter().find(|d| d.name == "iPad").unwrap();
        b.remove(&ipad.id).unwrap();

        // Unused for longer than allowed.
        KEPT.lock()[0].last_seen -= DEVICE_TTL.as_millis() as i64 + 1;
        let c = Auth::new(store());
        c.ensure_loaded().unwrap();
        assert!(!c.check(&first) && !c.check(&second));
    }

    #[test]
    fn names_from_browsers() {
        for (ua, want) in [
            ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15", "iPhone"),
            ("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/131.0.0.0", "Android"),
            ("Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36", "Pixel 8"),
            ("Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0", "Android"),
            ("curl/8", "未知设备"),
        ] {
            assert_eq!(device_name(ua, false), want, "{ua}");
        }
        let mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
        assert_eq!((device_name(mac, false), device_name(mac, true)), ("Mac".into(), "iPad".into()));
    }
}
