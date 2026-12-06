//! macOS desktop pointer: a global and a local NSEvent monitor for mouse events, plus a main-thread
//! poll for the one state where neither sees moves: our app is active but has no key window.
//! Global monitors only see events that go to other apps; while our app is the active app the events
//! go to its own key window instead, which the local monitor sees (tao sets acceptsMouseMovedEvents on
//! every window it creates). Mouse-only global monitors need no permission.

use super::{deliver, live_now, over_desktop, DesktopPointer, MoveThrottle, PointerGate};
use crate::screens::{self, Placed};
use crate::{diag, main_thread};
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSApplication, NSEvent, NSEventMask, NSEventType, NSWindow};
use objc2_core_foundation::{CFArray, CFString};
use objc2_core_graphics::{kCGWindowLayer, CGWindowListCopyWindowInfo, CGWindowListOption};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSPoint, NSString, NSTimer};
use std::cell::{Cell, RefCell};
use std::ptr::NonNull;
use std::rc::Rc;
use std::sync::Mutex;
use std::time::Instant;
use tauri::AppHandle;

/// Kept so `stop()` (which takes no handle) can reach the main thread.
static APP: Mutex<Option<AppHandle>> = Mutex::new(None);

thread_local! {
    // Main thread only.
    static MONITOR: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
    static LOCAL_MONITOR: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
    // The state the monitors share; present exactly while they are installed (a background is open).
    static STATE: RefCell<Option<Rc<PointerState>>> = const { RefCell::new(None) };
    // The poll timer; present only while `should_poll` holds.
    static POLL: RefCell<Option<Retained<NSTimer>>> = const { RefCell::new(None) };
}

/// At most 60 reads per second.
const POLL_INTERVAL: f64 = 1.0 / 60.0;

/// The poll runs only while a background listens, our app is active and no window is key: then AppKit
/// delivers mouse moves to neither monitor. In every other state the monitors cover it for free.
/// While nothing could react (`live` false: paused, or every background covered) it does not poll either.
pub(crate) fn should_poll(bg_open: bool, live: bool, active: bool, has_key: bool) -> bool {
    bg_open && live && active && !has_key
}

/// `x = mon.x + (pt.x − screen.minX) × scale`, `y = mon.y + (screen.maxY − pt.y) × scale`, using the
/// screen under the point (x half-open on the right, y half-open at the bottom, since Cocoa's y grows
/// upward), else the nearest screen. Returns the point unchanged if no screens are known.
fn point_to_physical(screens: &[Placed], x: f64, y: f64) -> (f64, f64) {
    // (min_x, min_y, max_x, max_y) of a screen's frame in points.
    let bounds = |p: &Placed| (p.ns.frame.0, p.ns.frame.1, p.ns.frame.0 + p.ns.frame.2, p.ns.frame.1 + p.ns.frame.3);
    let dist = |p: &Placed| {
        let (min_x, min_y, max_x, max_y) = bounds(p);
        let dx = (min_x - x).max(x - max_x).max(0.0);
        let dy = (min_y - y).max(y - max_y).max(0.0);
        dx * dx + dy * dy
    };
    let screen = screens.iter()
        .find(|p| { let (min_x, min_y, max_x, max_y) = bounds(p); x >= min_x && x < max_x && y > min_y && y <= max_y })
        .or_else(|| screens.iter().min_by(|a, b| dist(a).total_cmp(&dist(b))));
    match screen {
        Some(p) => {
            let (min_x, _, _, max_y) = bounds(p);
            (p.screen.frame.x as f64 + (x - min_x) * p.ns.scale, p.screen.frame.y as f64 + (max_y - y) * p.ns.scale)
        }
        None => (x, y),
    }
}

/// Converts a Cocoa screen point (e.g. `NSEvent::mouseLocation()`) to physical px in Tauri's monitor space.
/// Safe to call from any thread; it only reads the screen cache owned by `screens`.
pub(crate) fn to_physical(pt: NSPoint) -> (f64, f64) {
    screens::with_cache(|s| point_to_physical(s, pt.x, pt.y))
}

/// Height in points of the primary screen (the first one), if the cache has been filled.
pub(crate) fn primary_height() -> Option<f64> {
    screens::with_cache(|s| s.first().map(|p| p.ns.frame.3))
}

/// `kCGWindowLayer` of a window, or None if the window is gone.
fn window_layer(number: isize) -> Option<i64> {
    let list = CGWindowListCopyWindowInfo(CGWindowListOption::OptionIncludingWindow, u32::try_from(number).ok()?)?;
    // SAFETY: CFArray/NSArray and CFDictionary/NSDictionary and CFString/NSString are toll-free bridged;
    // the window list is an array of dictionaries keyed by strings.
    let arr: &NSArray<NSDictionary<NSString, AnyObject>> =
        unsafe { &*(&*list as *const CFArray as *const NSArray<NSDictionary<NSString, AnyObject>>) };
    let key: &NSString = unsafe { &*(kCGWindowLayer as *const CFString as *const NSString) };
    let layer = arr.firstObject()?.objectForKey(key)?.downcast::<NSNumber>().ok()?;
    Some(layer.integerValue() as i64)
}

/// State shared by the global and the local monitor. One event reaches only one of them, and both run
/// on the main thread, so the throttle, the gate, the hit-window cache and the diag counter are common to both.
struct PointerState {
    app: AppHandle,
    throttle: RefCell<MoveThrottle>,
    gate: RefCell<PointerGate>,
    // Window under the cursor and whether it sits below normal windows; looked up again only when it changes.
    hit_window: Cell<isize>,
    under_below_normal: Cell<bool>,
    // Last location the poll read (points), so an unchanged cursor sends nothing.
    last_poll: Cell<Option<(f64, f64)>>,
    logged: Cell<u8>,
}

impl PointerState {
    fn new(app: AppHandle) -> Self {
        Self {
            app, throttle: RefCell::new(MoveThrottle::default()), gate: RefCell::new(PointerGate::default()),
            hit_window: Cell::new(-1), under_below_normal: Cell::new(false), last_poll: Cell::new(None), logged: Cell::new(0),
        }
    }

    /// `source` is "global" (events for other apps) or "local" (events for our own windows), for the diag line.
    fn on_event(&self, ev: &NSEvent, source: &str) {
        let ty = ev.r#type();
        let is_move = ty == NSEventType::MouseMoved || ty == NSEventType::LeftMouseDragged;
        if is_move && !self.throttle.borrow_mut().accept_move(Instant::now()) { return; }
        let down = ty == NSEventType::LeftMouseDown || ty == NSEventType::LeftMouseDragged;
        self.send(NSEvent::mouseLocation(), down, source);
    }

    /// One poll read: sends only when the location changed since the last read.
    fn on_poll(&self) {
        let pt = NSEvent::mouseLocation();
        if self.last_poll.get() == Some((pt.x, pt.y)) { return; }
        self.last_poll.set(Some((pt.x, pt.y)));
        let down = NSEvent::pressedMouseButtons() & 1 != 0;
        self.send(pt, down, "poll");
    }

    fn send(&self, pt: NSPoint, down: bool, source: &str) {
        // Paused or every background hidden: no lookup, nothing sent.
        if !live_now() { return; }
        let Some(mtm) = MainThreadMarker::new() else { return };
        let number = NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(pt, 0, mtm);
        if number != self.hit_window.get() {
            self.hit_window.set(number);
            // 0: nothing at all under the cursor, which is the bare desktop.
            self.under_below_normal.set(number == 0 || window_layer(number).is_some_and(|layer| layer < 0));
        }
        let (x, y) = to_physical(pt);
        // Same rounding as the click-through thread, so both agree on which region the cursor is in.
        let over_hit_rect = crate::clickthrough::over_any(x.round() as i32, y.round() as i32);
        let p = DesktopPointer { x, y, down, over_desktop: over_desktop(self.under_below_normal.get(), over_hit_rect) };
        if !self.gate.borrow_mut().admit(p.over_desktop) { return; }
        if self.logged.get() < 5 {
            self.logged.set(self.logged.get() + 1);
            diag::log(format!("desktop-pointer[{source}] {p:?} (pt {:.1},{:.1} window {number})", pt.x, pt.y));
        }
        deliver(&self.app, p);
    }
}

fn global_handler(state: Rc<PointerState>) -> RcBlock<dyn Fn(NonNull<NSEvent>)> {
    RcBlock::new(move |ev: NonNull<NSEvent>| {
        // SAFETY: AppKit passes a valid event for the duration of the call.
        state.on_event(unsafe { ev.as_ref() }, "global");
    })
}

/// Sees the events delivered to our own windows (the global monitor never does) and hands every one
/// back unchanged, so the windows still receive it.
fn local_handler(state: Rc<PointerState>) -> RcBlock<dyn Fn(NonNull<NSEvent>) -> *mut NSEvent> {
    RcBlock::new(move |ev: NonNull<NSEvent>| {
        // SAFETY: AppKit passes a valid event for the duration of the call.
        state.on_event(unsafe { ev.as_ref() }, "local");
        ev.as_ptr()
    })
}

/// Starts or stops the poll timer to match `should_poll`. Main thread only; idempotent and cheap (a few
/// flag reads), so the visibility watcher's 500 ms tick calls it instead of a timer of our own, and no
/// timer exists while the poll is off. A resume after a pause restarts it on that tick.
pub(crate) fn sync_poll() {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let app = NSApplication::sharedApplication(mtm);
    let bg_open = STATE.with(|c| c.borrow().is_some());
    let want = should_poll(bg_open, live_now(), app.isActive(), app.keyWindow().is_some());
    let running = POLL.with(|p| p.borrow().is_some());
    if want == running { return; }
    if !want {
        if let Some(t) = POLL.with(|p| p.borrow_mut().take()) { t.invalidate(); }
        diag::log("desktop pointer: poll stopped");
        return;
    }
    let block = RcBlock::new(|_: NonNull<NSTimer>| {
        // Re-checked on every fire, so the poll ends itself the moment a window turns key, the app
        // deactivates or the layers pause, without waiting for the next watcher tick.
        let Some(mtm) = MainThreadMarker::new() else { return };
        let app = NSApplication::sharedApplication(mtm);
        let state = STATE.with(|c| c.borrow().clone());
        match state {
            Some(s) if should_poll(true, live_now(), app.isActive(), app.keyWindow().is_some()) => s.on_poll(),
            _ => sync_poll(),
        }
    });
    // SAFETY: the block only touches main-thread state, and the timer fires on the main run loop.
    let timer = unsafe { NSTimer::scheduledTimerWithTimeInterval_repeats_block(POLL_INTERVAL, true, &block) };
    POLL.with(|p| *p.borrow_mut() = Some(timer));
    if let Some(s) = STATE.with(|c| c.borrow().clone()) { s.last_poll.set(None); }
    diag::log("desktop pointer: poll started (app active, no key window)");
}

/// Starts sending `desktop-pointer`. Idempotent.
pub fn start(app: &AppHandle) -> Result<(), String> {
    *APP.lock().unwrap_or_else(|e| e.into_inner()) = Some(app.clone());
    let app2 = app.clone();
    main_thread::run_sync(app, move || -> Result<(), String> {
        let mtm = MainThreadMarker::new().ok_or_else(|| "not on the main thread".to_string())?;
        screens::watch(mtm);
        if MONITOR.with(|m| m.borrow().is_some()) { return Ok(()); }
        let state = Rc::new(PointerState::new(app2));
        let state_for_poll = state.clone();
        // LeftMouseUp too, so `down` goes back to false on release without waiting for the next move.
        let mask = NSEventMask::MouseMoved | NSEventMask::LeftMouseDown | NSEventMask::LeftMouseDragged | NSEventMask::LeftMouseUp;
        let global = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(mask, &global_handler(state.clone()))
            .ok_or_else(|| "addGlobalMonitorForEvents returned nil".to_string())?;
        // SAFETY: the handler returns the event it was given, which is a valid pointer.
        let local = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &local_handler(state.clone())) };
        let Some(local) = local else {
            // SAFETY: the token came from addGlobalMonitorForEvents and is removed once.
            unsafe { NSEvent::removeMonitor(&global) };
            return Err("addLocalMonitorForEvents returned nil".to_string());
        };
        MONITOR.with(|m| *m.borrow_mut() = Some(global));
        LOCAL_MONITOR.with(|m| *m.borrow_mut() = Some(local));
        // Only now: STATE says "monitors are installed", which the poll's start condition relies on.
        STATE.with(|c| *c.borrow_mut() = Some(state_for_poll));
        diag::log("desktop pointer: global and local mouse monitors installed");
        sync_poll();
        Ok(())
    })?
}

/// Stops sending `desktop-pointer`.
pub fn stop() {
    let Some(app) = APP.lock().unwrap_or_else(|e| e.into_inner()).clone() else { return };
    let _ = app.run_on_main_thread(|| {
        STATE.with(|c| *c.borrow_mut() = None);
        sync_poll();
        MONITOR.with(|m| {
            if let Some(token) = m.borrow_mut().take() {
                // SAFETY: the token came from addGlobalMonitorForEvents and is removed once.
                unsafe { NSEvent::removeMonitor(&token) };
            }
        });
        LOCAL_MONITOR.with(|m| {
            if let Some(token) = m.borrow_mut().take() {
                // SAFETY: the token came from addLocalMonitorForEvents and is removed once.
                unsafe { NSEvent::removeMonitor(&token) };
                diag::log("desktop pointer: global and local mouse monitors removed");
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test] fn polls_only_when_a_live_background_is_open_the_app_is_active_and_no_window_is_key() {
        assert!(should_poll(true, true, true, false));
        assert!(!should_poll(false, true, true, false), "no background");
        assert!(!should_poll(true, false, true, false), "paused, or every background hidden (see `live`)");
        assert!(!should_poll(true, true, false, false), "another app is active: the global monitor works");
        assert!(!should_poll(true, true, true, true), "a key window: the local monitor works");
    }

    // Primary 1440x900 @2x at the origin; a 1920x1080 @1x screen to its right, bottoms aligned.
    fn placed(screens: &[(f64, f64, f64, f64, f64)]) -> Vec<Placed> {
        let ns: Vec<_> = screens.iter().enumerate().map(|(i, &(x, y, w, h, scale))|
            crate::screens::NsScreen { id: i as u32, frame: (x, y, w, h), visible: (x, y, w, h), scale }).collect();
        screens::place(&ns)
    }
    fn two_screens() -> Vec<Placed> {
        placed(&[(0.0, 0.0, 1440.0, 900.0, 2.0), (1440.0, 0.0, 1920.0, 1080.0, 1.0)])
    }
    fn origin(p: &Placed) -> (f64, f64) { (p.screen.frame.x as f64, p.screen.frame.y as f64) }

    #[test] fn top_left_corner_is_the_cg_display_origin_times_scale() {
        let s = two_screens();
        assert_eq!(origin(&s[0]), (0.0, 0.0));
        // The taller screen reaches 180pt above the primary's top, so its top-left y is -180.
        assert_eq!(origin(&s[1]), (1440.0, -180.0));
    }
    #[test] fn primary_points_flip_and_scale() {
        let s = two_screens();
        assert_eq!(point_to_physical(&s, 0.0, 900.0), (0.0, 0.0));
        assert_eq!(point_to_physical(&s, 100.0, 800.0), (200.0, 200.0));
        assert_eq!(point_to_physical(&s, 1439.0, 1.0), (2878.0, 1798.0));
    }
    #[test] fn secondary_screen_uses_its_own_origin_and_scale() {
        let s = two_screens();
        assert_eq!(point_to_physical(&s, 1440.0, 1080.0), (1440.0, -180.0));
        assert_eq!(point_to_physical(&s, 1540.0, 80.0), (1540.0, 820.0));
    }
    #[test] fn points_off_every_screen_use_the_nearest() {
        let s = two_screens();
        // Above the primary's top edge (where only the secondary extends): nearest is still the primary.
        assert_eq!(point_to_physical(&s, 100.0, 950.0), (200.0, -100.0));
    }
    #[test] fn screen_below_the_primary() {
        let s = placed(&[(0.0, 0.0, 1440.0, 900.0, 2.0), (0.0, -1080.0, 1920.0, 1080.0, 1.0)]);
        assert_eq!(origin(&s[1]), (0.0, 900.0));
        assert_eq!(point_to_physical(&s, 10.0, -10.0), (10.0, 910.0));
    }
    #[test] fn no_screens_returns_the_point() {
        assert_eq!(point_to_physical(&[], 5.0, 6.0), (5.0, 6.0));
    }
}
