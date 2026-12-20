#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod auth;
mod catalog;
mod engine;
mod ps;
mod reg;
mod state;
mod system;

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
    catalog: catalog::UiCatalog,
}

#[tauri::command]
fn boot(app: tauri::State<AppState>) -> Boot {
    Boot { admin: system::is_admin(), version: env!("CARGO_PKG_VERSION"), catalog: app.catalog.to_ui() }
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
    st.history.iter().rev().take(200).cloned().collect()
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

    tauri::Builder::default()
        .manage(AppState { catalog, store: Mutex::new(state::Store::load()) })
        .invoke_handler(tauri::generate_handler![
            boot,
            get_status,
            apply_tweak,
            revert_tweak,
            applied_by_app,
            history,
            clear_history,
            system_info,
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
            drivers_info
        ])
        .run(tauri::generate_context!())
        .expect("error while running Lagless");
}
