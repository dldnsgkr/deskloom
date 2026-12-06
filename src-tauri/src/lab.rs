use crate::geometry::Rect;
use crate::layers::{AttachOptions, LayerKind, WinWidgetHost};
use crate::stage::{self, LayerSpec};
use crate::{clickthrough, diag, input, screens};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindowBuilder};

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WidgetLayout { #[default] PerWindow, OneWindow }

/// `bg_scene`: which page draws the background, `rain-gl` (WebGL, the default) or `rain-window` (canvas 2D).
/// `one_bg`: the background goes on the primary monitor only (absent in the lab's requests: every monitor).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabSpec { pub kind: LayerKind, pub widgets: WidgetLayout, pub win_widget_host: WinWidgetHost, pub bg_scene: Option<String>, #[serde(default)] pub one_bg: bool }

/// The background scene for a requested name; anything unknown falls back to the WebGL one.
fn background_scene(requested: Option<&str>) -> &'static str {
    match requested {
        None | Some("rain-gl") => "rain-gl",
        Some("rain-window") => "rain-window",
        Some(other) => { diag::log(format!("unknown background scene {other:?}; using rain-gl")); "rain-gl" }
    }
}

#[derive(Debug, PartialEq)]
pub struct LabPreset { pub fps: u8, pub widgets: WidgetLayout, pub win_widget_host: WinWidgetHost, pub one_bg: bool }

pub fn parse_lab_args(args: &[String]) -> Option<LabPreset> {
    if !args.iter().any(|a| a == "--lab-preset=baseline") { return None; }
    let mut p = LabPreset { fps: 60, widgets: WidgetLayout::PerWindow, win_widget_host: WinWidgetHost::Bottom, one_bg: false };
    for a in args {
        if a == "--one-bg" { p.one_bg = true; }
        else if let Some(v) = a.strip_prefix("--fps=") {
            match v { "0" => p.fps = 0, "30" => p.fps = 30, "60" => p.fps = 60,
                _ => diag::log(format!("bad --fps value: {v}")) }
        } else if let Some(v) = a.strip_prefix("--widgets=") {
            match v { "per-window" => p.widgets = WidgetLayout::PerWindow, "one-window" => p.widgets = WidgetLayout::OneWindow,
                _ => diag::log(format!("bad --widgets value: {v}")) }
        } else if let Some(v) = a.strip_prefix("--win-widget-host=") {
            match v { "bottom" => p.win_widget_host = WinWidgetHost::Bottom, "desktop-child" => p.win_widget_host = WinWidgetHost::DesktopChild,
                _ => diag::log(format!("bad --win-widget-host value: {v}")) }
        }
    }
    Some(p)
}

/// `--no-lab` (only together with `--lab-preset=baseline`): the lab window is not created, so a
/// measurement counts only the layers and not the lab's web view. Without a preset the app would
/// have no window at all and nothing to close, so the flag is ignored there.
pub fn wants_lab_window(args: &[String]) -> bool {
    if !args.iter().any(|a| a == "--no-lab") { return true; }
    let preset = args.iter().any(|a| a == "--lab-preset=baseline");
    if !preset { diag::log("--no-lab ignored: it only applies together with --lab-preset=baseline"); }
    !preset
}

/// Builds the lab window from its entry in tauri.conf.json, which has `"create": false` so that
/// `--no-lab` runs never have it.
pub fn open_lab_window(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let config = app.config().app.windows.iter().find(|w| w.label == "lab").cloned()
        .ok_or("tauri.conf.json has no 'lab' window")?;
    WebviewWindowBuilder::from_config(app, &config)?.build()?;
    Ok(())
}

/// Widget slot size and spacing, in logical px. `src/scenes/widget-board.ts` repeats these and
/// `widget_slots`; the checklist compares the two layouts, so keep them identical.
const WIDGET_W: f64 = 240.0;
const WIDGET_H: f64 = 280.0;
const WIDGET_EDGE: f64 = 40.0;
const WIDGET_GAP: f64 = 24.0;

/// Top-left of each of `n` widget slots on a `w` x `h` monitor (logical px, relative to the monitor).
/// Columns fill top to bottom from the top-right corner and wrap to a new column on the left, so a
/// short screen never pushes a slot below its bottom edge.
fn widget_slots(w: f64, h: f64, n: usize) -> Vec<(f64, f64)> {
    let rows = (((h - 2.0 * WIDGET_EDGE + WIDGET_GAP) / (WIDGET_H + WIDGET_GAP)).floor() as usize).max(1);
    (0..n).map(|i| {
        let (col, row) = ((i / rows) as f64, (i % rows) as f64);
        (w - WIDGET_EDGE - WIDGET_W - col * (WIDGET_W + WIDGET_GAP), WIDGET_EDGE + row * (WIDGET_H + WIDGET_GAP))
    }).collect()
}

/// The screens, primary first.
fn screen_list(app: &AppHandle) -> Result<Vec<screens::Screen>, String> {
    let list = screens::list(app);
    if list.is_empty() { Err("no screen".to_string()) } else { Ok(list) }
}

/// Destroys every window whose label starts with `prefix` and waits until Tauri has
/// released the labels (removal is asynchronous), so the same labels can be reopened.
async fn close_prefix(app: &AppHandle, prefix: &str) -> Result<(), String> {
    // Also covers a window of this prefix that is gone and waiting to be reopened.
    #[cfg(windows)]
    stage::mark_closing(|l| l.starts_with(prefix));
    let labels: Vec<String> = app.webview_windows().into_keys().filter(|l| l.starts_with(prefix)).collect();
    stage::close_labels(app, &labels).await.map_err(|_| format!("timed out waiting for windows '{prefix}*' to close"))
}

async fn do_open(app: &AppHandle, spec: &LabSpec) -> Result<Vec<String>, String> {
    let opts = AttachOptions { win_widget_host: spec.win_widget_host };
    let all = screen_list(app)?;
    let primary = all[0];
    diag::log(format!("primary {:?} scale {}", primary.frame, primary.scale));
    let mut made = Vec::new();
    match spec.kind {
        LayerKind::Background => {
            close_prefix(app, "bg-").await?;
            // One-background runs: the primary screen only.
            let monitors = if spec.one_bg { &all[..1] } else { &all[..] };
            let scene = background_scene(spec.bg_scene.as_deref());
            for (i, m) in monitors.iter().enumerate() {
                let layer = stage::background_spec(i, m, scene);
                stage::open_layer(app, &layer, &opts)?;
                made.push(layer.label);
            }
            if let Err(e) = input::start(app) { diag::log(format!("desktop pointer start failed: {e}")); }
        }
        LayerKind::Widget => {
            close_prefix(app, "w-").await?;
            match spec.widgets {
                WidgetLayout::OneWindow => {
                    let layer = stage::widgets_spec(&primary);
                    stage::open_layer(app, &layer, &opts)?;
                    made.push(layer.label);
                }
                // Lab only: one window per widget, for comparing with the one-window layout.
                WidgetLayout::PerWindow => {
                    let s = primary.scale;
                    let f = primary.frame;
                    let (w, h) = ((WIDGET_W * s).round() as i32, (WIDGET_H * s).round() as i32);
                    let slots = widget_slots(f.w as f64 / s, f.h as f64 / s, 4);
                    for (i, name) in ["hourglass", "weather", "calendar", "note"].iter().enumerate() {
                        let (lx, ly) = slots[i];
                        let layer = LayerSpec {
                            label: format!("w-{name}"), scene: name.to_string(), kind: LayerKind::Widget,
                            rect: Rect { x: f.x + (lx * s).round() as i32, y: f.y + (ly * s).round() as i32, w, h },
                            scale: s, click_through: false,
                        };
                        stage::open_layer(app, &layer, &opts)?;
                        made.push(layer.label);
                    }
                }
            }
        }
        LayerKind::Character => {
            close_prefix(app, "ch").await?;
            let layer = stage::character_spec(&primary);
            stage::open_layer(app, &layer, &opts)?;
            made.push(layer.label);
        }
    }
    Ok(made)
}

#[tauri::command]
pub async fn lab_open(app: AppHandle, spec: LabSpec) -> Result<Vec<String>, String> {
    do_open(&app, &spec).await
}

/// Which panel of the quality mockup a `mockup-*` name shows, e.g. "mockup-a" -> "a".
fn mockup_panel(name: &str) -> Option<&str> {
    match name.strip_prefix("mockup-")? { p @ ("a" | "b" | "c") => Some(p), _ => None }
}

/// Opens the mockup in a plain borderless window (not attached to the desktop). If it is already
/// open, the page is reloaded with the other panel (a hash-only change would not rerun its script).
fn open_mockup(app: &AppHandle, panel: &str) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("mockup") {
        win.eval(format!("location.hash = '#{panel}'; location.reload();")).map_err(|e| e.to_string())?;
        return win.set_focus().map_err(|e| e.to_string());
    }
    let url = format!("lab/widget-quality.html#{panel}");
    let win = WebviewWindowBuilder::new(app, "mockup", WebviewUrl::App(url.into()))
        .decorations(false).resizable(false).visible(false).build().map_err(|e| format!("mockup: {e}"))?;
    // Size first, then position (macOS keeps the bottom-left corner on a resize).
    win.set_size(LogicalSize::new(1200.0, 560.0)).map_err(|e| e.to_string())?;
    win.set_position(LogicalPosition::new(80.0, 80.0)).map_err(|e| e.to_string())?;
    diag::log(format!("open mockup: panel {panel}"));
    win.show().map_err(|e| e.to_string())?;
    win.set_focus().map_err(|e| e.to_string())
}

/// The glass experiment: a still wallpaper on every monitor and one widget-layer window with two cards.
/// The window is 608x320 logical: two 238x226 cards with room for their shadows (see glass-test.ts).
async fn open_glass(app: &AppHandle, host: WinWidgetHost) -> Result<(), String> {
    let opts = AttachOptions { win_widget_host: host };
    let monitors = screen_list(app)?;
    let primary = monitors[0];
    close_prefix(app, "bg-").await?;
    for (i, m) in monitors.iter().enumerate() {
        stage::open_layer(app, &stage::background_spec(i, m, "still"), &opts)?;
    }
    if !app.webview_windows().keys().any(|l| l.starts_with("bg-")) { input::stop(); }
    close_prefix(app, "w-").await?;
    let s = primary.scale;
    let f = primary.frame;
    let (w, h) = ((608.0 * s).round() as i32, (320.0 * s).round() as i32);
    let rect = Rect { x: f.x + (f.w - w) / 2, y: f.y + (f.h - h) / 2, w, h };
    let glass = LayerSpec { label: "w-glass".into(), scene: "glass-test".into(), kind: LayerKind::Widget, rect, scale: s, click_through: false };
    stage::open_layer(app, &glass, &opts)
}

/// Lab experiments that are not a plain layer: "mockup-a|b|c" and "glass".
/// `win_widget_host` only matters on Windows (which host the widget-layer window attaches to).
#[tauri::command]
pub async fn lab_open_special(app: AppHandle, name: String, win_widget_host: Option<WinWidgetHost>) -> Result<(), String> {
    if let Some(panel) = mockup_panel(&name) { return open_mockup(&app, panel); }
    if name == "glass" { return open_glass(&app, win_widget_host.unwrap_or(WinWidgetHost::Bottom)).await; }
    Err(format!("unknown special: {name}"))
}

#[tauri::command]
pub async fn lab_close(app: AppHandle, prefix: String) -> Result<(), String> {
    let result = close_prefix(&app, &prefix).await;
    // The desktop pointer only feeds the background; stop it once no background is left.
    if !app.webview_windows().keys().any(|l| l.starts_with("bg-")) { input::stop(); }
    result
}

/// Which hit-rect reports get a diag line: the first one per label, then only a change in the number
/// of rects. The walker reports about twice a second, which would push every other line out of the
/// diag log within minutes.
#[derive(Debug, Default)]
struct HitRectLog { counts: HashMap<String, usize> }

impl HitRectLog {
    /// True if a report of `count` rects for `label` is logged; remembers the count.
    fn should_log(&mut self, label: &str, count: usize) -> bool {
        if self.counts.get(label) == Some(&count) { return false; }
        self.counts.insert(label.to_string(), count);
        true
    }
}

static HIT_RECT_LOG: Mutex<Option<HitRectLog>> = Mutex::new(None);

/// Widget rectangles of a click-through window, in physical screen px.
#[tauri::command]
pub fn lab_set_hit_rects(_app: AppHandle, label: String, rects: Vec<crate::geometry::Rect>) {
    let log = {
        let mut g = HIT_RECT_LOG.lock().unwrap_or_else(|e| e.into_inner());
        g.get_or_insert_with(HitRectLog::default).should_log(&label, rects.len())
    };
    if log { diag::log(format!("hit rects {label}: {}", rects.len())); }
    clickthrough::set_rects(&label, rects);
}

pub async fn open_preset(app: AppHandle, p: LabPreset) {
    for kind in [LayerKind::Background, LayerKind::Widget, LayerKind::Character] {
        let spec = LabSpec { kind, widgets: p.widgets, win_widget_host: p.win_widget_host, bg_scene: None, one_bg: p.one_bg };
        if let Err(e) = do_open(&app, &spec).await { diag::log(format!("preset open failed: {e}")); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn args(s: &[&str]) -> Vec<String> { s.iter().map(|x| x.to_string()).collect() }

    #[test] fn hit_rects_are_logged_first_per_label_then_only_when_the_count_changes() {
        let mut log = HitRectLog::default();
        assert!(log.should_log("ch", 1), "first report of the character");
        assert!(!log.should_log("ch", 1), "the walker reports twice a second; same count, no line");
        assert!(!log.should_log("ch", 1));
        assert!(log.should_log("w-all", 4), "first report of another window");
        assert!(log.should_log("ch", 0), "count changed");
        assert!(!log.should_log("ch", 0));
        assert!(log.should_log("ch", 1));
        assert!(!log.should_log("w-all", 4));
    }
    #[test] fn mockup_names_pick_a_panel() {
        assert_eq!(mockup_panel("mockup-a"), Some("a"));
        assert_eq!(mockup_panel("mockup-c"), Some("c"));
        assert_eq!(mockup_panel("mockup-d"), None);
        assert_eq!(mockup_panel("glass"), None);
    }
    #[test] fn background_scene_defaults_to_webgl() {
        assert_eq!(background_scene(None), "rain-gl", "the preset sends no scene");
        assert_eq!(background_scene(Some("rain-gl")), "rain-gl");
        assert_eq!(background_scene(Some("rain-window")), "rain-window");
        assert_eq!(background_scene(Some("hourglass")), "rain-gl", "only background scenes");
    }
    #[test] fn no_preset_means_no_auto_open() {
        assert_eq!(parse_lab_args(&args(&["app"])), None);
    }
    #[test] fn reads_all_preset_options() {
        assert_eq!(
            parse_lab_args(&args(&["app", "--lab-preset=baseline", "--fps=30", "--widgets=one-window", "--win-widget-host=desktop-child"])),
            Some(LabPreset { fps: 30, widgets: WidgetLayout::OneWindow, win_widget_host: WinWidgetHost::DesktopChild, one_bg: false }));
    }
    #[test] fn bad_values_fall_back_to_defaults() {
        assert_eq!(
            parse_lab_args(&args(&["app", "--lab-preset=baseline", "--fps=45", "--widgets=grid"])),
            Some(LabPreset { fps: 60, widgets: WidgetLayout::PerWindow, win_widget_host: WinWidgetHost::Bottom, one_bg: false }));
    }
    #[test] fn no_lab_drops_the_lab_window_only_with_a_preset() {
        assert!(wants_lab_window(&args(&["app"])));
        assert!(wants_lab_window(&args(&["app", "--lab-preset=baseline", "--fps=0"])));
        assert!(!wants_lab_window(&args(&["app", "--lab-preset=baseline", "--fps=0", "--no-lab"])));
        assert!(!wants_lab_window(&args(&["app", "--no-lab", "--lab-preset=baseline"])));
        assert!(wants_lab_window(&args(&["app", "--no-lab"])), "no preset: the lab is the only window");
    }
    #[test] fn no_lab_leaves_the_preset_unchanged() {
        assert_eq!(
            parse_lab_args(&args(&["app", "--lab-preset=baseline", "--fps=30", "--no-lab", "--widgets=one-window"])),
            Some(LabPreset { fps: 30, widgets: WidgetLayout::OneWindow, win_widget_host: WinWidgetHost::Bottom, one_bg: false }));
    }
    #[test] fn one_bg_is_read_and_off_by_default() {
        let one = |a: &[&str]| parse_lab_args(&args(a)).map(|p| p.one_bg);
        assert_eq!(one(&["app", "--lab-preset=baseline"]), Some(false));
        assert_eq!(one(&["app", "--lab-preset=baseline", "--one-bg"]), Some(true));
        assert_eq!(
            parse_lab_args(&args(&["app", "--one-bg", "--lab-preset=baseline", "--no-lab", "--fps=0", "--widgets=one-window"])),
            Some(LabPreset { fps: 0, widgets: WidgetLayout::OneWindow, win_widget_host: WinWidgetHost::Bottom, one_bg: true }));
    }
    #[test] fn widget_slots_wrap_to_a_new_column_on_short_screens() {
        assert_eq!(widget_slots(2560.0, 1080.0, 4), [(2280.0, 40.0), (2280.0, 344.0), (2280.0, 648.0), (2016.0, 40.0)]);
        assert_eq!(widget_slots(1512.0, 982.0, 4), [(1232.0, 40.0), (1232.0, 344.0), (1232.0, 648.0), (968.0, 40.0)]);
        assert_eq!(widget_slots(2560.0, 1440.0, 4), [(2280.0, 40.0), (2280.0, 344.0), (2280.0, 648.0), (2280.0, 952.0)]);
        assert_eq!(widget_slots(800.0, 100.0, 2), [(520.0, 40.0), (256.0, 40.0)], "at least one row");
    }
}
