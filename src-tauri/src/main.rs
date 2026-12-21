#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod apps;
mod auth;
mod catalog;
mod engine;
mod games;
mod profile;
mod ps;
mod reg;
mod state;
mod system;
mod update;

use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

pub struct AppState {
    pub catalog: catalog::Catalog,
    pub store: Mutex<state::Store>,
}

/// Runs blocking work (registry, PowerShell) off the UI thread.
async fn blocking<T: Send + 'static>(
    app: AppHandle,
    f: impl FnOnce(&AppState) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || f(&app.state::<AppState>()))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
struct Boot {
    admin: bool,
    version: &'static str,
    /// This run's session id, the `s` on history entries it logs.
    session: u64,
    catalog: catalog::UiCatalog,
}

#[tauri::command]
fn boot(app: tauri::State<AppState>) -> Boot {
    Boot { admin: system::is_admin(), version: env!("CARGO_PKG_VERSION"), session: state::session(), catalog: app.catalog.to_ui() }
}

#[tauri::command]
async fn get_status(app: AppHandle, scripts: bool, ids: Option<Vec<String>>) -> Result<HashMap<String, engine::Status>, String> {
    blocking(app, move |s| Ok(engine::statuses(s, ids.as_deref(), scripts))).await
}

fn require_unlock() -> Result<(), String> {
    if auth::unlocked() { Ok(()) } else { Err("Sign in with GitHub and star the repo to unlock Lagless".into()) }
}

#[tauri::command]
async fn apply_tweak(app: AppHandle, id: String) -> Result<engine::OpResult, String> {
    require_unlock()?;
    blocking(app, move |s| engine::apply(s, &id)).await
}

#[tauri::command]
async fn revert_tweak(app: AppHandle, id: String) -> Result<engine::OpResult, String> {
    require_unlock()?;
    blocking(app, move |s| engine::revert(s, &id)).await
}

#[tauri::command]
async fn auth_status(app: AppHandle) -> Result<serde_json::Value, String> {
    blocking(app, |_| Ok(auth::status())).await
}

#[tauri::command]
async fn auth_start(app: AppHandle) -> Result<serde_json::Value, String> {
    blocking(app, |_| auth::start()).await
}

#[tauri::command]
async fn auth_poll(app: AppHandle) -> Result<serde_json::Value, String> {
    blocking(app, |_| auth::poll()).await
}

#[tauri::command]
async fn drivers_info(app: AppHandle) -> Result<serde_json::Value, String> {
    blocking(app, |_| system::drivers_info()).await
}

/// Lag Doctor: read-only scan for setup problems (refresh rate, XMP, power plan, drivers...).
#[tauri::command]
async fn doctor_scan(app: AppHandle) -> Result<serde_json::Value, String> {
    blocking(app, |_| system::doctor_scan()).await
}

#[tauri::command]
fn auth_sign_out() {
    auth::sign_out();
}

#[tauri::command]
fn applied_by_app(app: tauri::State<AppState>) -> Vec<String> {
    app.store.lock().unwrap().applied.iter().cloned().collect()
}

#[tauri::command]
fn history(app: tauri::State<AppState>) -> Vec<state::HistoryEntry> {
    let st = app.store.lock().unwrap();
    st.history.iter().rev().cloned().collect()
}

/// For the drift banner: whether Windows was updated since the last launch, and which drifted
/// tweaks the user already dismissed.
#[tauri::command]
fn drift_state(app: tauri::State<AppState>) -> serde_json::Value {
    let st = app.store.lock().unwrap();
    serde_json::json!({ "build": st.build, "buildChanged": st.build_changed, "dismissed": st.drift_dismissed })
}

#[tauri::command]
fn dismiss_drift(app: tauri::State<AppState>, ids: Vec<String>) {
    let mut st = app.store.lock().unwrap();
    st.drift_dismissed = ids.into_iter().collect();
    st.save();
}

#[tauri::command]
fn clear_history(app: tauri::State<AppState>) {
    let mut st = app.store.lock().unwrap();
    st.history.clear();
    st.save();
}

#[tauri::command]
async fn system_info(app: AppHandle) -> Result<serde_json::Value, String> {
    blocking(app, |_| system::system_info()).await
}

/// Which hardware this PC has, for tweak `needs` (detected once at launch, then cached).
#[tauri::command]
async fn pc_traits(app: AppHandle) -> Result<serde_json::Value, String> {
    blocking(app, |_| Ok(system::pc_traits())).await
}

#[tauri::command]
async fn bios_info(app: AppHandle) -> Result<serde_json::Value, String> {
    blocking(app, |_| system::bios_info()).await
}

#[tauri::command]
async fn restore_point(app: AppHandle) -> Result<String, String> {
    blocking(app, |s| {
        let r = system::create_restore_point();
        let mut st = s.store.lock().unwrap();
        st.log("restore_point", "System restore point", "run", r.is_ok(), r.as_ref().map_or_else(|e| e.as_str(), |m| m.as_str()));
        st.save();
        r
    })
    .await
}

#[tauri::command]
async fn relaunch_admin(app: AppHandle) -> Result<(), String> {
    let handle = app.clone();
    blocking(app, |_| system::relaunch_as_admin()).await?;
    handle.exit(0);
    Ok(())
}

#[tauri::command]
async fn reboot(app: AppHandle, firmware: bool) -> Result<(), String> {
    blocking(app, move |_| system::reboot(firmware)).await
}

#[tauri::command]
async fn open_target(app: AppHandle, target: String) -> Result<(), String> {
    blocking(app, move |_| system::open_target(&target)).await
}

#[tauri::command]
async fn startup_list(app: AppHandle) -> Result<serde_json::Value, String> {
    blocking(app, |_| system::startup_list()).await
}

#[tauri::command]
async fn startup_set(app: AppHandle, source: String, name: String, enabled: bool) -> Result<(), String> {
    require_unlock()?;
    blocking(app, move |s| {
        let r = system::startup_set(&source, &name, enabled);
        let mut st = s.store.lock().unwrap();
        let msg = match &r { Ok(_) => String::new(), Err(e) => e.clone() };
        st.log(if enabled { "startup_on" } else { "startup_off" }, &format!("Startup: {name}"), if enabled { "apply" } else { "revert" }, r.is_ok(), &msg);
        st.save();
        r
    })
    .await
}

/// Saves the tweaks Lagless has applied (plus startup choices and theme) to
/// Documents\Lagless\<name>.lagless and shows it in Explorer. Returns the file's path.
#[tauri::command]
async fn export_profile(app: AppHandle, name: String, theme: String) -> Result<String, String> {
    blocking(app, move |s| {
        let applied = s.store.lock().unwrap().applied.clone();
        profile::export(&s.catalog, &applied, &name, &theme)
    })
    .await
}

/// Lets the user pick a .lagless file, then reads and checks it. Applies nothing: the UI shows a
/// preview and applies through the normal path. None = the user cancelled the picker.
#[tauri::command]
async fn import_profile(app: AppHandle) -> Result<Option<serde_json::Value>, String> {
    let owner = app.get_webview_window("main").and_then(|w| w.hwnd().ok()).map(|h| h.0 as isize).unwrap_or(0);
    blocking(app, move |s| match profile::pick_file(owner) {
        Some(path) => profile::load(&s.catalog, &path).map(Some),
        None => Ok(None),
    })
    .await
}

fn owner_hwnd(app: &AppHandle) -> isize {
    app.get_webview_window("main").and_then(|w| w.hwnd().ok()).map(|h| h.0 as isize).unwrap_or(0)
}

/// Installed Steam and Epic games plus ones the user added, each with its switches' live state.
#[tauri::command]
async fn games_list(app: AppHandle) -> Result<Vec<serde_json::Value>, String> {
    blocking(app, |s| Ok(games::list(&s.store))).await
}

/// Turns one per-game switch ("cpu", "gpu" or "fso") on or off. Returns the exe's new state.
#[tauri::command]
async fn game_set(app: AppHandle, exe: String, name: String, switch: String, on: bool) -> Result<serde_json::Value, String> {
    require_unlock()?;
    blocking(app, move |s| games::set(s, &exe, &name, &switch, on)).await
}

/// Picks any .exe and adds it as a game. None = the user cancelled.
#[tauri::command]
async fn game_add(app: AppHandle) -> Result<Option<serde_json::Value>, String> {
    require_unlock()?;
    let owner = owner_hwnd(&app);
    blocking(app, move |s| games::add(s, owner)).await
}

#[tauri::command]
async fn game_remove(app: AppHandle, id: String) -> Result<(), String> {
    require_unlock()?;
    blocking(app, move |s| games::remove(s, &id)).await
}

/// Lets the user pick the exe Lagless should use for a game. None = cancelled.
#[tauri::command]
async fn game_pick_exe(app: AppHandle, id: String) -> Result<Option<serde_json::Value>, String> {
    require_unlock()?;
    let owner = owner_hwnd(&app);
    blocking(app, move |s| games::pick_exe(s, owner, &id)).await
}

#[tauri::command]
async fn game_reset_exe(app: AppHandle, id: String) -> Result<serde_json::Value, String> {
    require_unlock()?;
    blocking(app, move |s| games::reset_exe(s, &id)).await
}

/// Software & Apps page: installed state of every entry (read-only, cached; `refresh` reads again).
#[tauri::command]
async fn apps_status(app: AppHandle, refresh: bool) -> Result<serde_json::Value, String> {
    blocking(app, move |s| Ok(apps::status(s, refresh))).await
}

/// Uninstalls entries by id. Names are looked up in the embedded list, never taken from the UI.
#[tauri::command]
async fn apps_uninstall(app: AppHandle, ids: Vec<String>) -> Result<Vec<apps::ItemResult>, String> {
    require_unlock()?;
    blocking(app, move |s| apps::uninstall(s, &ids)).await
}

/// Installs entries by id (Store apps through winget, extras and features through DISM).
#[tauri::command]
async fn apps_install(app: AppHandle, ids: Vec<String>) -> Result<Vec<apps::ItemResult>, String> {
    require_unlock()?;
    blocking(app, move |s| apps::install(s, &ids)).await
}

/// "Keep them": stop warning that Windows put these apps back.
#[tauri::command]
fn apps_forget(app: tauri::State<AppState>, ids: Vec<String>) {
    apps::forget(&app.store, &ids);
}

/// Asks GitHub for the latest release. Err = couldn't tell (the UI stays quiet).
#[tauri::command]
async fn check_update(app: AppHandle) -> Result<serde_json::Value, String> {
    blocking(app, |_| update::check()).await
}

/// Starts the official installer in its own window, then closes Lagless so it can be replaced.
#[tauri::command]
async fn run_update(app: AppHandle) -> Result<(), String> {
    let handle = app.clone();
    blocking(app, |_| update::start_installer()).await?;
    handle.exit(0);
    Ok(())
}

fn main() {
    let catalog = match catalog::Catalog::load() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Catalog error: {e}");
            std::process::exit(1);
        }
    };

    // `lagless.exe --dump-catalog <file>` writes the UI catalog as JSON (used for UI previews).
    let args: Vec<String> = std::env::args().collect();
    if args.len() == 3 && args[1] == "--dump-catalog" {
        let json = serde_json::to_string_pretty(&catalog.to_ui()).unwrap();
        std::fs::write(&args[2], json).expect("write catalog");
        return;
    }
    // `lagless.exe --status-report <file>` writes every tweak's live status (read-only).
    if args.len() == 3 && args[1] == "--status-report" {
        let app = AppState { catalog, store: Mutex::new(state::Store::load()) };
        let t = std::time::Instant::now();
        let fast = engine::statuses(&app, None, false);
        let fast_ms = t.elapsed().as_millis();
        let full = engine::statuses(&app, None, true);
        let report = serde_json::json!({
            "admin": system::is_admin(),
            "fast_ms": fast_ms,
            "full_ms": t.elapsed().as_millis(),
            "fast": fast,
            "full": full,
        });
        std::fs::write(&args[2], serde_json::to_string_pretty(&report).unwrap()).expect("write report");
        return;
    }
    // `lagless.exe --apps-status <file>` writes the Software & Apps status (read-only).
    if args.len() == 3 && args[1] == "--apps-status" {
        let app = AppState { catalog, store: Mutex::new(state::Store::load()) };
        let report = apps::status(&app, true);
        std::fs::write(&args[2], serde_json::to_string_pretty(&report).unwrap()).expect("write report");
        return;
    }

    state::session(); // start the session clock at launch
    let mut store = state::Store::load();
    store.record_build(state::windows_build());
    store.migrate_dx_backup(&state::state_dir());

    // Detect the hardware traits in the background now, so the UI's first pc_traits call is instant.
    std::thread::spawn(|| {
        system::pc_traits();
    });

    tauri::Builder::default()
        .manage(AppState { catalog, store: Mutex::new(store) })
        .invoke_handler(tauri::generate_handler![
            boot,
            get_status,
            apply_tweak,
            revert_tweak,
            applied_by_app,
            history,
            clear_history,
            drift_state,
            dismiss_drift,
            system_info,
            pc_traits,
            bios_info,
            restore_point,
            relaunch_admin,
            reboot,
            open_target,
            startup_list,
            startup_set,
            auth_status,
            auth_start,
            auth_poll,
            auth_sign_out,
            drivers_info,
            doctor_scan,
            export_profile,
            import_profile,
            games_list,
            game_set,
            game_add,
            game_remove,
            game_pick_exe,
            game_reset_exe,
            check_update,
            run_update,
            apps_status,
            apps_uninstall,
            apps_install,
            apps_forget
        ])
        .run(tauri::generate_context!())
        .expect("error while running Lagless");
}
