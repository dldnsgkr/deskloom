//! macOS: IOKit's power source report. A desktop Mac reports "AC Power".

use objc2_core_foundation::{CFRetained, CFString, CFType};
use std::ptr::NonNull;

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    /// Copy rule: the caller releases the snapshot. NULL when it cannot be read.
    fn IOPSCopyPowerSourcesInfo() -> *const CFType;
    /// Get rule: the string belongs to the snapshot. "AC Power", "Battery Power" or "UPS Power".
    fn IOPSGetProvidingPowerSourceType(snapshot: *const CFType) -> *const CFString;
}

pub fn on_battery() -> bool {
    // SAFETY: the snapshot is a +1 reference we own, so `CFRetained` releases it on drop. The type
    // string is borrowed from the snapshot and is copied into a `String` before the snapshot drops.
    unsafe {
        let Some(info) = NonNull::new(IOPSCopyPowerSourcesInfo() as *mut CFType) else { return false };
        let info = CFRetained::from_raw(info);
        let Some(kind) = IOPSGetProvidingPowerSourceType(&*info as *const CFType).as_ref() else { return false };
        is_battery(&kind.to_string())
    }
}

fn is_battery(kind: &str) -> bool { kind == "Battery Power" }

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn only_battery_power_counts() {
        assert!(is_battery("Battery Power"));
        assert!(!is_battery("AC Power"));
        assert!(!is_battery("UPS Power"));
    }
    #[test] fn reads_without_crashing() { let _ = on_battery(); }
}
