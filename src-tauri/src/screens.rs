//! The app's own screen list and a debounced "screens changed" notification.
//! On macOS the list comes from NSScreen, because Tauri's `available_monitors()` is sometimes empty
//! (seen at startup on the dev Mac). Elsewhere it is built from Tauri's monitors.
use crate::geometry::Rect;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::AppHandle;

/// One display. `frame` and `work` are physical px in the space Tauri uses for monitor positions
/// (origin at the primary screen's top-left, y down). `work` leaves out the menu bar, Dock and taskbar.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Screen { pub id: u32, pub frame: Rect, pub work: Rect, pub scale: f64, pub primary: bool }

/// One NSScreen in Cocoa space: points, origin at the primary screen's bottom-left, y up.
/// Rects are (x, y, width, height).
#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) struct NsScreen { pub id: u32, pub frame: (f64, f64, f64, f64), pub visible: (f64, f64, f64, f64), pub scale: f64 }

/// `screens[0]` is the primary screen (the one with the menu bar). A rect's top-left in physical px is
/// its top-left in points relative to the primary's top-left, times the screen's scale (the formula tao
/// uses for `Monitor::position()`); its size is the size in points times the scale.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn from_ns(screens: &[NsScreen]) -> Vec<Screen> {
    let Some(first) = screens.first() else { return Vec::new() };
    let primary_top = first.frame.1 + first.frame.3;
    let px = |r: (f64, f64, f64, f64), scale: f64| Rect {
        x: (r.0 * scale).round() as i32,
        y: ((primary_top - (r.1 + r.3)) * scale).round() as i32,
        w: (r.2 * scale).round() as i32,
        h: (r.3 * scale).round() as i32,
    };
    screens.iter().enumerate().map(|(i, s)| Screen {
        id: s.id, frame: px(s.frame, s.scale), work: px(s.visible, s.scale), scale: s.scale, primary: i == 0,
    }).collect()
}

/// Calls `f` once, `delay` after the last `trigger`; a trigger inside the delay restarts the wait.
#[derive(Clone)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) struct Debounce { generation: Arc<AtomicU64>, delay: Duration, f: Arc<dyn Fn() + Send + Sync> }

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl Debounce {
    pub(crate) fn new(delay: Duration, f: impl Fn() + Send + Sync + 'static) -> Self {
        Self { generation: Arc::new(AtomicU64::new(0)), delay, f: Arc::new(f) }
    }
    pub(crate) fn trigger(&self) {
        let mine = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let (generation, delay, f) = (self.generation.clone(), self.delay, self.f.clone());
        std::thread::spawn(move || {
            std::thread::sleep(delay);
            if generation.load(Ordering::SeqCst) == mine { f(); }
        });
    }
}

/// A screen change must stay quiet this long before `on_change` calls back.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const SETTLE: Duration = Duration::from_millis(500);

/// Everything registered with `on_change`; one observer (or poller) serves them all.
static CALLBACKS: Mutex<Vec<Arc<dyn Fn() + Send + Sync>>> = Mutex::new(Vec::new());

fn notify() {
    let callbacks: Vec<_> = CALLBACKS.lock().unwrap_or_else(|e| e.into_inner()).clone();
    for f in callbacks { f(); }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use crate::{diag, main_thread};
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{NSObjectProtocol, ProtocolObject};
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplicationDidChangeScreenParametersNotification, NSScreen};
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSNumber, NSString};
    use std::cell::RefCell;
    use std::ptr::NonNull;
    use std::sync::{OnceLock, RwLock};

    /// An NSScreen with where it lands in physical px.
    #[derive(Clone, Copy, Debug, PartialEq)]
    pub(crate) struct Placed { pub ns: NsScreen, pub screen: Screen }

    pub(crate) fn place(ns: &[NsScreen]) -> Vec<Placed> {
        from_ns(ns).into_iter().zip(ns).map(|(screen, ns)| Placed { ns: *ns, screen }).collect()
    }

    /// Read from any thread on every pointer event; written on the main thread when the screens change.
    static CACHE: RwLock<Vec<Placed>> = RwLock::new(Vec::new());
    static DEBOUNCE: OnceLock<Debounce> = OnceLock::new();

    thread_local! {
        // Main thread only; keeps the one observer registered.
        static OBSERVER: RefCell<Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>> = const { RefCell::new(None) };
    }

    /// Runs `f` on the cached screens (empty until `watch` has run).
    pub(crate) fn with_cache<R>(f: impl FnOnce(&[Placed]) -> R) -> R {
        f(&CACHE.read().unwrap_or_else(|e| e.into_inner()))
    }

    /// Every NSScreen, primary first. Main thread only.
    pub(crate) fn ns_screens(mtm: MainThreadMarker) -> Vec<NsScreen> {
        let key = NSString::from_str("NSScreenNumber");
        NSScreen::screens(mtm).iter().enumerate().map(|(i, s)| {
            let (f, v) = (s.frame(), s.visibleFrame());
            let id = s.deviceDescription().objectForKey(&key)
                .and_then(|n| n.downcast::<NSNumber>().ok())
                .map(|n| n.unsignedIntValue())
                .unwrap_or(i as u32);
            NsScreen {
                id,
                frame: (f.origin.x, f.origin.y, f.size.width, f.size.height),
                visible: (v.origin.x, v.origin.y, v.size.width, v.size.height),
                scale: s.backingScaleFactor(),
            }
        }).collect()
    }

    fn refresh(mtm: MainThreadMarker) {
        let placed = place(&ns_screens(mtm));
        diag::log(format!("screens: {}", placed.iter().map(|p| format!(
            "[pt x={} y={} w={} h={} scale={} -> px x={} y={}]",
            p.ns.frame.0, p.ns.frame.1, p.ns.frame.2, p.ns.frame.3, p.ns.scale, p.screen.frame.x, p.screen.frame.y)).collect::<Vec<_>>().join(" ")));
        *CACHE.write().unwrap_or_else(|e| e.into_inner()) = placed;
    }

    /// Fills the cache and keeps it current with one screen-change observer. Idempotent; main thread only.
    /// The cache refreshes at once on each notification; only the `on_change` callbacks wait for 500 ms of quiet.
    pub(crate) fn watch(mtm: MainThreadMarker) {
        OBSERVER.with(|o| {
            if o.borrow().is_some() { return; }
            let debounce = DEBOUNCE.get_or_init(|| Debounce::new(SETTLE, notify)).clone();
            let block = RcBlock::new(move |_: NonNull<NSNotification>| {
                // Posted on the main thread.
                if let Some(mtm) = MainThreadMarker::new() { refresh(mtm); }
                debounce.trigger();
            });
            // SAFETY: valid name, no object filter, delivered on the posting (main) thread.
            let token = unsafe {
                NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                    Some(NSApplicationDidChangeScreenParametersNotification), None, None, &block)
            };
            *o.borrow_mut() = Some(token);
        });
        refresh(mtm);
    }

    pub(super) fn list(app: &AppHandle) -> Vec<Screen> {
        match main_thread::run_sync(app, || MainThreadMarker::new().map(ns_screens).unwrap_or_default()) {
            Ok(ns) => from_ns(&ns),
            Err(e) => { diag::log(format!("screens: {e}")); Vec::new() }
        }
    }

    pub(super) fn install(app: &AppHandle) {
        if let Err(e) = main_thread::run_sync(app, || { if let Some(mtm) = MainThreadMarker::new() { watch(mtm); } }) {
            diag::log(format!("screens: observer not installed: {e}"));
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) use mac::{watch, with_cache, Placed};
#[cfg(all(target_os = "macos", test))]
pub(crate) use mac::place;

#[cfg(not(target_os = "macos"))]
fn from_monitors(app: &AppHandle) -> Vec<Screen> {
    let rect = |p: &tauri::PhysicalPosition<i32>, s: &tauri::PhysicalSize<u32>| Rect { x: p.x, y: p.y, w: s.width as i32, h: s.height as i32 };
    let mut monitors = app.available_monitors().unwrap_or_default();
    let primary = app.primary_monitor().ok().flatten();
    if let Some(p) = &primary {
        // Primary first; a missing list still yields the primary.
        match monitors.iter().position(|m| m.position() == p.position() && m.size() == p.size()) {
            Some(i) => monitors.swap(0, i),
            None => monitors.insert(0, p.clone()),
        }
    }
    monitors.iter().enumerate().map(|(i, m)| {
        let wa = m.work_area();
        Screen {
            id: i as u32,
            frame: rect(m.position(), m.size()),
            work: rect(&wa.position, &wa.size),
            scale: m.scale_factor(),
            primary: i == 0,
        }
    }).collect()
}

/// Every screen, the primary first. Never empty unless the OS reports no display at all.
pub fn list(app: &AppHandle) -> Vec<Screen> {
    #[cfg(target_os = "macos")]
    let screens = mac::list(app);
    #[cfg(not(target_os = "macos"))]
    let screens = from_monitors(app);
    if !screens.is_empty() { return screens; }
    // Last resort: the one monitor Tauri names as primary.
    app.primary_monitor().ok().flatten().map(|m| {
        let wa = m.work_area();
        let r = |p: &tauri::PhysicalPosition<i32>, s: &tauri::PhysicalSize<u32>| Rect { x: p.x, y: p.y, w: s.width as i32, h: s.height as i32 };
        Screen { id: 0, frame: r(m.position(), m.size()), work: r(&wa.position, &wa.size), scale: m.scale_factor(), primary: true }
    }).into_iter().collect()
}

/// Calls `f` once after the screen layout changed and stayed unchanged for 500 ms.
/// May be called any number of times; all callbacks share one observer.
pub fn on_change(app: &AppHandle, f: impl Fn() + Send + Sync + 'static) {
    CALLBACKS.lock().unwrap_or_else(|e| e.into_inner()).push(Arc::new(f));
    #[cfg(target_os = "macos")]
    mac::install(app);
    #[cfg(not(target_os = "macos"))]
    {
        static POLLER: std::sync::Once = std::sync::Once::new();
        let app = app.clone();
        // No OS notification here yet (Windows gets one in a later task): compare the list every 30 s.
        POLLER.call_once(move || {
            std::thread::spawn(move || {
                let mut last = list(&app);
                loop {
                    std::thread::sleep(Duration::from_secs(30));
                    let now = list(&app);
                    if now != last { last = now; notify(); }
                }
            });
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn r(x: i32, y: i32, w: i32, h: i32) -> Rect { Rect { x, y, w, h } }
    fn ns(id: u32, frame: (f64, f64, f64, f64), visible: (f64, f64, f64, f64), scale: f64) -> NsScreen { NsScreen { id, frame, visible, scale } }

    #[test] fn primary_with_a_screen_to_its_left() {
        // Primary 2560x1080 @1x with a 30 pt menu bar, a 1920x1080 @1x screen to its left.
        let s = from_ns(&[ns(1, (0., 0., 2560., 1080.), (0., 0., 2560., 1050.), 1.), ns(2, (-1920., 0., 1920., 1080.), (-1920., 0., 1920., 1050.), 1.)]);
        assert_eq!(s[0].frame, r(0, 0, 2560, 1080)); assert_eq!(s[0].work, r(0, 30, 2560, 1050)); assert!(s[0].primary);
        assert_eq!(s[1].frame, r(-1920, 0, 1920, 1080)); assert!(!s[1].primary);
    }
    #[test] fn retina_primary_with_dock_and_menu_bar() {
        // Retina primary 1512x982 @2x, Dock 70 pt at the bottom, menu bar 38 pt.
        let s = from_ns(&[ns(1, (0., 0., 1512., 982.), (0., 70., 1512., 874.), 2.)]);
        assert_eq!(s[0].frame, r(0, 0, 3024, 1964)); assert_eq!(s[0].work, r(0, 76, 3024, 1748));
    }
    #[test] fn screen_above_the_primary() {
        let s = from_ns(&[ns(1, (0., 0., 1440., 900.), (0., 0., 1440., 875.), 1.), ns(2, (0., 900., 1920., 1080.), (0., 900., 1920., 1055.), 1.)]);
        assert_eq!(s[1].frame, r(0, -1080, 1920, 1080));
    }
    #[test] fn no_screens_gives_an_empty_list() { assert!(from_ns(&[]).is_empty()); }

    fn counted(delay_ms: u64) -> (Debounce, Arc<AtomicUsize>) {
        let n = Arc::new(AtomicUsize::new(0));
        let n2 = n.clone();
        (Debounce::new(Duration::from_millis(delay_ms), move || { n2.fetch_add(1, Ordering::SeqCst); }), n)
    }
    /// Polls until the counter reaches `want` (or 5 s pass), so a slow runner does not fail on a fixed sleep.
    fn wait_for(n: &AtomicUsize, want: usize) {
        let end = std::time::Instant::now() + Duration::from_secs(5);
        while n.load(Ordering::SeqCst) < want && std::time::Instant::now() < end { std::thread::sleep(Duration::from_millis(5)); }
    }
    #[test] fn a_burst_calls_back_once_after_it_settles() {
        let (d, n) = counted(500);
        for _ in 0..5 { d.trigger(); std::thread::sleep(Duration::from_millis(10)); }
        assert_eq!(n.load(Ordering::SeqCst), 0, "still inside the delay");
        wait_for(&n, 1);
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(n.load(Ordering::SeqCst), 1);
    }
    #[test] fn separate_changes_call_back_separately() {
        let (d, n) = counted(30);
        d.trigger();
        wait_for(&n, 1);
        d.trigger();
        wait_for(&n, 2);
        assert_eq!(n.load(Ordering::SeqCst), 2);
    }
}
