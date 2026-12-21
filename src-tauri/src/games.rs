//! Games page: finds installed Steam and Epic games (plus ones the user adds) and gives each one
//! three per-game switches. Every switch reads its live state from the registry, backs up what it
//! replaces in the store, and puts exactly that back when it is turned off.
//!
//! - High CPU priority: IFEO\<exe name>\PerfOptions CpuPriorityClass = 3 (HKLM, needs admin).
//! - High-performance GPU: DirectX UserGpuPreferences, `GpuPreference=2;` in the exe's string.
//! - Fullscreen optimizations off: AppCompatFlags\Layers, `DISABLEDXMAXIMIZEDWINDOWEDMODE` flag.

use crate::state::{AddedGame, GameBackup, Store};
use crate::{reg, AppState};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const IFEO: &str = r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options";
const GPU_PREFS: &str = r"HKCU\Software\Microsoft\DirectX\UserGpuPreferences";
const LAYERS: &str = r"HKCU\Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers";
const FSO_FLAG: &str = "DISABLEDXMAXIMIZEDWINDOWEDMODE";

pub const SWITCHES: [(&str, &str); 3] = [("cpu", "High CPU priority"), ("gpu", "High-performance GPU"), ("fso", "Fullscreen optimizations off")];

// ---------------------------------------------------------------- Steam's VDF / ACF text format

enum Tok {
    Str(String),
    Open,
    Close,
}

fn vdf_tokens(text: &str) -> Vec<Tok> {
    let mut out = vec![];
    let mut it = text.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '{' => out.push(Tok::Open),
            '}' => out.push(Tok::Close),
            '"' => {
                let mut s = String::new();
                while let Some(c) = it.next() {
                    match c {
                        '"' => break,
                        '\\' => match it.next() {
                            Some('n') => s.push('\n'),
                            Some('t') => s.push('\t'),
                            Some(x) => s.push(x),
                            None => {}
                        },
                        _ => s.push(c),
                    }
                }
                out.push(Tok::Str(s));
            }
            '/' if it.peek() == Some(&'/') => {
                for c in it.by_ref() {
                    if c == '\n' {
                        break;
                    }
                }
            }
            c if c.is_whitespace() => {}
            c => {
                let mut s = String::from(c);
                while let Some(&n) = it.peek() {
                    if n.is_whitespace() || n == '{' || n == '}' || n == '"' {
                        break;
                    }
                    s.push(n);
                    it.next();
                }
                out.push(Tok::Str(s));
            }
        }
    }
    out
}

/// Every `"key" "value"` pair with the depth it sits at (1 = inside the outer block).
fn vdf_pairs(text: &str) -> Vec<(usize, String, String)> {
    let toks = vdf_tokens(text);
    let mut out = vec![];
    let mut depth = 0usize;
    let mut i = 0;
    while i < toks.len() {
        match &toks[i] {
            Tok::Open => depth += 1,
            Tok::Close => depth = depth.saturating_sub(1),
            Tok::Str(k) => {
                if let Some(Tok::Str(v)) = toks.get(i + 1) {
                    out.push((depth, k.clone(), v.clone()));
                    i += 1;
                }
            }
        }
        i += 1;
    }
    out
}

fn steam_root() -> Option<PathBuf> {
    let p = reg::read_sz(r"HKCU\Software\Valve\Steam", "SteamPath").or_else(|| reg::read_sz(r"HKLM\SOFTWARE\WOW6432Node\Valve\Steam", "InstallPath"))?;
    let p = PathBuf::from(p.replace('/', "\\"));
    p.is_dir().then_some(p)
}

/// Library folders listed in libraryfolders.vdf (new and old layout), plus the Steam folder.
/// The file's own paths come first: SteamPath in the registry is often all lowercase.
fn steam_libraries(root: &Path) -> Vec<PathBuf> {
    let mut libs = vec![];
    for f in [root.join(r"steamapps\libraryfolders.vdf"), root.join(r"config\libraryfolders.vdf")] {
        let Ok(text) = std::fs::read_to_string(&f) else { continue };
        for (depth, k, v) in vdf_pairs(&text) {
            let is_path = k.eq_ignore_ascii_case("path") || (depth == 1 && k.chars().all(|c| c.is_ascii_digit()) && v.contains(":\\"));
            if is_path {
                libs.push(PathBuf::from(v));
            }
        }
    }
    libs.push(root.to_path_buf());
    let mut seen = HashSet::new();
    libs.retain(|p| p.is_dir() && seen.insert(p.to_string_lossy().to_lowercase().trim_end_matches('\\').to_string()));
    libs
}

struct Found {
    id: String,
    name: String,
    source: &'static str,
    dir: PathBuf,
    /// The launcher's own exe hint (Epic LaunchExecutable).
    hint: Option<PathBuf>,
}

/// Steam tools that are not games.
fn steam_skip(appid: &str, name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    appid == "228980" || n.starts_with("steamworks") || n.starts_with("proton") || n.starts_with("steam linux runtime")
}

fn steam_games() -> Vec<Found> {
    let Some(root) = steam_root() else { return vec![] };
    let mut out = vec![];
    for lib in steam_libraries(&root) {
        let apps = lib.join("steamapps");
        let Ok(rd) = std::fs::read_dir(&apps) else { continue };
        for e in rd.flatten() {
            let fname = e.file_name().to_string_lossy().to_lowercase();
            if !(fname.starts_with("appmanifest_") && fname.ends_with(".acf")) {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(e.path()) else { continue };
            let mut appid = String::new();
            let mut name = String::new();
            let mut installdir = String::new();
            for (depth, k, v) in vdf_pairs(&text) {
                if depth != 1 {
                    continue;
                }
                match k.to_ascii_lowercase().as_str() {
                    "appid" => appid = v,
                    "name" => name = v,
                    "installdir" => installdir = v,
                    _ => {}
                }
            }
            if appid.is_empty() || name.is_empty() || installdir.is_empty() || steam_skip(&appid, &name) {
                continue;
            }
            let dir = apps.join("common").join(&installdir);
            if dir.is_dir() {
                out.push(Found { id: format!("steam:{appid}"), name, source: "steam", dir, hint: None });
            }
        }
    }
    out
}

fn epic_games() -> Vec<Found> {
    let base = std::env::var_os("ProgramData").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
    let Ok(rd) = std::fs::read_dir(base.join(r"Epic\EpicGamesLauncher\Data\Manifests")) else { return vec![] };
    let mut out = vec![];
    for e in rd.flatten() {
        if !e.file_name().to_string_lossy().to_lowercase().ends_with(".item") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(e.path()) else { continue };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(text.trim_start_matches('\u{feff}')) else { continue };
        let name = v["DisplayName"].as_str().unwrap_or("").trim().to_string();
        let loc = v["InstallLocation"].as_str().unwrap_or("");
        let app = v["AppName"].as_str().unwrap_or("");
        if name.is_empty() || loc.is_empty() || app.is_empty() || v["bIsIncompleteInstall"] == true || v["bIsApplication"] == false {
            continue;
        }
        // DLC manifests point at their main game.
        if v["MainGameAppName"].as_str().is_some_and(|m| !m.is_empty() && m != app) {
            continue;
        }
        if let Some(cats) = v["AppCategories"].as_array() {
            if !cats.iter().any(|c| c.as_str() == Some("games")) {
                continue;
            }
        }
        let dir = PathBuf::from(loc);
        if !dir.is_dir() {
            continue;
        }
        let hint = v["LaunchExecutable"].as_str().filter(|s| !s.is_empty()).map(|s| dir.join(s.replace('/', "\\")));
        out.push(Found { id: format!("epic:{app}"), name, source: "epic", dir, hint });
    }
    out
}

// ---------------------------------------------------------------- picking the main exe

/// Installers, crash reporters, launchers and anti-cheat helpers: never the game itself.
/// Crash helpers are matched by their known names, not a bare "crash", so games such as
/// Crashday or Crash Drive 3 still count. The short anti-cheat marks ("be", "eac") only match
/// as whole words (`game_be`, `-shipping_eac_eos`), not inside one (`mygame_beta`).
fn is_helper(stem: &str) -> bool {
    const STARTS: [&str; 19] = [
        "unins", "launcher", "redist", "setup", "vc_redist", "vcredist", "dxsetup", "dotnet", "directx", "ue4prereq", "ueprereq", "install", "easyanticheat", "eac",
        "battleye", "beservice", "be_", "start_protected_game", "cef",
    ];
    const HAS: [&str; 22] = [
        "crashreport", "crashhandler", "crash_handler", "crash_report", "crashpad", "crashsender", "crashupload", "crashdump", "redist", "prereq", "uninst", "updater",
        "bootstrap", "anticheat", "helper", "report", "setup", "launcher", "webview", "subprocess", "installer", "notification",
    ];
    const WORDS: [&str; 2] = ["be", "eac"];
    STARTS.iter().any(|p| stem.starts_with(p))
        || HAS.iter().any(|h| stem.contains(h))
        || stem.split(|c: char| !c.is_ascii_alphanumeric()).skip(1).any(|w| WORDS.contains(&w))
}

fn skip_dir(name: &str) -> bool {
    const SKIP: [&str; 14] = [
        "redist", "redistributables", "redistributable", "directx", "dotnet", "vcredist", "support", "easyanticheat", "battleye", "thirdparty", "prereqs",
        "prerequisites", "installer", "installers",
    ];
    name.starts_with('_') || name.starts_with('.') || name.ends_with("_data") || SKIP.contains(&name)
}

/// The game's main .exe: a Unity exe (next to its `<name>_Data` folder) or an Unreal
/// `-Shipping` exe first, then the launcher's hint, then the biggest exe left. Helpers never count.
pub fn main_exe(dir: &Path, hint: Option<&Path>) -> Option<PathBuf> {
    let hint = hint.map(|h| h.to_string_lossy().to_lowercase());
    let mut best: Option<(u8, u64, PathBuf)> = None;
    let mut queue = vec![(dir.to_path_buf(), 0usize)];
    let mut budget = 6000usize;
    while let Some((d, depth)) = queue.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        let entries: Vec<_> = rd.flatten().take(budget).collect();
        budget = budget.saturating_sub(entries.len());
        let mut dirs = HashSet::new();
        let mut exes = vec![];
        for e in &entries {
            let Ok(ft) = e.file_type() else { continue };
            let name = e.file_name().to_string_lossy().to_lowercase();
            if ft.is_dir() {
                dirs.insert(name.clone());
                if depth < 5 && !skip_dir(&name) {
                    queue.push((e.path(), depth + 1));
                }
            } else if ft.is_file() && name.ends_with(".exe") {
                exes.push(e);
            }
        }
        for e in exes {
            let name = e.file_name().to_string_lossy().to_lowercase();
            let stem = &name[..name.len() - 4];
            // A Unity exe next to its own <name>_Data folder is the game whatever it's called.
            let unity = dirs.contains(&format!("{stem}_data"));
            if !unity && is_helper(stem) {
                continue;
            }
            let path = e.path();
            let tier = if unity || stem.ends_with("-shipping") {
                3
            } else if hint.as_deref() == Some(path.to_string_lossy().to_lowercase().as_str()) {
                2
            } else {
                1
            };
            let size = e.metadata().map(|m| m.len()).unwrap_or(0);
            if best.as_ref().is_none_or(|(t, s, _)| (tier, size) > (*t, *s)) {
                best = Some((tier, size, path));
            }
        }
        if budget == 0 {
            break;
        }
    }
    best.map(|(_, _, p)| p)
}

/// Main exes found this run, per install folder (games don't move while Lagless is open).
fn cached_main_exe(dir: &Path, hint: Option<&Path>) -> Option<PathBuf> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Option<PathBuf>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if let Some(hit) = cache.lock().unwrap().get(dir) {
        return hit.clone();
    }
    let exe = main_exe(dir, hint);
    cache.lock().unwrap().insert(dir.to_path_buf(), exe.clone());
    exe
}

// ---------------------------------------------------------------- exe paths

fn windows_dir() -> String {
    std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into()).to_lowercase()
}

/// A full path to an .exe that isn't part of Windows itself.
pub fn check_exe(exe: &str) -> Result<(), String> {
    let p = Path::new(exe);
    let low = exe.to_lowercase();
    let b = exe.as_bytes();
    let drive = b.len() > 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\';
    if !(drive || exe.starts_with(r"\\")) || !p.is_absolute() || exe.len() > 1000 || exe.chars().any(|c| c.is_control()) || !low.ends_with(".exe") {
        return Err("That isn't a full path to an .exe file.".into());
    }
    if p.file_name().is_none_or(|n| n.len() <= 4) {
        return Err("That isn't a full path to an .exe file.".into());
    }
    if low.starts_with(&format!("{}\\", windows_dir())) {
        return Err("That is part of Windows. Pick a game's .exe instead.".into());
    }
    Ok(())
}

fn exe_name(exe: &str) -> String {
    Path::new(exe).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
}

/// "C:\..\VALORANT-Win64-Shipping.exe" -> "VALORANT".
fn name_from_exe(exe: &str) -> String {
    let stem = Path::new(exe).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let low = stem.to_lowercase();
    let mut cut = stem.len();
    for suf in ["-win64-shipping", "-win32-shipping", "-wingdk-shipping", "-shipping", "_x64", "_x86", "x64"] {
        if low.ends_with(suf) && low.len() > suf.len() {
            cut = stem.len() - suf.len();
            break;
        }
    }
    let s = stem[..cut].replace('_', " ");
    let s = s.trim();
    if s.is_empty() { stem } else { s.to_string() }
}

/// Short stable id for a hand-added game.
fn added_id(exe: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in exe.to_lowercase().bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("added:{h:016x}")
}

// ---------------------------------------------------------------- string helpers

/// Sets (Some) or removes (None) `key=value` inside a `a=1;b=2;` string, keeping everything else as is.
fn set_token(s: &str, key: &str, value: Option<&str>) -> String {
    let mut parts: Vec<String> = s.split(';').map(String::from).collect();
    let trailing = parts.last().is_some_and(|p| p.is_empty());
    if trailing {
        parts.pop();
    }
    let pos = parts.iter().position(|p| p.split('=').next().is_some_and(|k| k.trim().eq_ignore_ascii_case(key)));
    match (pos, value) {
        (Some(i), Some(v)) => parts[i] = format!("{key}={v}"),
        (Some(i), None) => {
            parts.remove(i);
        }
        (None, Some(v)) => parts.push(format!("{key}={v}")),
        (None, None) => {}
    }
    parts.retain(|p| !p.trim().is_empty());
    if parts.is_empty() {
        String::new()
    } else {
        format!("{};", parts.join(";"))
    }
}

fn get_token(s: &str, key: &str) -> Option<String> {
    s.split(';').find_map(|p| {
        let (k, v) = p.split_once('=')?;
        k.trim().eq_ignore_ascii_case(key).then(|| v.trim().to_string())
    })
}

fn has_flag(s: &str) -> bool {
    s.split_whitespace().any(|t| t.eq_ignore_ascii_case(FSO_FLAG))
}

/// Adds the fullscreen-optimizations flag to a Layers string (a new one gets the `~` prefix).
fn add_flag(s: &str) -> String {
    if has_flag(s) {
        return s.to_string();
    }
    let s = s.trim();
    if s.is_empty() { format!("~ {FSO_FLAG}") } else { format!("{s} {FSO_FLAG}") }
}

/// Removes only that flag. Empty (or just `~`) means the value should go.
fn remove_flag(s: &str) -> String {
    let left: Vec<&str> = s.split_whitespace().filter(|t| !t.eq_ignore_ascii_case(FSO_FLAG)).collect();
    if left.iter().all(|t| *t == "~") { String::new() } else { left.join(" ") }
}

// ---------------------------------------------------------------- live state

fn cpu_path(exe: &str) -> String {
    format!(r"{IFEO}\{}\PerfOptions", exe_name(exe))
}

/// Live state of the three switches for one exe.
pub fn switch_state(exe: &str) -> serde_json::Value {
    let gpu = reg::read_sz(GPU_PREFS, exe).and_then(|s| get_token(&s, "GpuPreference"));
    serde_json::json!({
        "cpu": reg::read_dword(&cpu_path(exe), "CpuPriorityClass") == Some(3),
        "gpu": gpu.as_deref() == Some("2"),
        "fso": reg::read_sz(LAYERS, exe).is_some_and(|s| has_flag(&s)),
    })
}

fn backup_key(switch: &str, exe: &str) -> String {
    match switch {
        "cpu" => format!("cpu|{}", exe_name(exe).to_lowercase()),
        _ => format!("{switch}|{}", exe.to_lowercase()),
    }
}

/// Writes a string value, or deletes it (and any key Lagless created for it) when empty.
fn write_or_delete(path: &str, name: &str, value: &str, created_key: Option<&str>) -> Result<(), String> {
    if value.is_empty() {
        reg::delete_value(path, name)?;
        if let Some(k) = created_key {
            reg::prune_empty(path, k);
        }
        Ok(())
    } else {
        reg::write(path, name, &crate::catalog::RegData::Sz(value.to_string()))
    }
}

fn turn_on(store: &Mutex<Store>, switch: &str, exe: &str) -> Result<(), String> {
    let key = backup_key(switch, exe);
    // A backup only still holds while the switch is on. If it reads off, something outside
    // Lagless (e.g. Windows Graphics settings) changed it since, so take a fresh backup.
    let on_now = switch_state(exe)[switch].as_bool().unwrap_or(false);
    let had = on_now && store.lock().unwrap().games.backups.contains_key(&key);
    let r = write_on(store, switch, exe, &key, had);
    if r.is_err() && !had {
        store.lock().unwrap().games.backups.remove(&key); // nothing changed, so nothing to keep
    }
    r
}

fn write_on(store: &Mutex<Store>, switch: &str, exe: &str, key: &str, had: bool) -> Result<(), String> {
    let key = key.to_string();
    match switch {
        "cpu" => {
            if !crate::system::is_admin() {
                return Err("High CPU priority needs administrator rights. Restart Lagless as administrator.".into());
            }
            let path = cpu_path(exe);
            if !had {
                let b = match reg::read_raw(&path, "CpuPriorityClass") {
                    Some((vtype, data)) => GameBackup::Value { existed: true, vtype, data, created_key: None },
                    None => GameBackup::Value { existed: false, vtype: 0, data: vec![], created_key: reg::first_missing_key(&path) },
                };
                store.lock().unwrap().games.backups.insert(key, b);
            }
            reg::write(&path, "CpuPriorityClass", &crate::catalog::RegData::Dword(3))
        }
        "gpu" => {
            let cur = reg::read_sz(GPU_PREFS, exe).unwrap_or_default();
            if !had {
                let b = GameBackup::Token { value: get_token(&cur, "GpuPreference"), created_key: reg::first_missing_key(GPU_PREFS) };
                store.lock().unwrap().games.backups.insert(key, b);
            }
            reg::write(GPU_PREFS, exe, &crate::catalog::RegData::Sz(set_token(&cur, "GpuPreference", Some("2"))))
        }
        "fso" => {
            let cur = reg::read_sz(LAYERS, exe).unwrap_or_default();
            if !had {
                let b = GameBackup::Token { value: None, created_key: reg::first_missing_key(LAYERS) };
                store.lock().unwrap().games.backups.insert(key, b);
            }
            reg::write(LAYERS, exe, &crate::catalog::RegData::Sz(add_flag(&cur)))
        }
        _ => Err("Unknown game switch".into()),
    }
}

/// Puts back what turn_on replaced. Without a backup (switched on outside Lagless) it just removes
/// the setting. The backup is only dropped once the restore worked.
fn turn_off(store: &Mutex<Store>, switch: &str, exe: &str) -> Result<(), String> {
    let key = backup_key(switch, exe);
    let b = store.lock().unwrap().games.backups.get(&key).cloned();
    let r = match switch {
        "cpu" => {
            if !crate::system::is_admin() {
                return Err("High CPU priority needs administrator rights. Restart Lagless as administrator.".into());
            }
            let path = cpu_path(exe);
            match b {
                Some(GameBackup::Value { existed: true, vtype, data, .. }) => reg::write_raw(&path, "CpuPriorityClass", vtype, data),
                Some(GameBackup::Value { created_key, .. }) => reg::delete_value(&path, "CpuPriorityClass").map(|_| {
                    if let Some(k) = created_key {
                        reg::prune_empty(&path, &k);
                    }
                }),
                _ => reg::delete_value(&path, "CpuPriorityClass").map(|_| reg::prune_empty(&path, &path)),
            }
        }
        "gpu" => {
            let cur = reg::read_sz(GPU_PREFS, exe).unwrap_or_default();
            let (before, created) = match &b {
                Some(GameBackup::Token { value, created_key }) => (value.clone(), created_key.clone()),
                _ => (None, None),
            };
            write_or_delete(GPU_PREFS, exe, &set_token(&cur, "GpuPreference", before.as_deref()), created.as_deref())
        }
        "fso" => {
            let cur = reg::read_sz(LAYERS, exe).unwrap_or_default();
            let created = match &b {
                Some(GameBackup::Token { created_key, .. }) => created_key.clone(),
                _ => None,
            };
            write_or_delete(LAYERS, exe, &remove_flag(&cur), created.as_deref())
        }
        _ => Err("Unknown game switch".into()),
    };
    if r.is_ok() {
        store.lock().unwrap().games.backups.remove(&key);
    }
    r
}

/// Turns one switch on or off for `exe`, logs it to Activity and returns the exe's new live state.
pub fn set(app: &AppState, exe: &str, game: &str, switch: &str, on: bool) -> Result<serde_json::Value, String> {
    check_exe(exe)?;
    let label = SWITCHES.iter().find(|(id, _)| *id == switch).map(|(_, l)| *l).ok_or("Unknown game switch")?;
    if on && !Path::new(exe).is_file() {
        return Err(format!("{} isn't there any more. Pick the game's .exe again.", exe_name(exe)));
    }
    let game: String = game.chars().filter(|c| !c.is_control()).take(120).collect();
    let r = if on { turn_on(&app.store, switch, exe) } else { turn_off(&app.store, switch, exe) };
    let mut st = app.store.lock().unwrap();
    let msg = match &r {
        Ok(_) => exe.to_string(),
        Err(e) => e.clone(),
    };
    st.log(&format!("game:{switch}"), &format!("{label}: {game}"), if on { "apply" } else { "revert" }, r.is_ok(), &msg);
    st.save();
    drop(st);
    r.map(|_| switch_state(exe))
}

// ---------------------------------------------------------------- the list

fn game_json(id: &str, name: &str, source: &str, dir: Option<&Path>, exe: Option<String>, custom: bool) -> serde_json::Value {
    let found = exe.as_deref().is_some_and(|e| Path::new(e).is_file());
    serde_json::json!({
        "id": id,
        "name": name,
        "source": source,
        "dir": dir.map(|d| d.to_string_lossy().to_string()),
        "exe": exe,
        "found": found,
        "custom": custom,
        "state": exe.as_deref().map(switch_state).unwrap_or_else(|| serde_json::json!({ "cpu": false, "gpu": false, "fso": false })),
    })
}

/// Every game found or added, sorted by name.
pub fn list(store: &Mutex<Store>) -> Vec<serde_json::Value> {
    let (added, picked) = {
        let st = store.lock().unwrap();
        (st.games.added.clone(), st.games.exe.clone())
    };
    let mut found = steam_games();
    found.extend(epic_games());
    // Looking for each game's exe walks its folder, so a few workers share the list.
    let chunk = found.len().div_ceil(6).max(1);
    let picked = &picked;
    let mut out: Vec<serde_json::Value> = std::thread::scope(|sc| {
        let handles: Vec<_> = found
            .chunks(chunk)
            .map(|part| {
                sc.spawn(move || {
                    part.iter()
                        .map(|f| {
                            let mine = picked.get(&f.id).cloned();
                            let custom = mine.is_some();
                            let exe = mine.or_else(|| cached_main_exe(&f.dir, f.hint.as_deref()).map(|p| p.to_string_lossy().to_string()));
                            game_json(&f.id, &f.name, f.source, Some(&f.dir), exe, custom)
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).flatten().collect()
    });
    for a in &added {
        let dir = Path::new(&a.exe).parent();
        out.push(game_json(&a.id, &a.name, "added", dir, Some(a.exe.clone()), false));
    }
    out.sort_by_key(|g| g["name"].as_str().unwrap_or("").to_lowercase());
    out
}

fn find(store: &Mutex<Store>, id: &str) -> Option<serde_json::Value> {
    list(store).into_iter().find(|g| g["id"] == id)
}

fn owner_dir(dir: Option<&str>) -> PathBuf {
    dir.map(PathBuf::from)
        .filter(|d| d.is_dir())
        .unwrap_or_else(|| std::env::var_os("ProgramFiles").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Program Files")))
}

const EXE_FILTER: &str = "Programs (*.exe)\0*.exe\0\0";

/// Lets the user pick any game .exe and adds it. None = cancelled.
pub fn add(app: &AppState, owner: isize) -> Result<Option<serde_json::Value>, String> {
    let Some(path) = crate::profile::pick_open(owner, EXE_FILTER, "Add a game", owner_dir(None), "exe") else { return Ok(None) };
    let exe = path.to_string_lossy().to_string();
    check_exe(&exe)?;
    if let Some(g) = list(&app.store).into_iter().find(|g| g["exe"].as_str().is_some_and(|e| e.eq_ignore_ascii_case(&exe))) {
        return Err(format!("{} is already in your games.", g["name"].as_str().unwrap_or("This game")));
    }
    let a = AddedGame { id: added_id(&exe), name: name_from_exe(&exe), exe: exe.clone() };
    {
        let mut st = app.store.lock().unwrap();
        st.games.added.push(a.clone());
        st.save();
    }
    Ok(Some(game_json(&a.id, &a.name, "added", path.parent(), Some(exe), false)))
}

/// Forgets a game the user added. Its switches are left as they are (the UI turns them off first).
pub fn remove(app: &AppState, id: &str) -> Result<(), String> {
    let mut st = app.store.lock().unwrap();
    let before = st.games.added.len();
    st.games.added.retain(|a| a.id != id);
    if st.games.added.len() == before {
        return Err("Only games you added can be removed.".into());
    }
    st.save();
    Ok(())
}

/// Lets the user pick a different exe for a game. None = cancelled. Returns the updated game.
pub fn pick_exe(app: &AppState, owner: isize, id: &str) -> Result<Option<serde_json::Value>, String> {
    let g = find(&app.store, id).ok_or("That game isn't installed any more.")?;
    let dir = owner_dir(g["dir"].as_str());
    let Some(path) = crate::profile::pick_open(owner, EXE_FILTER, &format!("Pick the .exe for {}", g["name"].as_str().unwrap_or("this game")), dir, "exe") else {
        return Ok(None);
    };
    let exe = path.to_string_lossy().to_string();
    check_exe(&exe)?;
    {
        let mut st = app.store.lock().unwrap();
        if let Some(a) = st.games.added.iter_mut().find(|a| a.id == id) {
            a.exe = exe;
        } else {
            st.games.exe.insert(id.to_string(), exe);
        }
        st.save();
    }
    Ok(find(&app.store, id))
}

/// Goes back to the exe Lagless found by itself.
pub fn reset_exe(app: &AppState, id: &str) -> Result<serde_json::Value, String> {
    {
        let mut st = app.store.lock().unwrap();
        st.games.exe.remove(id);
        st.save();
    }
    find(&app.store, id).ok_or_else(|| "That game isn't installed any more.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vdf_reads_libraries_and_manifests() {
        let lib = r#""libraryfolders"
{
	"0" { "path" "C:\\Program Files (x86)\\Steam" "apps" { "228980" "1" } }
	"1" { "path"		"D:\\SteamLibrary" }
}"#;
        let paths: Vec<String> = vdf_pairs(lib).into_iter().filter(|(_, k, _)| k == "path").map(|(_, _, v)| v).collect();
        assert_eq!(paths, vec![r"C:\Program Files (x86)\Steam", r"D:\SteamLibrary"]);
        let acf = "\"AppState\"\n{\n\t\"appid\"\t\t\"730\"\n\t\"name\"\t\t\"Counter-Strike 2\"\n\t\"installdir\"\t\t\"Counter-Strike Global Offensive\"\n\t\"UserConfig\"\n\t{\n\t\t\"name\" \"nested\"\n\t}\n}";
        let top: Vec<(String, String)> = vdf_pairs(acf).into_iter().filter(|(d, _, _)| *d == 1).map(|(_, k, v)| (k, v)).collect();
        assert!(top.contains(&("name".into(), "Counter-Strike 2".into())));
        assert!(!top.contains(&("name".into(), "nested".into())));
        assert!(steam_skip("228980", "Steamworks Common Redistributables"));
        assert!(!steam_skip("730", "Counter-Strike 2"));
    }

    #[test]
    fn helpers_are_never_the_game() {
        for s in ["unins000", "unitycrashhandler64", "crashreportclient", "fortnitebootstrapper", "fortniteclient-win64-shipping_eac_eos", "start_protected_game", "vc_redist.x64", "eosbootstrapper", "uninstallhelper-win64-shipping", "epicwebhelper", "dxsetup"] {
            assert!(is_helper(s), "{s} should be a helper");
        }
        for s in ["game_be", "crashpad_handler", "crashsender1403"] {
            assert!(is_helper(s), "{s} should be a helper");
        }
        for s in ["cs2", "fortniteclient-win64-shipping", "fallguys_client_game", "stumble guys", "eldenring", "valorant-win64-shipping", "crashday", "crash drive 3", "mygame_beta", "crashbandicootnsanetrilogy"] {
            assert!(!is_helper(s), "{s} should be a game");
        }
    }

    #[test]
    fn main_exe_prefers_the_real_game() {
        let root = crate::state::state_dir().join("games-test");
        let _ = std::fs::remove_dir_all(&root);
        let mk = |p: &str, size: usize| {
            let f = root.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, vec![0u8; size]).unwrap();
        };
        // Unity: a small exe next to its _Data folder beats a bigger launcher-ish exe.
        mk(r"unity\Game.exe", 10);
        mk(r"unity\Game_Data\x.txt", 1);
        mk(r"unity\RunGame.exe", 500);
        mk(r"unity\UnityCrashHandler64.exe", 900);
        mk(r"unity\Redistributables\VC_redist.x64.exe", 5000);
        assert_eq!(main_exe(&root.join("unity"), None).unwrap().file_name().unwrap(), "Game.exe");
        // Unreal: the -Shipping exe deep inside, not the bootstrapper or the EAC wrapper.
        mk(r"ue\Game\Binaries\Win64\Game-Win64-Shipping.exe", 100);
        mk(r"ue\Game\Binaries\Win64\Game-Win64-Shipping_EAC_EOS.exe", 300);
        mk(r"ue\Game\Binaries\Win64\GameBootstrapper.exe", 400);
        mk(r"ue\Engine\Binaries\Win64\CrashReportClient.exe", 800);
        mk(r"ue\Game.exe", 50);
        assert_eq!(main_exe(&root.join("ue"), None).unwrap().file_name().unwrap(), "Game-Win64-Shipping.exe");
        // Otherwise: the launcher's hint, then the biggest.
        mk(r"plain\a.exe", 10);
        mk(r"plain\b.exe", 20);
        assert_eq!(main_exe(&root.join("plain"), None).unwrap().file_name().unwrap(), "b.exe");
        assert_eq!(main_exe(&root.join("plain"), Some(&root.join(r"plain\a.exe"))).unwrap().file_name().unwrap(), "a.exe");
        // A Unity game whose name looks like a helper still wins next to its _Data folder.
        mk(r"crashy\Crash Drive 3.exe", 10);
        mk(r"crashy\Crash Drive 3_Data\x.txt", 1);
        mk(r"crashy\UnityCrashHandler64.exe", 900);
        assert_eq!(main_exe(&root.join("crashy"), None).unwrap().file_name().unwrap(), "Crash Drive 3.exe");
        mk(r"none\unins000.exe", 10);
        assert!(main_exe(&root.join("none"), None).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn strings_merge_and_unmerge() {
        assert_eq!(set_token("", "GpuPreference", Some("2")), "GpuPreference=2;");
        assert_eq!(set_token("SwapEffectUpgradeEnable=1;", "GpuPreference", Some("2")), "SwapEffectUpgradeEnable=1;GpuPreference=2;");
        assert_eq!(set_token("GpuPreference=1;AutoHDREnable=1;", "GpuPreference", Some("2")), "GpuPreference=2;AutoHDREnable=1;");
        assert_eq!(set_token("SwapEffectUpgradeEnable=1;GpuPreference=2;", "GpuPreference", None), "SwapEffectUpgradeEnable=1;");
        assert_eq!(set_token("GpuPreference=2;", "GpuPreference", None), "");
        assert_eq!(get_token("A=1;GpuPreference=2;", "GpuPreference").as_deref(), Some("2"));
        assert_eq!(add_flag(""), "~ DISABLEDXMAXIMIZEDWINDOWEDMODE");
        assert_eq!(add_flag("~ HIGHDPIAWARE"), "~ HIGHDPIAWARE DISABLEDXMAXIMIZEDWINDOWEDMODE");
        assert_eq!(remove_flag("~ HIGHDPIAWARE DISABLEDXMAXIMIZEDWINDOWEDMODE"), "~ HIGHDPIAWARE");
        assert_eq!(remove_flag("~ DISABLEDXMAXIMIZEDWINDOWEDMODE"), "");
        assert!(has_flag("~ disabledxmaximizedwindowedmode"));
    }

    #[test]
    fn exe_paths_are_checked() {
        assert!(check_exe(r"D:\Games\Game\game.exe").is_ok());
        assert!(check_exe(r"game.exe").is_err());
        assert!(check_exe(r"D:\Games\Game\readme.txt").is_err());
        assert!(check_exe(&format!(r"{}\System32\csrss.exe", windows_dir())).is_err());
        assert_eq!(name_from_exe(r"C:\Riot\VALORANT-Win64-Shipping.exe"), "VALORANT");
        assert_eq!(name_from_exe(r"C:\osu!\osu!.exe"), "osu!");
        assert_eq!(name_from_exe(r"C:\G\Hollow_Knight.exe"), "Hollow Knight");
        assert_eq!(added_id(r"C:\A\B.exe"), added_id(r"c:\a\b.EXE"));
    }

    /// Round trip on real (but made up) value names: the GPU and fullscreen switches write HKCU only,
    /// and put existing strings back exactly.
    #[test]
    fn switches_round_trip() {
        let store = Mutex::new(Store::default());
        let exe = r"Z:\LaglessTest\NoSuchGame\game.exe";
        let _ = reg::delete_value(GPU_PREFS, exe);
        let _ = reg::delete_value(LAYERS, exe);
        // Fresh: on writes the token / flag, off deletes the values again.
        turn_on(&store, "gpu", exe).unwrap();
        turn_on(&store, "fso", exe).unwrap();
        let s = switch_state(exe);
        assert_eq!((s["gpu"].as_bool(), s["fso"].as_bool()), (Some(true), Some(true)));
        turn_off(&store, "gpu", exe).unwrap();
        turn_off(&store, "fso", exe).unwrap();
        assert!(!reg::value_exists(GPU_PREFS, exe) && !reg::value_exists(LAYERS, exe));
        assert!(store.lock().unwrap().games.backups.is_empty());
        // Existing settings from Windows survive and come back byte for byte.
        reg::write(GPU_PREFS, exe, &crate::catalog::RegData::Sz("GpuPreference=1;SwapEffectUpgradeEnable=1;".into())).unwrap();
        reg::write(LAYERS, exe, &crate::catalog::RegData::Sz("~ HIGHDPIAWARE".into())).unwrap();
        turn_on(&store, "gpu", exe).unwrap();
        turn_on(&store, "gpu", exe).unwrap(); // a second apply keeps the first backup
        turn_on(&store, "fso", exe).unwrap();
        assert_eq!(reg::read_sz(GPU_PREFS, exe).unwrap(), "GpuPreference=2;SwapEffectUpgradeEnable=1;");
        assert_eq!(reg::read_sz(LAYERS, exe).unwrap(), "~ HIGHDPIAWARE DISABLEDXMAXIMIZEDWINDOWEDMODE");
        turn_off(&store, "gpu", exe).unwrap();
        turn_off(&store, "fso", exe).unwrap();
        assert_eq!(reg::read_sz(GPU_PREFS, exe).unwrap(), "GpuPreference=1;SwapEffectUpgradeEnable=1;");
        assert_eq!(reg::read_sz(LAYERS, exe).unwrap(), "~ HIGHDPIAWARE");
        // Changed outside Lagless while on: turning on again backs up that choice instead.
        turn_on(&store, "gpu", exe).unwrap();
        reg::write(GPU_PREFS, exe, &crate::catalog::RegData::Sz("GpuPreference=0;SwapEffectUpgradeEnable=1;".into())).unwrap();
        turn_on(&store, "gpu", exe).unwrap();
        turn_off(&store, "gpu", exe).unwrap();
        assert_eq!(reg::read_sz(GPU_PREFS, exe).unwrap(), "GpuPreference=0;SwapEffectUpgradeEnable=1;");
        reg::delete_value(GPU_PREFS, exe).unwrap();
        reg::delete_value(LAYERS, exe).unwrap();
        assert!(turn_on(&store, "nope", exe).is_err());
    }

    #[test]
    fn games_list_reads() {
        let store = Mutex::new(Store::default());
        let t = std::time::Instant::now();
        let games = list(&store);
        let cold = t.elapsed();
        for g in &games {
            assert!(g["id"].as_str().unwrap().contains(':'));
            assert!(g["state"]["cpu"].is_boolean());
        }
        let t = std::time::Instant::now();
        list(&store);
        eprintln!("{} games, cold {cold:?}, warm {:?}: {:?}", games.len(), t.elapsed(), games.iter().map(|g| (g["name"].as_str().unwrap_or(""), g["exe"].as_str().unwrap_or("-"))).collect::<Vec<_>>());
    }
}
