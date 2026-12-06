//! Windows: `GetSystemPowerStatus`.

use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};

pub fn on_battery() -> bool {
    let mut status = SYSTEM_POWER_STATUS::default();
    // SAFETY: `status` is a valid out pointer for the call.
    if unsafe { GetSystemPowerStatus(&mut status) }.is_err() { return false; }
    is_battery(status.ACLineStatus)
}

/// 0: offline (battery), 1: online, 255: unknown.
fn is_battery(ac_line_status: u8) -> bool { ac_line_status == 0 }

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn only_offline_counts() {
        assert!(is_battery(0));
        assert!(!is_battery(1));
        assert!(!is_battery(255), "unknown counts as plugged in");
    }
}
