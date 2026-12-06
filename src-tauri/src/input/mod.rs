//! Desktop pointer: streams the cursor to the background windows as the `desktop-pointer` event,
//! so a click-through background can still react to the mouse. Which readings go out and to whom
//! is decided here (`live`, `PointerGate`, `reaches`), the same for every OS.
#![cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]

use serde::Serialize;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, EventTarget};

pub const EVENT: &str = "desktop-pointer";

/// Position in physical px, in the same space as Tauri's `Monitor::position()`.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPointer { pub x: f64, pub y: f64, pub down: bool, pub over_desktop: bool }

/// A move that comes within this long after the last sent move is dropped. The throttle never drops
/// clicks (`live` and `PointerGate` still may).
pub const MOVE_INTERVAL: Duration = Duration::from_millis(16);

#[derive(Default)]
pub struct MoveThrottle { last: Option<Instant> }

impl MoveThrottle {
    /// True if a move at `now` should be sent; remembers it as the last sent move.
    pub fn accept_move(&mut self, now: Instant) -> bool {
        if self.last.is_some_and(|t| now.saturating_duration_since(t) < MOVE_INTERVAL) { return false; }
        self.last = Some(now);
        true
    }
}

/// The background reacts to the pointer only where nothing but below-normal layers lie under it and
/// no widget or character region does either.
pub fn over_desktop(under_layer_below_normal: bool, over_hit_rect: bool) -> bool {
    under_layer_below_normal && !over_hit_rect
}

/// Whether pointer readings are worth taking at all: the layers draw (the cap is above 0, so not
/// paused) and at least one background can be seen. Otherwise nothing could react to the pointer,
/// so it is neither read nor sent: no window lookup, no event, no work in any page.
pub fn live(cap: u8, bg_visible: bool) -> bool { cap > 0 && bg_visible }

/// `live` for the app's state now (the run state's cap and the visibility watch). Any thread.
pub(crate) fn live_now() -> bool { live(crate::runstate::current(), crate::watch::any_background_visible()) }

/// Drops the readings no background needs. Over another window (`over_desktop` false) the background
/// does nothing, so only the first such reading goes out, which tells it that the pointer left the
/// desktop; the readings after it (moves and clicks) are dropped until the pointer is over the desktop again.
#[derive(Debug, Default)]
pub struct PointerGate { last_over: Option<bool> }

impl PointerGate {
    /// True if a reading with this `over_desktop` is sent; remembers it as the last sent one.
    pub fn admit(&mut self, over_desktop: bool) -> bool {
        if !over_desktop && self.last_over == Some(false) { return false; }
        self.last_over = Some(over_desktop);
        true
    }
}

/// The pages that get the pointer: the backgrounds (labels `bg-*`). Widgets and the character do not
/// react to it, and every page that gets an event pays for running it. A listener registered for any
/// target (only the lab's readout does that) is not filtered by Tauri.
pub fn reaches(target: &EventTarget) -> bool {
    match target {
        EventTarget::AnyLabel { label } | EventTarget::Window { label } | EventTarget::Webview { label }
        | EventTarget::WebviewWindow { label } => label.starts_with("bg-"),
        _ => false,
    }
}

/// Sends one reading to the pages `reaches` accepts.
pub(crate) fn deliver(app: &AppHandle, p: DesktopPointer) {
    let _ = app.emit_filter(EVENT, p, reaches);
}

#[cfg(target_os = "macos")]
pub(crate) mod macos;
#[cfg(target_os = "macos")]
pub use macos::{start, stop};

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use self::windows::{start, stop};

/// Starts sending `desktop-pointer`.
#[cfg(not(any(target_os = "macos", windows)))]
pub fn start(_app: &tauri::AppHandle) -> Result<(), String> { Ok(()) }

#[cfg(not(any(target_os = "macos", windows)))]
pub fn stop() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test] fn widgets_shield_the_background() {
        assert!(over_desktop(true, false));
        assert!(!over_desktop(true, true));
        assert!(!over_desktop(false, false));
        assert!(!over_desktop(false, true));
    }
    #[test] fn serializes_with_camel_case_fields() {
        let p = DesktopPointer { x: 1.5, y: 2.0, down: true, over_desktop: false };
        assert_eq!(serde_json::to_string(&p).unwrap(), r#"{"x":1.5,"y":2.0,"down":true,"overDesktop":false}"#);
    }
    #[test] fn drops_moves_within_16ms_of_the_last_sent_one() {
        let t0 = Instant::now();
        let mut th = MoveThrottle::default();
        assert!(th.accept_move(t0));
        assert!(!th.accept_move(t0 + Duration::from_millis(15)));
        assert!(th.accept_move(t0 + Duration::from_millis(16)));
        // Measured from the last *sent* move, not the last dropped one.
        assert!(!th.accept_move(t0 + Duration::from_millis(31)));
        assert!(th.accept_move(t0 + Duration::from_millis(32)));
    }
    #[test] fn readings_are_taken_only_while_a_visible_background_draws() {
        assert!(live(60, true));
        assert!(live(30, true), "battery");
        assert!(!live(0, true), "paused");
        assert!(!live(60, false), "every background hidden: covered or a full-screen app");
        assert!(!live(0, false));
    }
    #[test] fn over_other_windows_only_the_first_reading_goes_out() {
        let mut g = PointerGate::default();
        assert!(g.admit(true));
        assert!(g.admit(true), "moves over the desktop all go out");
        assert!(g.admit(false), "the pointer left the desktop: the background is told once");
        assert!(!g.admit(false), "further moves over a window are dropped");
        assert!(!g.admit(false));
        assert!(g.admit(true), "back over the desktop");
        assert!(g.admit(false));
    }
    #[test] fn the_first_reading_goes_out_even_over_a_window() {
        // Nothing sent yet: the background does not know where the pointer is, so it is told.
        assert!(PointerGate::default().admit(false));
    }
    #[test] fn only_background_pages_get_the_pointer() {
        let label = |l: &str| l.to_string();
        assert!(reaches(&EventTarget::WebviewWindow { label: label("bg-0") }));
        assert!(reaches(&EventTarget::Window { label: label("bg-1") }));
        assert!(reaches(&EventTarget::Webview { label: label("bg-0") }));
        assert!(reaches(&EventTarget::AnyLabel { label: label("bg-2") }));
        assert!(!reaches(&EventTarget::Window { label: label("w-all") }), "widgets");
        assert!(!reaches(&EventTarget::Window { label: label("ch") }), "the character");
        assert!(!reaches(&EventTarget::Window { label: label("lab") }));
        assert!(!reaches(&EventTarget::App));
    }
}
