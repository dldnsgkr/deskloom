//! The resident app's only UI for now: the menu bar / tray icon and its menu.

use crate::{diag, runstate, stage, store};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};
use tauri_plugin_autostart::ManagerExt;

const TRAY_ID: &str = "main";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MenuEntry { pub id: &'static str, pub text: &'static str, pub enabled: bool, pub checked: Option<bool> }

/// What the menu holds for the current state; `build_menu` turns it into the native menu.
pub fn menu_model(paused: bool, autostart: bool) -> Vec<MenuEntry> {
    vec![
        // Opens the decoration window, which does not exist before plan 6.
        MenuEntry { id: "open-decor", text: "꾸미기 열기", enabled: false, checked: None },
        MenuEntry { id: "pause", text: "잠시 멈추기", enabled: true, checked: Some(paused) },
        MenuEntry { id: "autostart", text: "로그인할 때 시작", enabled: true, checked: Some(autostart) },
        MenuEntry { id: "quit", text: "종료", enabled: true, checked: None },
    ]
}

fn build_menu(app: &AppHandle, paused: bool, autostart: bool) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;
    for e in menu_model(paused, autostart) {
        match e.checked {
            Some(c) => menu.append(&CheckMenuItem::with_id(app, e.id, e.text, e.enabled, c, None::<&str>)?)?,
            None => menu.append(&MenuItem::with_id(app, e.id, e.text, e.enabled, None::<&str>)?)?,
        }
    }
    Ok(menu)
}

fn data_dir(app: &AppHandle) -> Option<std::path::PathBuf> {
    match app.path().app_data_dir() {
        Ok(d) => Some(d),
        Err(e) => { diag::log(format!("tray: no app data folder ({e})")); None }
    }
}

fn saved_autostart(app: &AppHandle) -> bool {
    data_dir(app).map_or(store::Settings::default().autostart, |d| store::load::<store::Settings>(&d, store::SETTINGS_FILE).autostart)
}

/// Shows the current state in the menu by replacing the tray's menu.
fn refresh_menu(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    match build_menu(app, runstate::is_paused(), saved_autostart(app)) {
        Ok(menu) => if let Err(e) = tray.set_menu(Some(menu)) { diag::log(format!("tray: set menu failed: {e}")); },
        Err(e) => diag::log(format!("tray: build menu failed: {e}")),
    }
}

/// Registers or removes the login start with the OS. A development build never registers: the
/// executable would be the build output.
fn apply_autostart(app: &AppHandle, on: bool) -> Result<(), String> {
    if cfg!(debug_assertions) { diag::log(format!("tray: autostart {on} (development build: not registered with the OS)")); return Ok(()); }
    let manager = app.autolaunch();
    if on { manager.enable() } else { manager.disable() }.map_err(|e| e.to_string())
}

/// Flips the login start and records it in `settings.json`. A file from a newer version is not replaced.
fn toggle_autostart(app: &AppHandle) {
    if stage::args().measuring() {
        diag::log("tray: measuring run; the login start choice is not changed");
        refresh_menu(app);
        return;
    }
    let Some(dir) = data_dir(app) else { return };
    let mut settings: store::Settings = store::load(&dir, store::SETTINGS_FILE);
    let status = store::status(&dir, store::SETTINGS_FILE);
    settings.autostart = !settings.autostart;
    if let Err(e) = apply_autostart(app, settings.autostart) {
        diag::log(format!("tray: autostart {} failed: {e}", settings.autostart));
        refresh_menu(app);
        return;
    }
    if status == store::FileStatus::Newer {
        diag::log("tray: settings.json comes from a newer version; the autostart choice is not saved");
    } else if let Err(e) = store::save(&dir, store::SETTINGS_FILE, &settings) {
        diag::log(format!("tray: {e}"));
    }
    refresh_menu(app);
}

/// Makes the OS login entry match the saved choice; a first run (no settings file) turns it on.
/// Nothing is written: the missing file already reads as the default, which is on.
fn sync_autostart(app: &AppHandle) {
    if stage::args().measuring() {
        diag::log("tray: measuring run; the login start is left as it is");
        return;
    }
    let want = saved_autostart(app);
    if let Err(e) = apply_autostart(app, want) { diag::log(format!("tray: autostart sync failed: {e}")); }
}

fn icon() -> tauri::Result<Image<'static>> {
    #[cfg(target_os = "macos")]
    return Image::from_bytes(include_bytes!("../icons/tray.png"));
    #[cfg(not(target_os = "macos"))]
    return Image::from_bytes(include_bytes!("../icons/tray@win.png"));
}

/// Creates the icon and its menu and brings the login start in line with the saved choice. Stage mode only.
pub fn create(app: &AppHandle) -> tauri::Result<()> {
    sync_autostart(app);
    let menu = build_menu(app, runstate::is_paused(), saved_autostart(app))?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon()?)
        .icon_as_template(true)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .tooltip("")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "pause" => { runstate::set_paused(app, !runstate::is_paused()); refresh_menu(app); }
            "autostart" => toggle_autostart(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    diag::log("tray: created");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(m: &[MenuEntry]) -> Vec<&str> { m.iter().map(|e| e.id).collect() }
    fn entry<'a>(m: &'a [MenuEntry], id: &str) -> &'a MenuEntry { m.iter().find(|e| e.id == id).unwrap() }

    #[test]
    fn menu_has_the_four_entries_in_order() {
        let m = menu_model(false, true);
        assert_eq!(ids(&m), ["open-decor", "pause", "autostart", "quit"]);
        assert!(!entry(&m, "open-decor").enabled);
        assert!(entry(&m, "pause").enabled && entry(&m, "autostart").enabled && entry(&m, "quit").enabled);
        assert_eq!(entry(&m, "pause").checked, Some(false));
        assert_eq!(entry(&m, "autostart").checked, Some(true));
        assert_eq!(entry(&m, "open-decor").checked, None);
        assert_eq!(entry(&m, "quit").checked, None);
    }

    #[test]
    fn menu_checks_follow_the_state() {
        let m = menu_model(true, false);
        assert_eq!(entry(&m, "pause").checked, Some(true));
        assert_eq!(entry(&m, "autostart").checked, Some(false));
    }

    #[test]
    fn menu_texts_are_the_agreed_korean() {
        let m = menu_model(false, false);
        let texts: Vec<_> = m.iter().map(|e| e.text).collect();
        assert_eq!(texts, ["꾸미기 열기", "잠시 멈추기", "로그인할 때 시작", "종료"]);
    }
}
