//! What each OS may run. Windows 10 (builds below 22000) gets no reactive background, widgets or
//! character: the desktop-layer method differs between 10 and 11 and is not checked on 10.

use crate::diag;
use std::sync::OnceLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Os {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    MacOs,
    #[cfg_attr(not(windows), allow(dead_code))]
    Windows { build: u32 },
    #[cfg_attr(any(target_os = "macos", windows), allow(dead_code))]
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Caps { pub reactive_background: bool, pub widgets: bool, pub character: bool }

pub(crate) const ALL: Caps = Caps { reactive_background: true, widgets: true, character: true };
const NONE: Caps = Caps { reactive_background: false, widgets: false, character: false };

/// First Windows 11 build.
const WINDOWS_11_BUILD: u32 = 22000;

pub fn caps_for(os: Os) -> Caps {
    match os {
        Os::Windows { build } if build < WINDOWS_11_BUILD => NONE,
        _ => ALL,
    }
}

/// The OS this process runs on. macOS needs no OS call.
fn current_os() -> Os {
    #[cfg(target_os = "macos")]
    { Os::MacOs }
    #[cfg(windows)]
    {
        // An unreadable version counts as Windows 10: what is not checked there stays off.
        let build = windows_build();
        if build.is_none() { diag::log("caps: Windows build number unknown; treating it as Windows 10"); }
        Os::Windows { build: build.unwrap_or(0) }
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    { Os::Other }
}

/// The Windows build number (third part of the version `RtlGetVersion` reports).
#[cfg(windows)]
fn windows_build() -> Option<u32> {
    match os_info::get().version() {
        os_info::Version::Semantic(_, _, build) => u32::try_from(*build).ok(),
        _ => None,
    }
}

/// What this machine may run; the OS is asked once.
pub fn current() -> &'static Caps {
    static CAPS: OnceLock<Caps> = OnceLock::new();
    CAPS.get_or_init(|| {
        let os = current_os();
        let caps = caps_for(os);
        diag::log(format!("caps: {os:?} -> {caps:?}"));
        caps
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test] fn windows_11_gets_everything() { assert_eq!(caps_for(Os::Windows { build: 22631 }), ALL); }
    #[test] fn windows_11_starts_at_build_22000() {
        assert_eq!(caps_for(Os::Windows { build: 22000 }), ALL);
        assert_eq!(caps_for(Os::Windows { build: 21999 }), NONE);
    }
    #[test] fn macos_and_other_get_everything() {
        assert_eq!(caps_for(Os::MacOs), ALL);
        assert_eq!(caps_for(Os::Other), ALL);
    }
}
