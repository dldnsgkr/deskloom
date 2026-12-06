//! Power source: whether the computer runs on its battery.

#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

/// True while the computer runs on its battery. A failed read, a computer without a battery and an
/// unknown state all count as plugged in.
pub fn on_battery() -> bool {
    #[cfg(target_os = "macos")]
    { macos::on_battery() }
    #[cfg(windows)]
    { self::windows::on_battery() }
    #[cfg(not(any(target_os = "macos", windows)))]
    { false }
}
