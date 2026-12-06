//! Settings and stage state as two small JSON files in the app data folder.
//! Loading is tolerant: a missing, broken or newer file never stops startup.

use crate::diag;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};

pub const SETTINGS_FILE: &str = "settings.json";
pub const STATE_FILE: &str = "state.json";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub version: u32,
    pub autostart: bool,
    pub character: bool,
}

impl Default for Settings {
    fn default() -> Self { Settings { version: CURRENT_VERSION, autostart: true, character: true } }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Background {
    Reactive { id: String },
    Still { id: String },
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StageState {
    pub version: u32,
    pub background: Background,
    pub widgets_on: bool,
}

impl Default for StageState {
    fn default() -> Self {
        StageState { version: CURRENT_VERSION, background: Background::Reactive { id: "rain".into() }, widgets_on: true }
    }
}

/// Version this build writes and fully understands.
pub const CURRENT_VERSION: u32 = 1;

/// Reads `<dir>/<name>`; any problem yields the defaults.
/// A file that is not valid JSON, or does not fit the shape of this version, is moved to
/// `<name>.bad`. A file written by a newer build (greater `version`) is left untouched even
/// when this build cannot read it.
pub fn load<T: DeserializeOwned + Default>(dir: &Path, name: &str) -> T {
    let path = dir.join(name);
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == ErrorKind::NotFound => return T::default(),
        Err(e) => {
            diag::log(format!("store: cannot read {}: {e}", path.display()));
            return T::default();
        }
    };
    let err = match serde_json::from_slice::<T>(&bytes) {
        Ok(v) => return v,
        Err(e) => e,
    };
    let newer = serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|v| v.get("version").and_then(|n| n.as_u64()))
        .is_some_and(|n| n > u64::from(CURRENT_VERSION));
    if newer {
        diag::log(format!("store: {} comes from a newer version and cannot be read ({err}); left as is", path.display()));
        return T::default();
    }
    let bad = dir.join(format!("{name}.bad"));
    match fs::rename(&path, &bad) {
        Ok(()) => diag::log(format!("store: {} is broken ({err}); moved to {}", path.display(), bad.display())),
        Err(re) => diag::log(format!("store: {} is broken ({err}); could not move it aside: {re}", path.display())),
    }
    T::default()
}

/// What `<dir>/<name>` is, for a caller that is about to write it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileStatus {
    /// No file: a first run.
    Missing,
    /// A file this build wrote or can replace (also an unreadable or broken one, which `load` moves aside).
    Ours,
    /// A file with a greater `version`: `save` must not replace it.
    Newer,
}

/// Looks at `<dir>/<name>` without changing it. An unreadable path counts as `Ours`, like `load` treats it.
pub fn status(dir: &Path, name: &str) -> FileStatus {
    let bytes = match fs::read(dir.join(name)) {
        Ok(b) => b,
        Err(e) if e.kind() == ErrorKind::NotFound => return FileStatus::Missing,
        Err(_) => return FileStatus::Ours,
    };
    let newer = serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|v| v.get("version").and_then(|n| n.as_u64()))
        .is_some_and(|n| n > u64::from(CURRENT_VERSION));
    if newer { FileStatus::Newer } else { FileStatus::Ours }
}

/// Writes `<dir>/<name>` through a temp file and a rename, creating the folder if needed.
pub fn save<T: Serialize>(dir: &Path, name: &str, value: &T) -> Result<(), String> {
    static COUNTER: AtomicU32 = AtomicU32::new(0);
    let json = serde_json::to_string_pretty(value).map_err(|e| format!("serialize {name}: {e}"))?;
    fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let tmp = dir.join(format!("{name}.{}.{}.tmp", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed)));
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

    #[test]
    fn a_newer_file_with_a_changed_shape_is_left_alone() {
        let t = TempDir::new();
        let text = "{\"version\":2,\"background\":{\"kind\":\"video\",\"id\":\"x\"}}";
        fs::write(t.0.join("state.json"), text).unwrap();
        assert_eq!(load::<StageState>(&t.0, "state.json"), StageState::default());
        assert_eq!(fs::read_to_string(t.0.join("state.json")).unwrap(), text);
        assert!(!t.0.join("state.json.bad").exists());
    }

    #[test]
    fn a_current_file_with_an_unknown_background_kind_is_broken() {
        let t = TempDir::new();
        fs::write(t.0.join("state.json"), "{\"version\":1,\"background\":{\"kind\":\"video\",\"id\":\"x\"}}").unwrap();
        assert_eq!(load::<StageState>(&t.0, "state.json"), StageState::default());
        assert!(t.0.join("state.json.bad").exists());
        assert!(!t.0.join("state.json").exists());
    }

    #[test]
    fn a_file_cut_inside_a_multibyte_character_is_broken() {
        let t = TempDir::new();
        let full = "{\"version\":1,\"background\":{\"kind\":\"still\",\"id\":\"\u{c0c9}\u{c0c1}\"}}".as_bytes().to_vec();
        let cut = full.iter().position(|&b| b == 0xec).unwrap() + 1;
        fs::write(t.0.join("state.json"), &full[..cut]).unwrap();
        assert_eq!(load::<StageState>(&t.0, "state.json"), StageState::default());
        assert!(t.0.join("state.json.bad").exists());
    }

    #[test]
    fn an_empty_file_is_broken() {
        let t = TempDir::new();
        fs::write(t.0.join("settings.json"), "").unwrap();
        assert_eq!(load::<Settings>(&t.0, "settings.json"), Settings::default());
        assert!(t.0.join("settings.json.bad").exists());
    }

    #[test]
    fn a_wrong_value_type_at_version_one_is_broken() {
        let t = TempDir::new();
        fs::write(t.0.join("settings.json"), "{\"version\":1,\"autostart\":3}").unwrap();
        assert_eq!(load::<Settings>(&t.0, "settings.json"), Settings::default());
        assert!(t.0.join("settings.json.bad").exists());
    }

    #[test]
    fn an_older_bad_file_is_overwritten() {
        let t = TempDir::new();
        fs::write(t.0.join("settings.json.bad"), "old").unwrap();
        fs::write(t.0.join("settings.json"), "{broken").unwrap();
        let _ = load::<Settings>(&t.0, "settings.json");
        assert_eq!(fs::read_to_string(t.0.join("settings.json.bad")).unwrap(), "{broken");
    }

    #[test]
    fn camel_case_keys_are_read_from_raw_json() {
        let t = TempDir::new();
        fs::write(t.0.join("state.json"), "{\"version\":1,\"widgetsOn\":false}").unwrap();
        assert!(!load::<StageState>(&t.0, "state.json").widgets_on);
    }

    #[test]
    fn status_tells_missing_ours_and_newer_apart() {
        let t = TempDir::new();
        assert_eq!(status(&t.0, "settings.json"), FileStatus::Missing);
        save(&t.0, "settings.json", &Settings::default()).unwrap();
        assert_eq!(status(&t.0, "settings.json"), FileStatus::Ours);
        fs::write(t.0.join("settings.json"), "{broken").unwrap();
        assert_eq!(status(&t.0, "settings.json"), FileStatus::Ours);
        fs::write(t.0.join("settings.json"), "{\"version\":99,\"x\":[1]}").unwrap();
        assert_eq!(status(&t.0, "settings.json"), FileStatus::Newer);
        assert!(fs::read_to_string(t.0.join("settings.json")).unwrap().contains("99"));
    }
}
