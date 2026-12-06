mod caps;
mod clickthrough;
mod desktop_tree;
mod geometry;
mod diag;
mod input;
mod lab;
mod layers;
mod main_thread;
mod screens;
mod stage;
mod store;
mod watch;

use stage::Mode;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    let mode = stage::mode_from_args(&args);
    diag::log(format!("mode: {mode:?}"));
    let mut preset = if mode == Mode::Lab { lab::parse_lab_args(&args) } else { None };
    let lab_window = mode == Mode::Lab && lab::wants_lab_window(&args);
    #[allow(unused_mut)] // only macOS changes the app before it runs
    let mut app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![lab::lab_open, lab::lab_close, lab::lab_open_special, lab::lab_set_hit_rects, diag::diag_report, watch::visibility_state])
        .setup(move |app| {
            match (mode, lab_window) {
                (Mode::Lab, true) => lab::open_lab_window(app.handle())?,
                (Mode::Lab, false) => diag::log("--no-lab: no lab window"),
                (Mode::Stage, _) => {}
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the lab quits the app: the layer windows have no taskbar entry and nothing to close.
            if window.label() == "lab" && matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                diag::log("lab window closed; exiting");
                window.app_handle().exit(0);
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    // Stage mode has no Dock icon. Set before the loop starts, so the icon never shows.
    #[cfg(target_os = "macos")]
    if mode == Mode::Stage { app.set_activation_policy(tauri::ActivationPolicy::Accessory); }
    app.run(move |app, event| match event {
        // The screen list can be empty during setup on macOS, so layers open once the loop is ready.
        tauri::RunEvent::Ready => match mode {
            Mode::Stage => { tauri::async_runtime::spawn(stage::start(app.clone())); }
            Mode::Lab => if let Some(preset) = preset.take() {
                tauri::async_runtime::spawn(lab::open_preset(app.clone(), preset));
            },
        },
        // The stage stays when its last window closes (code None). An exit the app asks for itself
        // (`AppHandle::exit`, code Some) goes through.
        tauri::RunEvent::ExitRequested { code: None, api, .. } if mode == Mode::Stage => {
            diag::log("last window closed; staying");
            api.prevent_exit();
        }
        _ => {}
    });
}
