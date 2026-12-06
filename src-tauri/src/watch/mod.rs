//! Visibility watch: tells each layer window when it is hidden or shown again, through the
//! `visibility` event, so its scene stops drawing while nobody can see it.
#![cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]

use serde::Serialize;

pub const EVENT: &str = "visibility";

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Visibility { pub label: String, pub visible: bool, pub reason: &'static str }

/// The event to send for an occlusion report, or None when `visible` equals the last sent state.
/// `last` starts as None (nothing sent yet), so the first report always goes out.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn occlusion_change(label: &str, last: &mut Option<bool>, visible: bool) -> Option<Visibility> {
    if *last == Some(visible) { return None; }
    *last = Some(visible);
    Some(Visibility { label: label.to_string(), visible, reason: if visible { "visible" } else { "occluded" } })
}

/// Like `occlusion_change`, for a watcher that also knows about full-screen apps. `reason` is
/// "visible", "occluded" or "fullscreen" and `visible` follows from it; None when unchanged.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn reason_change(label: &str, last: &mut Option<&'static str>, reason: &'static str) -> Option<Visibility> {
    if *last == Some(reason) { return None; }
    *last = Some(reason);
    Some(Visibility { label: label.to_string(), visible: reason == "visible", reason })
}

/// What a page gets when it asks for its current state (`visibility_state`).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct VisibilityState { pub visible: bool, pub reason: &'static str }

/// The state for the last decided reason; a layer nobody has decided yet counts as visible.
pub fn state_for(reason: Option<&'static str>) -> VisibilityState {
    let reason = reason.unwrap_or("visible");
    VisibilityState { visible: reason == "visible", reason }
}

/// Pages ask for their state when they load: an event sent before their listener existed is lost.
#[tauri::command]
pub fn visibility_state(label: String) -> VisibilityState {
    #[cfg(target_os = "macos")]
    { state_for(macos::decided(&label)) }
    #[cfg(windows)]
    { state_for(self::windows::decided(&label)) }
    #[cfg(not(any(target_os = "macos", windows)))]
    { let _ = label; state_for(None) }
}

/// False only when background layers (labels `bg-*`) have been decided and all of them are hidden;
/// with no decision yet a layer counts as visible, as in `state_for`. `decided` lists the decided
/// layers as (label, visible).
pub fn any_visible_background<'a>(decided: impl IntoIterator<Item = (&'a str, bool)>) -> bool {
    let mut bgs = decided.into_iter().filter(|(l, _)| l.starts_with("bg-")).peekable();
    bgs.peek().is_none() || bgs.any(|(_, v)| v)
}

/// `any_visible_background` for the layers the watch has decided now. Readable from any thread.
#[cfg(target_os = "macos")]
pub(crate) fn any_background_visible() -> bool { macos::any_background_visible() }

#[cfg(windows)]
pub(crate) fn any_background_visible() -> bool { self::windows::any_background_visible() }

#[cfg(not(any(target_os = "macos", windows)))]
pub(crate) fn any_background_visible() -> bool { true }

mod cover;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::track;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use self::windows::{reannounce, track};

/// Starts sending `visibility` for this window.
#[cfg(not(any(target_os = "macos", windows)))]
pub fn track(_window: &tauri::WebviewWindow) -> Result<(), String> { Ok(()) }

#[cfg(test)]
mod tests {
    use super::*;

    #[test] fn sends_only_changes() {
        let mut last = None;
        assert_eq!(occlusion_change("bg-0", &mut last, true),
            Some(Visibility { label: "bg-0".into(), visible: true, reason: "visible" }));
        assert_eq!(occlusion_change("bg-0", &mut last, true), None);
        assert_eq!(occlusion_change("bg-0", &mut last, false),
            Some(Visibility { label: "bg-0".into(), visible: false, reason: "occluded" }));
        assert_eq!(occlusion_change("bg-0", &mut last, false), None);
    }
    #[test] fn reason_change_sends_only_changes_and_derives_visible() {
        let mut last = None;
        assert_eq!(reason_change("w-note", &mut last, "visible"),
            Some(Visibility { label: "w-note".into(), visible: true, reason: "visible" }));
        assert_eq!(reason_change("w-note", &mut last, "visible"), None);
        assert_eq!(reason_change("w-note", &mut last, "fullscreen"),
            Some(Visibility { label: "w-note".into(), visible: false, reason: "fullscreen" }));
        assert_eq!(reason_change("w-note", &mut last, "occluded"),
            Some(Visibility { label: "w-note".into(), visible: false, reason: "occluded" }));
        assert_eq!(reason_change("w-note", &mut last, "occluded"), None);
    }
    #[test] fn state_answers_from_the_last_reason_and_defaults_to_visible() {
        assert_eq!(state_for(None), VisibilityState { visible: true, reason: "visible" });
        assert_eq!(state_for(Some("occluded")), VisibilityState { visible: false, reason: "occluded" });
        assert_eq!(state_for(Some("fullscreen")), VisibilityState { visible: false, reason: "fullscreen" });
        assert_eq!(serde_json::to_string(&state_for(Some("occluded"))).unwrap(), r#"{"visible":false,"reason":"occluded"}"#);
    }
    #[test] fn backgrounds_count_as_visible_until_every_decided_one_is_hidden() {
        assert!(any_visible_background([]), "nothing decided yet");
        assert!(any_visible_background([("w-all", false), ("ch", false)]), "no background decided; widgets do not count");
        assert!(any_visible_background([("bg-0", true)]));
        assert!(any_visible_background([("bg-0", false), ("bg-1", true)]), "one screen still shows its background");
        assert!(!any_visible_background([("bg-0", false)]));
        assert!(!any_visible_background([("bg-0", false), ("bg-1", false), ("w-all", true)]));
    }
    #[test] fn serializes_as_the_common_interface() {
        let v = Visibility { label: "ch".into(), visible: false, reason: "occluded" };
        assert_eq!(serde_json::to_string(&v).unwrap(), r#"{"label":"ch","visible":false,"reason":"occluded"}"#);
    }
}
