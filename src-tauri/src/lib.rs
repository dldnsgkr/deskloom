mod caps;
mod clickthrough;
mod desktop_tree;
mod geometry;
mod diag;
mod input;
mod lab;
mod layers;
mod main_thread;
mod power;
mod runstate;
mod screens;
mod stage;
mod store;
mod tray;
mod watch;

use stage::Mode;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    let mode = stage::mode_from_args(&args);
    diag::log(format!("mode: {mode:?}"));
    let mut preset = if mode == Mode::Lab { lab::parse_lab_args(&args) } else { None };
    // The start cap: `--fps=` in either mode; a lab preset without a valid one measures at 60.
    runstate::init(stage::stage_args(&args).forced_fps.or(preset.as_ref().map(|p| p.fps)));
    let lab_window = mode == Mode::Lab && lab::wants_lab_window(&args);
    let mut builder = tauri::Builder::default();
    // Stage mode only, so the lab and its measuring presets can start beside a running stage. A
    // stage-mode measuring run (`--one-bg`, `--fps=`) is stage mode as well: beside a running stage,
    // from any path, it hands over to it and exits at once, so the running app must be quit first.
    // The single-instance plugin goes first: a second launch must end before anything else starts.
    if mode == Mode::Stage {
        builder = builder
            .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
                diag::log("second launch; syncing the stage once");
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = stage::sync(&app).await { diag::log(format!("stage: {e}")); }
                });
            }))
            .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None));
    }
    #[allow(unused_mut)] // only macOS changes the app before it runs
    let mut app = builder
        .invoke_handler(tauri::generate_handler![lab::lab_open, lab::lab_close, lab::lab_open_special, lab::lab_set_hit_rects, diag::diag_report, watch::visibility_state, runstate::fps_cap_state, runstate::lab_force_fps])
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
        tauri::RunEvent::Ready => { runstate::start(app.clone()); match mode {
            // The tray is the stage's only way to quit (no Dock icon, no window), so without it the
            // app exits instead of running with no way to stop it.
            Mode::Stage => match tray::create(app) {
                Ok(()) => { tauri::async_runtime::spawn(stage::start(app.clone())); }
                Err(e) => {
                    diag::log(format!("tray: create failed: {e}; exiting, since nothing would be left to quit the app with"));
                    app.exit(1);
                }
            },
            Mode::Lab => if let Some(preset) = preset.take() {
                tauri::async_runtime::spawn(lab::open_preset(app.clone(), preset));
            },
        } }
        // The stage stays when its last window closes (code None). An exit the app asks for itself
        // (`AppHandle::exit`, code Some) goes through.
        tauri::RunEvent::ExitRequested { code: None, api, .. } if mode == Mode::Stage => {
            diag::log("last window closed; staying");
            api.prevent_exit();
        }
        _ => {}
    });
}
