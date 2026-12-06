//! Click-through for the big transparent windows (all widgets, the character strip): a window ignores the
//! mouse except over its hit rectangles. One 30Hz thread reads the global cursor and flips `set_ignore_cursor_events`
//! per window only when the answer changes. Rectangles (physical screen px) come from the page via `lab_set_hit_rects`.
#![cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]

use crate::diag;
use crate::geometry::{hit_any, Rect};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::WebviewWindow;

const POLL: Duration = Duration::from_millis(33);

static RECTS: Mutex<Option<HashMap<String, Vec<Rect>>>> = Mutex::new(None);

pub fn set_rects(label: &str, rects: Vec<Rect>) {
    RECTS.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(label.to_string(), rects);
}

fn rects_of(label: &str) -> Vec<Rect> {
    RECTS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|m| m.get(label)).cloned().unwrap_or_default()
}

/// True when (px, py), in physical screen px, is inside any region of `m` (all windows).
fn over_in(m: &HashMap<String, Vec<Rect>>, px: i32, py: i32) -> bool {
    m.values().any(|rects| hit_any(px, py, rects))
}

/// True when the point is inside a click region of any window (a widget or the character). Same space as
/// the polling thread's cursor and the regions themselves: physical px, global (Tauri's monitor space).
pub fn over_any(px: i32, py: i32) -> bool {
    RECTS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|m| over_in(m, px, py))
}

/// Remembers whether the window currently ignores the mouse and says when that has to change.
#[derive(Debug, PartialEq)]
pub struct IgnoreState { ignoring: Option<bool> }

impl IgnoreState {
    /// Nothing is known yet, so the first answer is always reported.
    pub fn new() -> Self { Self { ignoring: None } }
    /// `Some(new_ignore)` only when the window must switch; `None` when it is already right.
    pub fn update(&mut self, cursor_over_widget: bool) -> Option<bool> {
        let want = !cursor_over_widget;
        if self.ignoring == Some(want) { return None; }
        self.ignoring = Some(want);
        Some(want)
    }
}

/// macOS: `CGEventGetLocation` is in points with the origin at the top-left of the primary screen;
/// Cocoa (what `to_physical` takes) has the origin at its bottom-left.
pub fn cg_to_cocoa_y(cg_y: f64, primary_height: f64) -> f64 { primary_height - cg_y }

#[cfg(target_os = "macos")]
fn cursor_physical() -> Option<(i32, i32)> {
    use objc2_core_graphics::CGEvent;
    use objc2_foundation::NSPoint;
    let ev = CGEvent::new(None)?;
    let p = CGEvent::location(Some(&ev));
    let h = crate::input::macos::primary_height()?;
    let (x, y) = crate::input::macos::to_physical(NSPoint::new(p.x, cg_to_cocoa_y(p.y, h)));
    Some((x.round() as i32, y.round() as i32))
}

#[cfg(windows)]
fn cursor_physical() -> Option<(i32, i32)> {
    use ::windows::Win32::Foundation::POINT;
    use ::windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut p = POINT::default();
    // SAFETY: plain query into a local.
    unsafe { GetCursorPos(&mut p) }.ok()?;
    Some((p.x, p.y))
}

#[cfg(not(any(target_os = "macos", windows)))]
fn cursor_physical() -> Option<(i32, i32)> { None }

struct Watched { label: String, window: WebviewWindow, state: IgnoreState, closed: Arc<AtomicBool> }

/// The windows being watched and whether the polling thread is alive. One thread serves them all.
struct Registry { items: Vec<Watched>, running: bool }

static WATCHED: Mutex<Registry> = Mutex::new(Registry { items: Vec::new(), running: false });

/// One polling pass: drops destroyed windows, then returns the windows whose ignore flag must change.
/// `cursor` is the global cursor in physical px (None: unknown, so everything stays click-through).
fn poll_once(reg: &mut Registry, cursor: Option<(i32, i32)>) -> Vec<(WebviewWindow, String, bool)> {
    reg.items.retain(|w| !w.closed.load(Ordering::SeqCst));
    let mut changes = Vec::new();
    for w in reg.items.iter_mut() {
        let over = cursor.is_some_and(|(x, y)| hit_any(x, y, &rects_of(&w.label)));
        if let Some(ignore) = w.state.update(over) { changes.push((w.window.clone(), w.label.clone(), ignore)); }
    }
    changes
}

fn poll_loop() {
    loop {
        let cursor = cursor_physical();
        let changes = {
            let mut reg = WATCHED.lock().unwrap_or_else(|e| e.into_inner());
            let changes = poll_once(&mut reg, cursor);
            if reg.items.is_empty() { reg.running = false; diag::log("clickthrough: thread stopped"); return; }
            changes
        };
        // Outside the lock: set_ignore_cursor_events waits for the main thread.
        for (window, label, ignore) in changes {
            diag::log(format!("clickthrough {label}: ignore_cursor_events={ignore}"));
            let _ = window.set_ignore_cursor_events(ignore);
        }
        std::thread::sleep(POLL);
    }
}

/// Starts watching `window` (a second call for another window joins the same 30Hz thread); the
/// window is dropped from the watch when it is destroyed.
pub fn start(window: WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        // The screen cache `to_physical` reads must be filled (and kept current) from the main thread.
        use tauri::Manager;
        let app = window.app_handle().clone();
        let r = crate::main_thread::run_sync(&app, || {
            if let Some(mtm) = objc2::MainThreadMarker::new() { crate::screens::watch(mtm); }
        });
        if let Err(e) = r { diag::log(format!("clickthrough: screen watch failed: {e}")); }
    }
    let label = window.label().to_string();
    let closed = Arc::new(AtomicBool::new(false));
    {
        let closed = closed.clone();
        window.on_window_event(move |e| {
            if matches!(e, tauri::WindowEvent::Destroyed) { closed.store(true, Ordering::SeqCst); }
        });
    }
    let mut reg = WATCHED.lock().unwrap_or_else(|e| e.into_inner());
    // A reopened window with the same label replaces its dead predecessor.
    reg.items.retain(|w| w.label != label);
    reg.items.push(Watched { label: label.clone(), window, state: IgnoreState::new(), closed });
    diag::log(format!("clickthrough {label}: started"));
    if reg.running { return; }
    match std::thread::Builder::new().name("clickthrough".to_string()).spawn(poll_loop) {
        Ok(_) => reg.running = true,
        Err(e) => diag::log(format!("clickthrough: thread failed: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test] fn over_any_is_start_inclusive_end_exclusive_across_windows() {
        let mut m: HashMap<String, Vec<Rect>> = HashMap::new();
        m.insert("a".into(), vec![Rect { x: 100, y: 100, w: 10, h: 10 }]);
        m.insert("b".into(), vec![Rect { x: -50, y: 0, w: 20, h: 20 }]);
        assert!(over_in(&m, 100, 100));
        assert!(over_in(&m, 109, 109));
        assert!(!over_in(&m, 110, 105), "the end edge is outside");
        assert!(!over_in(&m, 105, 110));
        assert!(over_in(&m, -40, 5), "a region of another window on a left monitor");
        assert!(!over_in(&m, 0, 0));
    }
    #[test] fn over_any_reads_the_registered_regions_and_forgets_cleared_ones() {
        set_rects("t-over", vec![Rect { x: 70000, y: 70000, w: 10, h: 10 }]);
        assert!(over_any(70005, 70005));
        assert!(!over_any(70010, 70005));
        set_rects("t-over", vec![]);
        assert!(!over_any(70005, 70005));
    }

    #[test] fn first_answer_is_always_reported() {
        assert_eq!(IgnoreState::new().update(false), Some(true));
        assert_eq!(IgnoreState::new().update(true), Some(false));
    }
    #[test] fn reports_only_on_change() {
        let mut s = IgnoreState::new();
        assert_eq!(s.update(false), Some(true));
        assert_eq!(s.update(false), None);
        assert_eq!(s.update(true), Some(false));
        assert_eq!(s.update(true), None);
        assert_eq!(s.update(false), Some(true));
    }
    #[test] fn cg_y_flips_against_the_primary_height() {
        assert_eq!(cg_to_cocoa_y(0.0, 900.0), 900.0);
        assert_eq!(cg_to_cocoa_y(900.0, 900.0), 0.0);
        assert_eq!(cg_to_cocoa_y(100.0, 900.0), 800.0);
    }
    #[test] fn rects_are_kept_per_label() {
        set_rects("t-a", vec![Rect { x: 1, y: 2, w: 3, h: 4 }]);
        assert_eq!(rects_of("t-a"), vec![Rect { x: 1, y: 2, w: 3, h: 4 }]);
        assert!(rects_of("t-none").is_empty());
    }
}
