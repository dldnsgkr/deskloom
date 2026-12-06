//! Window-coverage decision for the macOS watcher. Pure, so it compiles and is tested on every OS.
//! `NSWindow.occlusionState` alone says "visible" while a maximized window leaves the transparent menu
//! bar strip or its rounded corners open, so the watcher also checks the window bounds itself.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use crate::geometry::{self, Rect};

/// `NSMainMenuWindowLevel`: the menu bar and everything from it up never counts as a cover.
const MENU_BAR_LAYER: i32 = 24;
/// Translucent windows (blur, dimmed overlays) leave the desktop visible behind them.
const MIN_COVER_ALPHA: f64 = 0.99;

/// What kind of process owns a window, as far as covering goes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Owner { Normal, Dock, Overlay }

/// Processes that own windows which are not ordinary apps' windows, by bundle identifier (never by the
/// localized name). The Dock keeps a bar-sized window at layer 20 and only covers the desktop while it
/// spans a whole screen (Mission Control). The notification overlay owns transparent windows as large
/// as a screen at layer 0..23; nothing it shows is a cover.
const SPECIAL_OWNERS: [(&str, Owner); 2] = [
    ("com.apple.dock", Owner::Dock),
    ("com.apple.notificationcenterui", Owner::Overlay),
];

pub fn owner_of_bundle(bundle_id: &str) -> Owner {
    SPECIAL_OWNERS.iter().find(|(id, _)| *id == bundle_id).map_or(Owner::Normal, |&(_, o)| o)
}

/// One entry of `CGWindowListCopyWindowInfo`; `bounds` is in top-left global points.
#[derive(Clone, Debug, PartialEq)]
pub struct CgWindow { pub layer: i32, pub alpha: f64, pub pid: i32, pub bounds: Rect, pub owner: String, pub kind: Owner }

/// The checks that need no bounds, so the fetch can skip a window before parsing them.
pub fn may_cover(layer: i32, alpha: f64, pid: i32, our_pid: i32) -> bool {
    (0..MENU_BAR_LAYER).contains(&layer) && alpha >= MIN_COVER_ALPHA && pid != our_pid
}

/// Our own layers sit below layer 0 and the desktop icons far below it, so "can cover" needs no z-order.
/// `screens` are the full screen frames in the same space as `bounds`.
pub fn can_cover(w: &CgWindow, our_pid: i32, screens: &[Rect]) -> bool {
    if !may_cover(w.layer, w.alpha, w.pid, our_pid) || w.bounds.w <= 0 || w.bounds.h <= 0 { return false; }
    match w.kind {
        Owner::Normal => true,
        Owner::Overlay => false,
        Owner::Dock => screens.iter().any(|s| geometry::covers_monitor(w.bounds, *s)),
    }
}

/// True if the windows that can cover together contain all of `target`. An empty target is never covered
/// (an unplaced window must not be reported as hidden).
fn covered(target: Rect, windows: &[CgWindow], our_pid: i32, screens: &[Rect]) -> bool {
    if target.w <= 0 || target.h <= 0 { return false; }
    let rects: Vec<Rect> = windows.iter().filter(|w| can_cover(w, our_pid, screens)).map(|w| w.bounds).collect();
    geometry::is_fully_covered(target, &rects)
}

/// True if every part of a layer (one per screen it touches) is covered. No parts is never covered.
pub fn covered_all(targets: &[Rect], windows: &[CgWindow], our_pid: i32, screens: &[Rect]) -> bool {
    !targets.is_empty() && targets.iter().all(|t| covered(*t, windows, our_pid, screens))
}

/// "<owner> at x,y wxh, ... (area x,y wxh)" for the covering windows that overlap `targets`, at most 8.
pub fn describe_covers(targets: &[Rect], windows: &[CgWindow], our_pid: i32, screens: &[Rect]) -> String {
    let hits: Vec<String> = windows.iter()
        .filter(|w| can_cover(w, our_pid, screens) && targets.iter().any(|t| geometry::intersects(w.bounds, *t)))
        .map(|w| format!("{} at {},{} {}x{}", w.owner, w.bounds.x, w.bounds.y, w.bounds.w, w.bounds.h))
        .collect();
    let more = hits.len().saturating_sub(8);
    let mut s = hits.into_iter().take(8).collect::<Vec<_>>().join(", ");
    if more > 0 { s.push_str(&format!(", and {more} more")); }
    let areas: Vec<String> = targets.iter().map(|t| format!("{},{} {}x{}", t.x, t.y, t.w, t.h)).collect();
    format!("{s} (area {})", areas.join("; "))
}

/// A Cocoa rect (bottom-left origin, y up, on the primary screen's coordinate space) as a CG rect
/// (top-left origin, y down). Rounds inward, so a sub-point gap never makes the target look uncovered.
pub fn cocoa_to_cg(x: f64, y: f64, w: f64, h: f64, primary_h: f64) -> Rect {
    let cg_y = primary_h - (y + h);
    let (x0, y0) = (x.ceil() as i32, cg_y.ceil() as i32);
    let (x1, y1) = ((x + w).floor() as i32, (cg_y + h).floor() as i32);
    Rect { x: x0, y: y0, w: (x1 - x0).max(0), h: (y1 - y0).max(0) }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OURS: i32 = 100;
    fn r(x: i32, y: i32, w: i32, h: i32) -> Rect { Rect { x, y, w, h } }
    fn win(layer: i32, alpha: f64, pid: i32, bounds: Rect) -> CgWindow { CgWindow { layer, alpha, pid, bounds, owner: "App".into(), kind: Owner::Normal } }
    fn kind(kind: Owner, bounds: Rect) -> CgWindow { CgWindow { kind, ..win(20, 1.0, 300, bounds) } }
    fn dock(bounds: Rect) -> CgWindow { kind(Owner::Dock, bounds) }
    const SCREENS: [Rect; 1] = [Rect { x: 0, y: 0, w: 2560, h: 1080 }];
    fn covered(target: Rect, ws: &[CgWindow], our: i32) -> bool { super::covered(target, ws, our, &SCREENS) }
    fn normal(bounds: Rect) -> CgWindow { win(0, 1.0, 200, bounds) }
    const MAIN_VISIBLE: Rect = Rect { x: 0, y: 30, w: 2560, h: 1050 };

    #[test] fn one_window_over_the_visible_frame_covers() {
        assert!(covered(MAIN_VISIBLE, &[normal(r(0, 30, 2560, 1050))], OURS));
    }
    #[test] fn a_short_window_leaves_a_strip() {
        assert!(!covered(MAIN_VISIBLE, &[normal(r(0, 30, 2560, 1000))], OURS));
    }
    #[test] fn our_own_windows_never_cover() {
        assert!(!covered(MAIN_VISIBLE, &[win(0, 1.0, OURS, r(0, 30, 2560, 1050))], OURS));
    }
    #[test] fn the_menu_bar_and_desktop_icons_are_ignored() {
        assert!(!covered(MAIN_VISIBLE, &[win(24, 1.0, 200, r(0, 30, 2560, 1050))], OURS));
        assert!(!covered(MAIN_VISIBLE, &[win(-2147483603, 1.0, 200, r(0, 30, 2560, 1050))], OURS));
        assert!(covered(MAIN_VISIBLE, &[win(8, 1.0, 200, r(0, 30, 2560, 1050))], OURS), "layer 8 counts");
    }
    #[test] fn translucent_windows_are_ignored() {
        assert!(!covered(MAIN_VISIBLE, &[win(0, 0.5, 200, r(0, 30, 2560, 1050))], OURS));
    }
    #[test] fn two_halves_cover() {
        assert!(covered(MAIN_VISIBLE, &[normal(r(0, 30, 1280, 1050)), normal(r(1280, 30, 1280, 1050))], OURS));
    }
    #[test] fn an_empty_target_or_no_windows_is_not_covered() {
        assert!(!covered(r(0, 0, 0, 10), &[normal(r(0, 0, 100, 100))], OURS));
        assert!(!covered(MAIN_VISIBLE, &[], OURS));
    }
    #[test] fn the_one_window_widget_layer_is_covered_through_the_menu_bar_cut() {
        // w-all spans the whole main monitor; cut to the visibleFrame it is covered like a background.
        let full = cocoa_to_cg(0.0, 0.0, 2560.0, 1080.0, 1080.0);
        let target = geometry::intersection(full, cocoa_to_cg(0.0, 0.0, 2560.0, 1050.0, 1080.0));
        assert_eq!(target, r(0, 30, 2560, 1050));
        assert!(covered(target, &[normal(r(0, 30, 2560, 1050))], OURS));
        assert!(!covered(full, &[normal(r(0, 30, 2560, 1050))], OURS), "uncut it never is");
    }
    #[test] fn an_empty_target_is_never_covered_so_it_cannot_stay_hidden() {
        let none = geometry::intersection(r(0, 0, 100, 20), r(0, 30, 2560, 1050));
        assert!(!covered(none, &[normal(r(0, 0, 3000, 3000))], OURS));
    }
    #[test] fn cocoa_rects_become_top_left_rects() {
        assert_eq!(cocoa_to_cg(0.0, 0.0, 2560.0, 1050.0, 1080.0), r(0, 30, 2560, 1050));
        assert_eq!(cocoa_to_cg(-1920.0, 0.0, 1920.0, 1080.0, 1080.0), r(-1920, 0, 1920, 1080));
        assert_eq!(cocoa_to_cg(0.0, 1080.0, 1920.0, 1080.0, 1080.0), r(0, -1080, 1920, 1080));
    }
    #[test] fn fractional_edges_shrink_inward() {
        assert_eq!(cocoa_to_cg(0.4, 0.0, 99.2, 50.0, 100.0), r(1, 50, 98, 50));
        assert_eq!(cocoa_to_cg(0.0, 0.0, 0.5, 0.5, 100.0), r(0, 100, 0, 0));
    }
    #[test] fn describes_only_overlapping_covers() {
        let ws = [normal(r(0, 30, 1280, 1050)), normal(r(5000, 0, 10, 10)), win(24, 1.0, 1, r(0, 0, 2560, 30))];
        assert_eq!(describe_covers(&[MAIN_VISIBLE], &ws, OURS, &SCREENS), "App at 0,30 1280x1050 (area 0,30 2560x1050)");
    }
    #[test] fn the_visible_dock_bar_is_no_cover_but_a_screen_sized_dock_window_is() {
        let screens = [r(0, 0, 2560, 1080)];
        assert!(!can_cover(&dock(r(0, 1010, 2560, 70)), 1, &screens));
        assert!(can_cover(&dock(r(0, 0, 2560, 1080)), 1, &screens), "Mission Control");
        assert!(can_cover(&win(0, 1.0, 200, r(0, 30, 2560, 1050)), 1, &screens));
        // Only a full screen counts, not a window as wide as the screen but short of it.
        assert!(!can_cover(&dock(r(0, 0, 2560, 1050)), 1, &screens));
        let two = [r(0, 0, 2560, 1080), r(-1920, 0, 1920, 1080)];
        assert!(can_cover(&dock(r(-1920, 0, 1920, 1080)), 1, &two), "any one screen");
    }
    #[test] fn the_dock_bar_does_not_help_cover_the_work_area() {
        let bar = dock(r(0, 980, 2560, 100));
        assert!(!covered(r(0, 30, 2560, 1050), &[normal(r(0, 30, 2560, 950)), bar], OURS));
    }
    #[test] fn a_screen_sized_overlay_window_is_never_a_cover() {
        let overlay = kind(Owner::Overlay, r(0, 0, 2560, 1080));
        assert!(!can_cover(&overlay, 1, &SCREENS));
        assert!(!covered(MAIN_VISIBLE, &[overlay], OURS));
    }
    #[test] fn owners_are_told_apart_by_bundle_id() {
        assert_eq!(owner_of_bundle("com.apple.dock"), Owner::Dock);
        assert_eq!(owner_of_bundle("com.apple.notificationcenterui"), Owner::Overlay);
        assert_eq!(owner_of_bundle("com.apple.Safari"), Owner::Normal);
        assert_eq!(owner_of_bundle(""), Owner::Normal);
    }
    #[test] fn a_layer_over_two_screens_is_covered_only_when_both_parts_are() {
        let screens = [r(0, 0, 2560, 1080)];
        let t = [r(-200, 100, 200, 300), r(0, 100, 100, 300)];
        let a = win(0, 1.0, 200, r(0, 30, 2560, 1050));
        let b = win(0, 1.0, 201, r(-1920, 30, 1920, 1050));
        assert!(!covered_all(&t, &[a.clone()], 1, &screens));
        assert!(covered_all(&t, &[a, b], 1, &screens));
        assert!(!covered_all(&[], &[], 1, &screens), "nothing to see is not covered");
    }
}
