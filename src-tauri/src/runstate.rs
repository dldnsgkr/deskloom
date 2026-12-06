//! The run state of the whole app: one frame-rate cap for every layer. Paused means 0 (a layer
//! draws once and stops), battery power means 30, otherwise 60. A measuring override (`forced`,
//! from `--fps=` or the lab's rate buttons) beats all of that. A change is announced through the
//! `fps-cap` event; a page that loads asks `fps_cap_state` for the current value.

use crate::{diag, power};
use serde::Serialize;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

pub const EVENT: &str = "fps-cap";

/// How often the power source is read. This is the only periodic work the run state does.
const POWER_POLL: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct FpsCap { pub fps: u8 }

/// `forced` wins, then paused (0), then battery (30), then 60.
pub fn fps_cap(paused: bool, on_battery: bool, forced: Option<u8>) -> u8 {
    if let Some(f) = forced { f } else if paused { 0 } else if on_battery { 30 } else { 60 }
}

/// The inputs of the cap. Every change returns the new cap only when the cap itself changed.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct RunState { paused: bool, on_battery: bool, forced: Option<u8> }

impl RunState {
    fn cap(&self) -> u8 { fps_cap(self.paused, self.on_battery, self.forced) }
    fn change(&mut self, f: impl FnOnce(&mut Self)) -> Option<u8> {
        let before = self.cap();
        f(self);
        let after = self.cap();
        (after != before).then_some(after)
    }
    #[allow(dead_code)] // the tray menu (a later task) is its caller
    fn set_paused(&mut self, paused: bool) -> Option<u8> { self.change(|s| s.paused = paused) }
    fn set_on_battery(&mut self, on_battery: bool) -> Option<u8> { self.change(|s| s.on_battery = on_battery) }
    fn set_forced(&mut self, forced: Option<u8>) -> Option<u8> { self.change(|s| s.forced = forced) }
}

static STATE: Mutex<RunState> = Mutex::new(RunState { paused: false, on_battery: false, forced: None });

fn state() -> std::sync::MutexGuard<'static, RunState> { STATE.lock().unwrap_or_else(|e| e.into_inner()) }

/// Announces `cap` when `changed` has one. Call without holding the lock.
fn announce(app: &AppHandle, changed: Option<u8>) {
    if let Some(fps) = changed {
        diag::log(format!("fps cap: {fps}"));
        let _ = app.emit(EVENT, FpsCap { fps });
    }
}

/// Sets the start values, before any layer opens: the measuring override and the power source.
pub fn init(forced: Option<u8>) {
    let mut s = state();
    s.forced = forced;
    s.on_battery = power::on_battery();
    diag::log(format!("run state: forced {forced:?}, on battery {}, cap {}", s.on_battery, s.cap()));
}

/// Keeps reading the power source. Spawn once the app runs.
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(POWER_POLL).await;
            let on_battery = power::on_battery();
            let changed = state().set_on_battery(on_battery);
            announce(&app, changed);
        }
    });
}

/// The tray menu's pause switch.
#[allow(dead_code)] // its caller comes with the tray menu
pub fn set_paused(app: &AppHandle, paused: bool) {
    let changed = state().set_paused(paused);
    announce(app, changed);
}

#[allow(dead_code)] // its caller comes with the tray menu
pub fn is_paused() -> bool { state().paused }

/// The cap now.
pub fn current() -> u8 { state().cap() }

/// The lab's rate buttons: a fixed rate, or None to follow pause and power again.
#[tauri::command]
pub fn lab_force_fps(app: AppHandle, fps: Option<u8>) -> Result<(), String> {
    if !matches!(fps, None | Some(0 | 30 | 60)) { return Err(format!("bad fps: {fps:?}")); }
    let changed = state().set_forced(fps);
    announce(&app, changed);
    Ok(())
}

/// Pages ask for the cap when they load: an event sent before their listener existed is lost.
#[tauri::command]
pub fn fps_cap_state() -> u8 { current() }

#[cfg(test)]
mod tests {
    use super::*;

    #[test] fn cap_follows_forced_then_pause_then_power() {
        assert_eq!(fps_cap(false, false, None), 60);
        assert_eq!(fps_cap(false, true, None), 30);
        assert_eq!(fps_cap(true, false, None), 0);
        assert_eq!(fps_cap(true, true, None), 0);
        assert_eq!(fps_cap(true, true, Some(60)), 60);
        assert_eq!(fps_cap(false, false, Some(0)), 0);
    }
    #[test] fn pause_unplug_plug_resume_sends_only_changes() {
        let mut s = RunState::default();
        assert_eq!(s.set_paused(true), Some(0));
        assert_eq!(s.set_on_battery(true), None);
        assert_eq!(s.set_on_battery(false), None);
        assert_eq!(s.set_paused(false), Some(60));
    }
    #[test] fn unplugging_while_running_halves_the_rate() {
        let mut s = RunState::default();
        assert_eq!(s.set_on_battery(true), Some(30));
        assert_eq!(s.set_on_battery(true), None);
        assert_eq!(s.set_on_battery(false), Some(60));
    }
    #[test] fn forced_overrides_and_can_be_released() {
        let mut s = RunState { forced: Some(30), ..RunState::default() };
        assert_eq!(s.cap(), 30);
        assert_eq!(s.set_paused(true), None, "forced stays at 30");
        assert_eq!(s.set_forced(Some(60)), Some(60));
        assert_eq!(s.set_forced(None), Some(0), "back to following: paused");
        assert_eq!(s.set_forced(Some(0)), None);
    }
    #[test] fn payload_is_fps_only() {
        assert_eq!(serde_json::to_string(&FpsCap { fps: 30 }).unwrap(), r#"{"fps":30}"#);
    }
}
