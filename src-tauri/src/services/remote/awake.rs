//! Keeps the computer from falling asleep by itself while a phone is looking.
//! The screen may still turn off, and the user can still send it to sleep.

use parking_lot::Mutex;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Longer than a pause: a video that is fully loaded asks for nothing either,
/// and a computer that fell asleep can't be woken from the phone.
const LINGER: Duration = Duration::from_secs(10 * 60);

/// Dropping it lets the computer sleep again.
type Hold = Box<dyn Send>;

struct Held {
    _hold: Hold,
    used: Instant,
}

pub struct Awake {
    held: Mutex<Option<Held>>,
    linger: Duration,
    hold: fn() -> Option<Hold>,
}

impl Awake {
    pub fn new() -> Arc<Self> {
        Self::with(LINGER, system::hold)
    }

    fn with(linger: Duration, hold: fn() -> Option<Hold>) -> Arc<Self> {
        Arc::new(Self { held: Mutex::new(None), linger, hold })
    }

    /// A paired phone got something just now.
    pub fn used(self: &Arc<Self>) {
        let mut held = self.held.lock();
        if let Some(h) = held.as_mut() {
            h.used = Instant::now();
            return;
        }
        let Some(hold) = (self.hold)() else { return };
        *held = Some(Held { _hold: hold, used: Instant::now() });
        tokio::spawn(self.clone().let_go());
    }

    async fn let_go(self: Arc<Self>) {
        loop {
            let left = {
                let mut held = self.held.lock();
                let Some(h) = held.as_ref() else { return };
                let left = self.linger.saturating_sub(h.used.elapsed());
                if left.is_zero() {
                    *held = None;
                    return;
                }
                left
            };
            tokio::time::sleep(left).await;
        }
    }

    /// The server was switched off.
    pub fn stop(&self) {
        *self.held.lock() = None;
    }
}

#[cfg(windows)]
mod system {
    use super::Hold;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Power::{PowerCreateRequest, PowerRequestSystemRequired, PowerSetRequest};
    use windows_sys::Win32::System::Threading::{REASON_CONTEXT, REASON_CONTEXT_0};

    const CONTEXT_VERSION: u32 = 0;
    const SIMPLE_STRING: u32 = 1;

    /// A request belongs to the process. `SetThreadExecutionState` would
    /// belong to whichever thread served the phone.
    struct Request(HANDLE);

    // SAFETY: a handle can be closed from any thread.
    unsafe impl Send for Request {}

    impl Drop for Request {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    pub fn hold() -> Option<Hold> {
        // Shown by `powercfg /requests`.
        let mut why: Vec<u16> = "A phone is viewing Trove\0".encode_utf16().collect();
        let context = REASON_CONTEXT {
            Version: CONTEXT_VERSION,
            Flags: SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 { SimpleReasonString: why.as_mut_ptr() },
        };
        // SAFETY: the text outlives the call, which copies it.
        let handle = unsafe { PowerCreateRequest(&context) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            log::warn!("keep awake: {}", std::io::Error::last_os_error());
            return None;
        }
        let request = Request(handle);
        if unsafe { PowerSetRequest(handle, PowerRequestSystemRequired) } == 0 {
            log::warn!("keep awake: {}", std::io::Error::last_os_error());
            return None;
        }
        Some(Box::new(request))
    }
}

#[cfg(not(windows))]
mod system {
    pub fn hold() -> Option<super::Hold> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI32, Ordering};

    static HOLDS: AtomicI32 = AtomicI32::new(0);

    struct Counted;
    impl Drop for Counted {
        fn drop(&mut self) {
            HOLDS.fetch_sub(1, Ordering::SeqCst);
        }
    }

    fn counted() -> Option<Hold> {
        HOLDS.fetch_add(1, Ordering::SeqCst);
        Some(Box::new(Counted))
    }

    #[tokio::test]
    async fn held_while_used_and_a_while_after() {
        let holds = || HOLDS.load(Ordering::SeqCst);
        let ms = |n| tokio::time::sleep(Duration::from_millis(n));
        let a = Awake::with(Duration::from_millis(300), counted);
        assert_eq!(holds(), 0);
        for _ in 0..4 {
            a.used();
            assert_eq!(holds(), 1, "one hold, however many requests");
            ms(150).await;
        }
        assert_eq!(holds(), 1);
        ms(500).await;
        assert_eq!(holds(), 0);

        a.used();
        assert_eq!(holds(), 1, "used again later");
        a.stop();
        assert_eq!(holds(), 0);
    }

    #[cfg(windows)]
    #[test]
    fn windows_takes_the_request() {
        assert!(system::hold().is_some());
    }
}
