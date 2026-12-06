//! The stage: which layer windows the saved state asks for (`plan_layers`, pure) and opening or
//! closing windows to match it (`sync`). The lab opens its layer windows through `open_layer` too.

use crate::caps::{self, Caps};
use crate::geometry::Rect;
use crate::layers::{self, AttachOptions, LayerKind, WinWidgetHost};
use crate::screens::{self, Screen};
use crate::store::{self, Background, Settings, StageState};
use crate::{clickthrough, diag, input, runstate, watch};
use std::sync::{Mutex, MutexGuard, OnceLock};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
#[cfg(target_os = "macos")]
use tauri::{LogicalPosition, LogicalSize};
#[cfg(not(target_os = "macos"))]
use tauri::{PhysicalPosition, PhysicalSize};

/// Scene names the stage opens. The layer page knows them from `SCENES` in src/lab/hash.ts.
pub mod scene {
    /// The reactive background `rain`.
    pub const RAIN: &str = "rain-gl";
    /// Every widget in one window.
    pub const WIDGET_BOARD: &str = "widget-board";
    /// The character strip.
    pub const WALKER_STRIP: &str = "walker-strip";
}

const BACKGROUND_PREFIX: &str = "bg-";
const WIDGETS_LABEL: &str = "w-all";
const CHARACTER_LABEL: &str = "ch";

/// `Lab`: `--lab` or `--lab-preset=...` (the developer lab and its measuring presets). `Stage`: the app itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode { Stage, Lab }

pub fn mode_from_args(args: &[String]) -> Mode {
    if args.iter().any(|a| a == "--lab" || a.starts_with("--lab-preset=")) { Mode::Lab } else { Mode::Stage }
}

/// Measuring flags in stage mode: `--one-bg` puts a background on the primary screen only, and
/// `--fps=<0|30|60>` fixes the frame rate of every layer. Other values are ignored.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StageArgs { pub one_bg: bool, pub forced_fps: Option<u8> }

impl StageArgs {
    /// True when this run is a measuring run (any valid measuring flag was given).
    pub fn measuring(&self) -> bool { self.one_bg || self.forced_fps.is_some() }
}

pub fn stage_args(args: &[String]) -> StageArgs {
    let mut a = StageArgs::default();
    for arg in args {
        if arg == "--one-bg" { a.one_bg = true; }
        else if let Some(v) = arg.strip_prefix("--fps=") {
            match v {
                "0" => a.forced_fps = Some(0), "30" => a.forced_fps = Some(30), "60" => a.forced_fps = Some(60),
                _ => diag::log(format!("bad --fps value ignored: {v}")),
            }
        }
    }
    a
}

/// One layer window. `rect` is in physical px in the space of `screens::Screen`; `scale` is the
/// scale factor of the screen it belongs to.
#[derive(Clone, Debug, PartialEq)]
pub struct LayerSpec { pub label: String, pub scene: String, pub kind: LayerKind, pub rect: Rect, pub scale: f64, pub click_through: bool }

/// The background window for screen `index` of the list, drawing `scene`.
pub fn background_spec(index: usize, screen: &Screen, scene: &str) -> LayerSpec {
    LayerSpec {
        label: format!("{BACKGROUND_PREFIX}{index}"), scene: scene.to_string(), kind: LayerKind::Background,
        rect: screen.frame, scale: screen.scale, click_through: false,
    }
}

/// The one window holding every widget: the whole primary screen; clicks pass through except over a widget.
pub fn widgets_spec(primary: &Screen) -> LayerSpec {
    LayerSpec {
        label: WIDGETS_LABEL.to_string(), scene: scene::WIDGET_BOARD.to_string(), kind: LayerKind::Widget,
        rect: primary.frame, scale: primary.scale, click_through: true,
    }
}

/// The character strip along the bottom of the primary screen's work area; clicks pass through except over the character.
pub fn character_spec(primary: &Screen) -> LayerSpec {
    LayerSpec {
        label: CHARACTER_LABEL.to_string(), scene: scene::WALKER_STRIP.to_string(), kind: LayerKind::Character,
        rect: strip_rect(primary.work, primary.scale), scale: primary.scale, click_through: true,
    }
}

/// The scene of a reactive background; None for an id this build does not know.
fn reactive_scene(id: &str) -> Option<&'static str> {
    match id { "rain" => Some(scene::RAIN), _ => None }
}

/// The screen marked primary, else the first one.
fn primary_of(screens: &[Screen]) -> Option<&Screen> {
    screens.iter().find(|s| s.primary).or(screens.first())
}

/// The layers to show: a background on every screen of `screens` (a reactive one only; still images
/// come later), then the widget window and the character strip on the primary screen.
pub fn plan_layers(screens: &[Screen], state: &StageState, settings: &Settings, caps: &Caps) -> Vec<LayerSpec> {
    let Some(primary) = primary_of(screens) else { return Vec::new() };
    let mut plan = Vec::new();
    if caps.reactive_background
        && let Background::Reactive { id } = &state.background
        && let Some(scene) = reactive_scene(id)
    {
        plan.extend(screens.iter().enumerate().map(|(i, s)| background_spec(i, s, scene)));
    }
    if caps.widgets && state.widgets_on { plan.push(widgets_spec(primary)); }
    if caps.character && settings.character { plan.push(character_spec(primary)); }
    plan
}

/// Height of the character strip, logical px. `src/scenes/walker-strip.ts` fits the sprite and its jump inside it.
const STRIP_H: f64 = 160.0;

/// The strip along the bottom of a work area (physical px): its full width, `STRIP_H` logical px
/// tall (never taller than the area).
fn strip_rect(work: Rect, scale: f64) -> Rect {
    let area_h = work.h.max(0);
    let h = ((STRIP_H * scale).round() as i32).min(area_h);
    Rect { x: work.x, y: work.y + (area_h - h), w: work.w.max(0), h }
}

/// `r` in logical units (macOS points): x, y, width, height. A monitor's physical position is its
/// origin in points times that monitor's own scale, so dividing by the target monitor's scale gives
/// the points back. tao would divide by the window's current scale instead, which is wrong while the
/// new window still sits on a monitor with another scale (Retina MacBook plus a 1x display).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn logical_rect(r: Rect, scale: f64) -> (f64, f64, f64, f64) {
    let s = if scale > 0.0 { scale } else { 1.0 };
    (r.x as f64 / s, r.y as f64 / s, r.w as f64 / s, r.h as f64 / s)
}

/// Moves a new, hidden layer window to `rect`.
#[cfg(target_os = "macos")]
fn place(win: &tauri::WebviewWindow, rect: Rect, scale: f64) -> Result<(), String> {
    let (x, y, w, h) = logical_rect(rect, scale);
    // Size first: on macOS a later resize keeps the bottom-left corner, which would move the top-left.
    win.set_size(LogicalSize::new(w, h)).map_err(|e| e.to_string())?;
    win.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())
}

/// Moves a new, hidden layer window to `rect`.
#[cfg(not(target_os = "macos"))]
fn place(win: &tauri::WebviewWindow, rect: Rect, _scale: f64) -> Result<(), String> {
    // Position first: arriving on a monitor with another DPI makes tao rescale the window to keep its
    // logical size (WM_DPICHANGED); a size set after the move stays. attach() gets the rect as well.
    win.set_position(PhysicalPosition::new(rect.x, rect.y)).map_err(|e| e.to_string())?;
    win.set_size(PhysicalSize::new(rect.w.max(0) as u32, rect.h.max(0) as u32)).map_err(|e| e.to_string())
}

/// Windows: a window attached under Explorer's desktop windows is a child of them and is destroyed
/// with them when Explorer restarts. Such windows are reopened unless they were closed on purpose;
/// the flag per open window tells the two apart (set by `mark_closing`).
#[cfg(windows)]
static REOPEN: Mutex<Vec<(String, std::sync::Arc<std::sync::atomic::AtomicBool>)>> = Mutex::new(Vec::new());

/// Windows: the windows whose label `closing` accepts are being closed on purpose, so they are not
/// reopened, also when one of them is already gone and waiting to be reopened.
#[cfg(windows)]
pub fn mark_closing(closing: impl Fn(&str) -> bool) {
    let mut v = lock(&REOPEN);
    v.retain(|(label, flag)| {
        if !closing(label.as_str()) { return true; }
        flag.store(true, std::sync::atomic::Ordering::SeqCst);
        false
    });
}

#[cfg(windows)]
fn reopen_when_host_dies(win: &tauri::WebviewWindow, spec: &LayerSpec, host: WinWidgetHost) {
    use std::sync::{atomic::{AtomicBool, Ordering}, Arc};
    let closing = Arc::new(AtomicBool::new(false));
    {
        let mut v = lock(&REOPEN);
        v.retain(|(l, _)| l.as_str() != spec.label.as_str());
        v.push((spec.label.clone(), closing.clone()));
    }
    let (app, spec) = (win.app_handle().clone(), spec.clone());
    win.on_window_event(move |e| {
        if !matches!(e, tauri::WindowEvent::Destroyed) || closing.load(Ordering::SeqCst) { return; }
        diag::log(format!("{} was destroyed without being closed (Explorer restarted?); reopening once the desktop is back", spec.label));
        let (app, spec, closing) = (app.clone(), spec.clone(), closing.clone());
        tauri::async_runtime::spawn(async move {
            let label = spec.label.clone();
            // Bounded by time: each desktop_ready() call can itself block for up to ~1 s.
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
            let mut ready = false;
            while std::time::Instant::now() < deadline {
                if closing.load(Ordering::SeqCst) { return; }
                if tauri::async_runtime::spawn_blocking(layers::desktop_ready).await.unwrap_or(false) { ready = true; break; }
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            }
            if !ready { diag::log(format!("{label}: the desktop did not come back within a minute; not reopening")); return; }
            for _ in 0..100 {
                if app.get_webview_window(&label).is_none() { break; }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            if closing.load(Ordering::SeqCst) { return; }
            match open_layer(&app, &spec, &AttachOptions { win_widget_host: host }) {
                Ok(()) => diag::log(format!("{label} reopened")),
                Err(e) => diag::log(format!("{label} reopen failed: {e}")),
            }
        });
    });
}

/// Opens the window `spec` describes: places it, attaches it to the desktop layer, starts the
/// visibility watch and (for a click-through window) click-through, then shows it. The page draws
/// `spec.scene` at the current cap (`runstate`; 0: drawn once, then stopped). Watch and click-through drop the window
/// themselves when it is destroyed.
pub fn open_layer(app: &AppHandle, spec: &LayerSpec, opts: &AttachOptions) -> Result<(), String> {
    open_layer_as(app, spec, opts, false)
}

/// Whether a window whose attach `attached` (true: it worked) is shown. The lab shows a window that
/// could not be attached, to look at it; the stage does not: it would be a normal-level window over the desktop.
fn shown_after_attach(attached: bool, strict: bool) -> bool { attached || !strict }

/// `open_layer`; with `strict`, a window that could not be attached is closed instead of shown.
fn open_layer_as(app: &AppHandle, spec: &LayerSpec, opts: &AttachOptions, strict: bool) -> Result<(), String> {
    let label = spec.label.as_str();
    // The hash is the first value; the page then asks for the cap and listens for `fps-cap`.
    let url = format!("layer.html#scene={}&fps={}", spec.scene, runstate::current());
    let win = WebviewWindowBuilder::new(app, label, WebviewUrl::App(url.into()))
        .transparent(true).decorations(false).shadow(false).resizable(false)
        .skip_taskbar(true).visible_on_all_workspaces(true).focused(false).visible(false)
        .build().map_err(|e| format!("{label}: {e}"))?;
    let r = spec.rect;
    diag::log(format!("open {label}: rect x={} y={} w={} h={} (monitor scale {})", r.x, r.y, r.w, r.h, spec.scale));
    place(&win, r, spec.scale)?;
    let mut attached = true;
    match layers::attach(&win, spec.kind, r, opts) {
        Ok(report) => {
            diag::log(format!("attach {label}: {} {}", report.method, report.detail));
            #[cfg(windows)]
            if matches!(report.method.as_str(), "win-legacy-workerw" | "win-progman" | "win-widget-desktop-child") {
                reopen_when_host_dies(&win, spec, opts.win_widget_host);
            }
            diag::record_attach(report);
        }
        Err(e) => { attached = false; diag::log(format!("attach {label} failed: {e}")); }
    }
    if !shown_after_attach(attached, strict) {
        diag::log(format!("{label}: not attached to the desktop; closing it instead of showing it"));
        let _ = win.destroy();
        return Err(format!("{label}: could not be attached to the desktop"));
    }
    // Before show(), so the first occlusion report (hidden -> visible) is not missed.
    if let Err(e) = watch::track(&win) { diag::log(format!("watch {label} failed: {e}")); }
    if spec.click_through { clickthrough::start(win.clone()); }
    win.show().map_err(|e| e.to_string())
}

/// Destroys the windows with these labels and waits until Tauri has released the labels (removal
/// is asynchronous), so the same labels can be opened again.
pub async fn close_labels(app: &AppHandle, labels: &[String]) -> Result<(), String> {
    #[cfg(windows)]
    mark_closing(|l| labels.iter().any(|x| x.as_str() == l));
    for label in labels {
        if let Some(win) = app.get_webview_window(label) { let _ = win.hide(); let _ = win.destroy(); }
    }
    for _ in 0..100 {
        if labels.iter().all(|l| app.get_webview_window(l).is_none()) { return Ok(()); }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    Err(format!("timed out waiting for {} to close", labels.join(", ")))
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

/// One `sync` runs at a time; a call while one runs asks it for one more pass instead of running beside it.
#[derive(Debug, Default)]
struct Serial { running: bool, again: bool }

impl Serial {
    /// True if the caller runs the passes; false if a running sync takes one more pass for it.
    fn begin(&mut self) -> bool {
        if self.running { self.again = true; return false; }
        self.running = true;
        true
    }
    /// After a pass: true if another pass was asked for meanwhile; otherwise the sync is over.
    fn another_pass(&mut self) -> bool {
        if self.again { self.again = false; return true; }
        self.running = false;
        false
    }
}

static SERIAL: Mutex<Serial> = Mutex::new(Serial { running: false, again: false });

/// Re-syncs after a sync that failed (a layer did not open or attach, for example while the machine is
/// busy at login): at most this many in a row, `RETRY_DELAY` apart.
const RETRIES: u8 = 3;
const RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(5);

/// What follows a sync.
#[derive(Debug, PartialEq, Eq)]
enum AfterSync { Nothing, RetryLater, GiveUp }

/// The re-sync series: failed syncs in a row and whether a re-sync is waiting. A sync without errors
/// ends the series; a sync for another reason (screen change, second launch) starts a new one. Only
/// one re-sync waits at a time, so the series never runs longer than `RETRIES` re-syncs.
#[derive(Debug, Default)]
struct Retry { failed: u8, waiting: bool }

impl Retry {
    /// After a sync that ran its passes. `retry`: the sync was a re-sync from this series.
    fn after_sync(&mut self, ok: bool, retry: bool) -> AfterSync {
        if ok { self.failed = 0; return AfterSync::Nothing; }
        self.failed = if retry { self.failed.saturating_add(1) } else { 1 };
        if self.waiting { return AfterSync::Nothing; }
        if self.failed > RETRIES { return AfterSync::GiveUp; }
        self.waiting = true;
        AfterSync::RetryLater
    }
    /// The waiting re-sync starts now.
    fn fired(&mut self) { self.waiting = false; }
}

static RETRY: Mutex<Retry> = Mutex::new(Retry { failed: 0, waiting: false });

/// The specs the stage opened its windows with.
static OPENED: Mutex<Vec<LayerSpec>> = Mutex::new(Vec::new());

fn is_stage_label(label: &str) -> bool {
    label.starts_with(BACKGROUND_PREFIX) || label == WIDGETS_LABEL || label == CHARACTER_LABEL
}

/// What a pass changes: the labels to close and the layers to open. `open` lists every stage window
/// that exists, with the spec it was opened with (None: unknown, so it is reopened). A window whose
/// spec is in the plan stays as it is; every other one is closed, and every planned layer without a
/// staying window is opened.
fn changes(open: &[(String, Option<LayerSpec>)], plan: &[LayerSpec]) -> (Vec<String>, Vec<LayerSpec>) {
    let stays = |spec: &Option<LayerSpec>| spec.as_ref().is_some_and(|s| plan.contains(s));
    let close: Vec<String> = open.iter().filter(|(_, spec)| !stays(spec)).map(|(l, _)| l.clone()).collect();
    let kept: Vec<&str> = open.iter().filter(|(_, spec)| stays(spec)).map(|(l, _)| l.as_str()).collect();
    let to_open = plan.iter().filter(|s| !kept.contains(&s.label.as_str())).cloned().collect();
    (close, to_open)
}

/// This process's measuring flags, read once.
pub fn args() -> StageArgs {
    static ARGS: OnceLock<StageArgs> = OnceLock::new();
    *ARGS.get_or_init(|| stage_args(&std::env::args().collect::<Vec<_>>()))
}

/// The saved settings and stage state from the app data folder; defaults for anything unreadable.
fn load_saved(app: &AppHandle) -> (Settings, StageState) {
    match app.path().app_data_dir() {
        Ok(dir) => (store::load(&dir, store::SETTINGS_FILE), store::load(&dir, store::STATE_FILE)),
        Err(e) => {
            diag::log(format!("stage: no app data folder ({e}); using defaults"));
            (Settings::default(), StageState::default())
        }
    }
}

/// Opens, keeps or closes the layer windows so that they match `plan_layers` for the current
/// screens and saved state: a layer whose rect or scene changed is closed and opened again.
/// Safe to call at any time: calls never overlap, and a call during a sync makes it run once more.
/// A sync that fails is retried a few times (`Retry`).
pub async fn sync(app: &AppHandle) -> Result<(), String> { sync_as(app, false).await }

async fn sync_as(app: &AppHandle, retry: bool) -> Result<(), String> {
    if !lock(&SERIAL).begin() { return Ok(()); }
    let result = loop {
        let result = sync_once(app).await;
        if !lock(&SERIAL).another_pass() { break result; }
        if let Err(e) = result { diag::log(format!("stage: {e}")); }
    };
    let next = lock(&RETRY).after_sync(result.is_ok(), retry);
    match next {
        AfterSync::Nothing => {}
        AfterSync::RetryLater => schedule_retry(app),
        AfterSync::GiveUp => diag::log(format!("stage: still failing after {RETRIES} retries; trying again at the next screen change or launch")),
    }
    result
}

/// Runs a re-sync after `RETRY_DELAY`.
fn schedule_retry(app: &AppHandle) {
    diag::log(format!("stage: the sync failed; trying again in {} s", RETRY_DELAY.as_secs()));
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(RETRY_DELAY).await;
        lock(&RETRY).fired();
        if let Err(e) = sync_as(&app, true).await { diag::log(format!("stage: {e}")); }
    });
}

async fn sync_once(app: &AppHandle) -> Result<(), String> {
    let args = args();
    let all = screens::list(app);
    let screens: Vec<Screen> = if args.one_bg { primary_of(&all).into_iter().copied().collect() } else { all };
    let (settings, state) = load_saved(app);
    let plan = plan_layers(&screens, &state, &settings, caps::current());
    let open: Vec<(String, Option<LayerSpec>)> = {
        let windows = app.webview_windows();
        let mut opened = lock(&OPENED);
        // A window the OS destroyed (Windows: with Explorer) is no longer open.
        opened.retain(|s| windows.contains_key(&s.label));
        windows.into_keys().filter(|l| is_stage_label(l))
            .map(|l| { let spec = opened.iter().find(|s| s.label == l).cloned(); (l, spec) }).collect()
    };
    let (close, to_open) = changes(&open, &plan);
    let labels = |v: &[LayerSpec]| v.iter().map(|s| s.label.as_str()).collect::<Vec<_>>().join(" ");
    diag::log(format!("stage: {} screen(s), plan [{}], close [{}], open [{}]",
        screens.len(), labels(&plan), close.join(" "), labels(&to_open)));
    let mut errors = Vec::new();
    if !close.is_empty() {
        lock(&OPENED).retain(|s| !close.contains(&s.label));
        if let Err(e) = close_labels(app, &close).await { errors.push(e); }
    }
    // A planned window that is gone may still be waiting to be reopened with its old spec.
    #[cfg(windows)]
    mark_closing(|l| to_open.iter().any(|s| s.label.as_str() == l));
    let opts = AttachOptions { win_widget_host: WinWidgetHost::Bottom };
    for spec in &to_open {
        match open_layer_as(app, spec, &opts, true) {
            Ok(()) => lock(&OPENED).push(spec.clone()),
            Err(e) => errors.push(e),
        }
    }
    // The desktop pointer only feeds the backgrounds.
    if app.webview_windows().keys().any(|l| l.starts_with(BACKGROUND_PREFIX)) {
        if let Err(e) = input::start(app) { diag::log(format!("desktop pointer start failed: {e}")); }
    } else {
        input::stop();
    }
    if errors.is_empty() { Ok(()) } else { Err(errors.join("; ")) }
}

/// Stage mode: opens the saved layers and matches them to the screens again after every change.
pub async fn start(app: AppHandle) {
    let handle = app.clone();
    screens::on_change(&app, move || {
        let app = handle.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = sync(&app).await { diag::log(format!("stage: {e}")); }
        });
    });
    if let Err(e) = sync(&app).await { diag::log(format!("stage: {e}")); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::caps::{caps_for, Os, ALL};
    use crate::store::Background;

    fn r(x: i32, y: i32, w: i32, h: i32) -> Rect { Rect { x, y, w, h } }
    fn s(a: &[&str]) -> Vec<String> { a.iter().map(|x| x.to_string()).collect() }
    fn screen(id: u32, frame: Rect, work: Rect, scale: f64, primary: bool) -> Screen { Screen { id, frame, work, scale, primary } }
    /// Primary 2560x1080 at the origin, 1920x1080 to its left; work areas equal the frames.
    fn two_screens() -> Vec<Screen> {
        vec![screen(1, r(0, 0, 2560, 1080), r(0, 0, 2560, 1080), 1.0, true),
             screen(2, r(-1920, 0, 1920, 1080), r(-1920, 0, 1920, 1080), 1.0, false)]
    }
    fn labels(l: &[LayerSpec]) -> Vec<&str> { l.iter().map(|x| x.label.as_str()).collect() }

    #[test] fn only_the_lab_shows_a_window_that_could_not_be_attached() {
        assert!(shown_after_attach(true, true)); assert!(shown_after_attach(true, false));
        assert!(shown_after_attach(false, false)); assert!(!shown_after_attach(false, true));
    }

    #[test] fn default_state_on_two_screens() {
        let l = plan_layers(&two_screens(), &StageState::default(), &Settings::default(), &ALL);
        assert_eq!(labels(&l), ["bg-0", "bg-1", "w-all", "ch"]);
        assert_eq!(l[0].rect, r(0, 0, 2560, 1080)); assert_eq!(l[1].rect, r(-1920, 0, 1920, 1080));
        assert_eq!(l[2].rect, r(0, 0, 2560, 1080)); assert!(l[2].click_through);
        assert_eq!(l[3].rect, r(0, 920, 2560, 160)); assert!(l[3].click_through); // work area bottom is 1080
        assert!(!l[0].click_through && !l[1].click_through);
        assert_eq!(l.iter().map(|x| (x.scene.as_str(), x.kind)).collect::<Vec<_>>(),
            [("rain-gl", LayerKind::Background), ("rain-gl", LayerKind::Background),
             ("widget-board", LayerKind::Widget), ("walker-strip", LayerKind::Character)]);
    }
    #[test] fn retina_strip_is_scaled() {
        let retina = [screen(1, r(0, 0, 3024, 1964), r(0, 76, 3024, 1748), 2.0, true)];
        let l = plan_layers(&retina, &StageState::default(), &Settings::default(), &ALL);
        let ch = l.iter().find(|x| x.label == "ch").unwrap();
        assert_eq!(ch.rect, r(0, 1504, 3024, 320));
        assert_eq!(ch.scale, 2.0);
    }
    #[test] fn character_off() {
        let settings = Settings { character: false, ..Settings::default() };
        let l = plan_layers(&two_screens(), &StageState::default(), &settings, &ALL);
        assert_eq!(labels(&l), ["bg-0", "bg-1", "w-all"]);
    }
    #[test] fn widgets_off() {
        let state = StageState { widgets_on: false, ..StageState::default() };
        let l = plan_layers(&two_screens(), &state, &Settings::default(), &ALL);
        assert_eq!(labels(&l), ["bg-0", "bg-1", "ch"]);
    }
    #[test] fn windows_10_gets_nothing_reactive() {
        let s = two_screens();
        assert!(plan_layers(&s, &StageState::default(), &Settings::default(), &caps_for(Os::Windows { build: 19045 })).is_empty());
    }
    #[test] fn windows_11_gets_everything() { assert_eq!(caps_for(Os::Windows { build: 22631 }), ALL); }
    #[test] fn no_background() {
        let state = StageState { background: Background::None, ..StageState::default() };
        assert_eq!(labels(&plan_layers(&two_screens(), &state, &Settings::default(), &ALL)), ["w-all", "ch"]);
    }
    #[test] fn still_background_is_not_opened_yet() {
        let state = StageState { background: Background::Still { id: "dusk".into() }, ..StageState::default() };
        assert_eq!(labels(&plan_layers(&two_screens(), &state, &Settings::default(), &ALL)), ["w-all", "ch"]);
    }
    #[test] fn unknown_reactive_background_is_not_opened() {
        let state = StageState { background: Background::Reactive { id: "snow".into() }, ..StageState::default() };
        assert_eq!(labels(&plan_layers(&two_screens(), &state, &Settings::default(), &ALL)), ["w-all", "ch"]);
    }
    #[test] fn one_screen_after_unplug() {
        let one = &two_screens()[..1];
        assert_eq!(labels(&plan_layers(one, &StageState::default(), &Settings::default(), &ALL)), ["bg-0", "w-all", "ch"]);
    }
    #[test] fn widgets_and_character_follow_the_primary_screen() {
        // The primary is listed second: the widget and strip windows still go on it.
        let mut list = two_screens();
        list.reverse();
        let l = plan_layers(&list, &StageState::default(), &Settings::default(), &ALL);
        assert_eq!(l[2].rect, r(0, 0, 2560, 1080));
        assert_eq!(l[3].rect, r(0, 920, 2560, 160));
    }
    #[test] fn no_screens_plans_nothing() {
        assert!(plan_layers(&[], &StageState::default(), &Settings::default(), &ALL).is_empty());
    }
    #[test] fn measuring_args() {
        assert_eq!(stage_args(&s(&["app", "--one-bg", "--fps=30"])), StageArgs { one_bg: true, forced_fps: Some(30) });
        assert_eq!(stage_args(&s(&["app", "--fps=45"])).forced_fps, None);
        assert_eq!(stage_args(&s(&["app", "--fps=0"])).forced_fps, Some(0));
        assert_eq!(stage_args(&s(&["app"])), StageArgs { one_bg: false, forced_fps: None });
    }
    #[test] fn measuring_run_is_detected() {
        assert!(!StageArgs::default().measuring());
        assert!(stage_args(&s(&["app", "--one-bg"])).measuring());
        assert!(stage_args(&s(&["app", "--fps=30"])).measuring());
        assert!(!stage_args(&s(&["app", "--fps=abc"])).measuring());
    }
    #[test] fn lab_mode() {
        assert_eq!(mode_from_args(&s(&["app", "--lab"])), Mode::Lab);
        assert_eq!(mode_from_args(&s(&["app", "--lab-preset=baseline"])), Mode::Lab);
        assert_eq!(mode_from_args(&s(&["app"])), Mode::Stage);
        assert_eq!(mode_from_args(&s(&["app", "--one-bg", "--fps=30"])), Mode::Stage);
    }

    #[test] fn sync_keeps_equal_layers_reopens_changed_ones_and_closes_the_rest() {
        let before = plan_layers(&two_screens(), &StageState::default(), &Settings::default(), &ALL);
        let after = plan_layers(&two_screens()[..1], &StageState::default(), &Settings::default(), &ALL);
        let mut moved_ch = before[3].clone();
        moved_ch.rect.y = 900;
        let open = vec![("bg-0".to_string(), Some(before[0].clone())), ("bg-1".to_string(), Some(before[1].clone())),
                        ("w-all".to_string(), None), ("ch".to_string(), Some(moved_ch))];
        let (close, to_open) = changes(&open, &after);
        assert_eq!(close, ["bg-1", "w-all", "ch"]);
        assert_eq!(labels(&to_open), ["w-all", "ch"]);
    }
    #[test] fn sync_with_nothing_changed_does_nothing() {
        let plan = plan_layers(&two_screens(), &StageState::default(), &Settings::default(), &ALL);
        let open: Vec<_> = plan.iter().map(|s| (s.label.clone(), Some(s.clone()))).collect();
        let (close, to_open) = changes(&open, &plan);
        assert!(close.is_empty() && to_open.is_empty());
        let (close, to_open) = changes(&[], &plan);
        assert!(close.is_empty());
        assert_eq!(labels(&to_open), ["bg-0", "bg-1", "w-all", "ch"]);
    }
    #[test] fn a_scene_change_reopens_the_layer() {
        let plan = plan_layers(&two_screens()[..1], &StageState::default(), &Settings::default(), &ALL);
        let mut other = plan[0].clone();
        other.scene = "rain-window".into();
        let (close, to_open) = changes(&[("bg-0".to_string(), Some(other))], &plan);
        assert_eq!(close, ["bg-0"]);
        assert_eq!(labels(&to_open), ["bg-0", "w-all", "ch"]);
    }
    #[test] fn syncs_run_one_at_a_time_and_calls_meanwhile_get_one_more_pass() {
        let mut s = Serial::default();
        assert!(s.begin());
        assert!(!s.begin(), "a second call while the first runs does not run beside it");
        assert!(!s.begin());
        assert!(s.another_pass(), "the calls meanwhile ask for one more pass");
        assert!(!s.another_pass(), "and only one");
        assert!(s.begin(), "free again");
        assert!(!s.another_pass());
    }
    #[test] fn a_failed_sync_is_retried_at_most_three_times_in_a_row() {
        let mut r = Retry::default();
        assert_eq!(r.after_sync(false, false), AfterSync::RetryLater, "a layer did not open");
        for n in 2..=RETRIES {
            r.fired();
            assert_eq!(r.after_sync(false, true), AfterSync::RetryLater, "retry {n} is scheduled");
        }
        r.fired();
        assert_eq!(r.after_sync(false, true), AfterSync::GiveUp, "the last retry failed too");
    }
    #[test] fn retries_end_on_success_and_never_run_forever() {
        let mut r = Retry::default();
        assert_eq!(r.after_sync(false, false), AfterSync::RetryLater);
        r.fired();
        assert_eq!(r.after_sync(true, true), AfterSync::Nothing, "the retry worked");
        // Failing over and over: only RETRIES re-syncs are ever scheduled.
        let mut scheduled = 0;
        let mut retry = false;
        for _ in 0..100 {
            match r.after_sync(false, retry) {
                AfterSync::RetryLater => { scheduled += 1; r.fired(); retry = true; }
                _ => break,
            }
        }
        assert_eq!(scheduled, usize::from(RETRIES));
    }
    #[test] fn a_sync_for_another_reason_starts_a_new_series() {
        let mut r = Retry::default();
        assert_eq!(r.after_sync(false, false), AfterSync::RetryLater);
        for _ in 0..RETRIES { r.fired(); r.after_sync(false, true); }
        assert_eq!(r.after_sync(false, false), AfterSync::RetryLater, "a screen change failed: retried again");
    }
    #[test] fn only_one_retry_waits_at_a_time() {
        let mut r = Retry::default();
        assert_eq!(r.after_sync(false, false), AfterSync::RetryLater);
        assert_eq!(r.after_sync(false, false), AfterSync::Nothing, "a screen change failed while a retry waits");
        r.fired();
        assert_eq!(r.after_sync(false, true), AfterSync::RetryLater);
        assert_eq!(r.after_sync(true, false), AfterSync::Nothing);
    }
    #[test] fn the_layer_page_knows_every_stage_scene() {
        let page = include_str!("../../src/lab/hash.ts");
        for name in [scene::RAIN, scene::WIDGET_BOARD, scene::WALKER_STRIP] {
            assert!(page.contains(&format!("'{name}'")), "{name} is missing from SCENES in src/lab/hash.ts");
        }
    }
    #[test] fn strip_sits_on_the_bottom_of_the_work_area() {
        // 2560x1080 at 1x with a 25 px menu bar on top.
        assert_eq!(strip_rect(r(0, 25, 2560, 1055), 1.0), r(0, 920, 2560, 160));
        // Retina MacBook: 3024x1964 px, menu bar 74 px, Dock 0 -> strip is 320 px tall.
        assert_eq!(strip_rect(r(0, 74, 3024, 1890), 2.0), r(0, 1644, 3024, 320));
        // A work area left of the origin keeps its x.
        assert_eq!(strip_rect(r(-1920, 0, 1920, 1040), 1.0), r(-1920, 880, 1920, 160));
        // A tiny area is never exceeded.
        assert_eq!(strip_rect(r(0, 0, 800, 100), 1.0), r(0, 0, 800, 100));
    }
    #[test] fn logical_rect_divides_by_the_target_monitors_scale() {
        // Retina MacBook (2x) at the origin, 1x display to its right at x = 1512 pt: tauri reports
        // the 1x display at physical (1512, 0) and the MacBook at 3024x1964.
        assert_eq!(logical_rect(r(1512, 0, 1920, 1080), 1.0), (1512.0, 0.0, 1920.0, 1080.0));
        assert_eq!(logical_rect(r(0, 0, 3024, 1964), 2.0), (0.0, 0.0, 1512.0, 982.0));
        // 2x display left of the primary at -1920 pt: physical x is -3840.
        assert_eq!(logical_rect(r(-3840, -200, 3840, 2160), 2.0), (-1920.0, -100.0, 1920.0, 1080.0));
        // A widget on the Retina screen: 240x280 pt at 2x.
        assert_eq!(logical_rect(r(2464, 80, 480, 560), 2.0), (1232.0, 40.0, 240.0, 280.0));
        // A bad scale never divides by zero.
        assert_eq!(logical_rect(r(10, 20, 30, 40), 0.0), (10.0, 20.0, 30.0, 40.0));
    }
}
