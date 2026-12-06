//! Settings and stage state as two small JSON files in the app data folder.
//! Loading is tolerant: a missing, broken or newer file never stops startup.

use crate::diag;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;

#[allow(dead_code)]
pub const SETTINGS_FILE: &str = "settings.json";
#[allow(dead_code)]
pub const STATE_FILE: &str = "state.json";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
#[allow(dead_code)]
pub struct Settings {
    pub version: u32,
    pub autostart: bool,
    pub character: bool,
}

impl Default for Settings {
    fn default() -> Self { Settings { version: 1, autostart: true, character: true } }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[allow(dead_code)]
pub enum Background {
    Reactive { id: String },
    Still { id: String },
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
#[allow(dead_code)]
pub struct StageState {
    pub version: u32,
    pub background: Background,
    pub widgets_on: bool,
}

impl Default for StageState {
    fn default() -> Self {
        StageState { version: 1, background: Background::Reactive { id: "rain".into() }, widgets_on: true }
    }
}

/// Reads `<dir>/<name>`; any problem yields the defaults.
/// A file that does not parse is moved to `<name>.bad`. A file written by a newer build
/// (greater `version`) that still parses is read as far as possible and left alone.
#[allow(dead_code)] // first caller arrives with the stage startup
pub fn load<T: DeserializeOwned + Default>(dir: &Path, name: &str) -> T {
    let path = dir.join(name);
    let text = match fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == ErrorKind::NotFound => return T::default(),
        Err(e) => {
            diag::log(format!("store: cannot read {}: {e}", path.display()));
            return T::default();
        }
    };
    match serde_json::from_str::<T>(&text) {
        Ok(v) => v,
        Err(e) => {
            let bad = dir.join(format!("{name}.bad"));
            match fs::rename(&path, &bad) {
                Ok(()) => diag::log(format!("store: {} is broken ({e}); moved to {}", path.display(), bad.display())),
                Err(re) => diag::log(format!("store: {} is broken ({e}); could not move it aside: {re}", path.display())),
            }
            T::default()
        }
    }
}

/// Writes `<dir>/<name>` through a temp file and a rename, creating the folder if needed.
#[allow(dead_code)] // first caller arrives with the stage startup
pub fn save<T: Serialize>(dir: &Path, name: &str, value: &T) -> Result<(), String> {
    let json = serde_json::to_string_pretty(value).map_err(|e| format!("serialize {name}: {e}"))?;
    fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let tmp = dir.join(format!("{name}.tmp"));
    let target = dir.join(name);
    let written = (|| {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(json.as_bytes())?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, &target)
    })();
    written.map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("write {}: {e}", target.display())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            static N: AtomicU32 = AtomicU32::new(0);
            let p = std::env::temp_dir().join(format!("store-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
            let _ = fs::remove_dir_all(&p);
            fs::create_dir_all(&p).unwrap();
            TempDir(p)
        }
    }
    impl Drop for TempDir { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }

    fn sample() -> StageState {
        StageState { version: 1, background: Background::Still { id: "dusk".into() }, widgets_on: false }
    }

    #[test]
    fn missing_file_gives_defaults() {
        let t = TempDir::new();
        assert_eq!(load::<Settings>(&t.0, "settings.json"), Settings::default());
    }

    #[test]
    fn round_trip() {
        let t = TempDir::new();
        let s = sample();
        save(&t.0, "state.json", &s).unwrap();
        assert_eq!(load::<StageState>(&t.0, "state.json"), s);
        let text = fs::read_to_string(t.0.join("state.json")).unwrap();
        assert!(text.contains("\"widgetsOn\"") && text.contains("\"kind\""));
    }

    #[test]
    fn broken_json_gives_defaults_and_keeps_the_file() {
        let t = TempDir::new();
        fs::write(t.0.join("settings.json"), "{\"autostart\": tr").unwrap();
        assert_eq!(load::<Settings>(&t.0, "settings.json"), Settings::default());
        assert!(t.0.join("settings.json.bad").exists());
        assert_eq!(fs::read_to_string(t.0.join("settings.json.bad")).unwrap(), "{\"autostart\": tr");
    }

    #[test]
    fn unknown_keys_are_ignored_and_missing_keys_take_defaults() {
        let t = TempDir::new();
        fs::write(t.0.join("settings.json"), "{\"version\":1,\"future\":3}").unwrap();
        let s = load::<Settings>(&t.0, "settings.json");
        assert!(s.autostart && s.character);
        assert!(!t.0.join("settings.json.bad").exists());
    }

    #[test]
    fn save_leaves_no_temp_file_and_replaces_atomically() {
        let t = TempDir::new();
        save(&t.0, "state.json", &StageState::default()).unwrap();
        let s = sample();
        save(&t.0, "state.json", &s).unwrap();
        let names: Vec<_> = fs::read_dir(&t.0).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from("state.json")]);
        assert_eq!(load::<StageState>(&t.0, "state.json"), s);
    }

    #[test]
    fn save_creates_the_folder() {
        let t = TempDir::new();
        let s = sample();
        save(&t.0.join("a/b"), "state.json", &s).unwrap();
        assert_eq!(load::<StageState>(&t.0.join("a/b"), "state.json"), s);
    }

    #[test]
    fn a_newer_version_is_not_overwritten_on_load() {
        let t = TempDir::new();
        fs::write(t.0.join("settings.json"), "{\"version\":99}").unwrap();
        let _ = load::<Settings>(&t.0, "settings.json");
        assert!(fs::read_to_string(t.0.join("settings.json")).unwrap().contains("99"));
        assert!(!t.0.join("settings.json.bad").exists());
    }

    #[test]
    fn an_unreadable_path_gives_defaults_without_renaming() {
        let t = TempDir::new();
        fs::create_dir(t.0.join("settings.json")).unwrap();
        assert_eq!(load::<Settings>(&t.0, "settings.json"), Settings::default());
        assert!(t.0.join("settings.json").is_dir());
        assert!(!t.0.join("settings.json.bad").exists());
    }
}
