//! Applies, reverts and inspects tweaks.

use crate::catalog::{Action, Tweak};
use crate::state::Backup;
use crate::{ps, reg, AppState};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    /// Fully in effect.
    Applied,
    /// Not in effect.
    Off,
    /// Some parts are in effect.
    Partial,
    /// Does not apply to this PC (missing service, no matching hardware, ...).
    Na,
    /// Could not be determined (for example BCD without administrator rights).
    Unknown,
    /// Needs the slower script pass.
    Pending,
}

#[derive(Serialize)]
pub struct OpResult {
    pub ok: bool,
    pub message: String,
    pub output: String,
    pub errors: Vec<String>,
    pub reboot: bool,
}

const SERVICES: &str = r"HKLM\SYSTEM\CurrentControlSet\Services";

fn reg_key(path: &str, name: &str) -> String {
    format!("reg:{}|{}", path.to_ascii_lowercase(), name.to_ascii_lowercase())
}

// ---------------------------------------------------------------- BCD

pub fn bcd_enum() -> Option<HashMap<String, String>> {
    if !crate::system::is_admin() {
        return None;
    }
    let out = ps::run("bcdedit.exe", &["/enum", "{current}"]);
    if !out.ok {
        return None;
    }
    let mut map = HashMap::new();
    for line in out.text.lines() {
        let line = line.trim();
        if let Some((k, v)) = line.split_once(char::is_whitespace) {
            map.insert(k.to_ascii_lowercase(), v.trim().to_string());
        }
    }
    Some(map)
}

fn bcd_is_off_value(v: &str) -> bool {
    matches!(v.to_ascii_lowercase().as_str(), "no" | "off" | "false" | "0")
}

// ---------------------------------------------------------------- status

struct Ctx {
    bcd: Option<HashMap<String, String>>,
    apps: Option<HashSet<String>>,
    checks: HashMap<String, serde_json::Value>,
    applied: HashSet<String>,
    scripts: bool,
}

/// None = not applicable for this action.
fn action_state(a: &Action, ctx: &Ctx) -> Result<Option<bool>, Status> {
    Ok(match a {
        Action::Reg { path, name, data, .. } => Some(reg::matches(path, name, data)),
        Action::RegDel { path, name } => Some(!reg::value_exists(path, name)),
        Action::Service { name, start, .. } => {
            let key = format!(r"{SERVICES}\{name}");
            if !reg::key_exists(&key) {
                None
            } else {
                Some(reg::read_dword(&key, "Start") == Some(*start))
            }
        }
        Action::Bcd { name, value } => {
            let Some(map) = &ctx.bcd else { return Err(Status::Unknown) };
            Some(match map.get(&name.to_ascii_lowercase()) {
                Some(cur) => cur.eq_ignore_ascii_case(value),
                None => bcd_is_off_value(value),
            })
        }
        Action::Appx { names } => {
            let Some(apps) = &ctx.apps else {
                return Err(if ctx.scripts { Status::Unknown } else { Status::Pending });
            };
            let installed: Vec<&String> = names.iter().filter(|n| apps.contains(&n.to_ascii_lowercase())).collect();
            Some(installed.is_empty())
        }
    })
}

fn tweak_status(t: &Tweak, ctx: &Ctx, scripts: bool) -> Status {
    if !t.is_toggle() {
        return Status::Na;
    }
    let mut parts: Vec<Option<bool>> = vec![];
    for a in &t.actions {
        match action_state(a, ctx) {
            Ok(s) => parts.push(s),
            Err(st) => return st,
        }
    }
    if t.check.is_some() {
        if !scripts {
            return Status::Pending;
        }
        match ctx.checks.get(&t.id) {
            Some(serde_json::Value::Bool(b)) => parts.push(Some(*b)),
            Some(serde_json::Value::String(s)) if s == "na" => parts.push(None),
            _ => return Status::Unknown,
        }
    } else if t.actions.is_empty() {
        parts.push(Some(ctx.applied.contains(&t.id)));
    }
    let known: Vec<bool> = parts.into_iter().flatten().collect();
    if known.is_empty() {
        Status::Na
    } else if known.iter().all(|b| *b) {
        Status::Applied
    } else if known.iter().any(|b| *b) {
        Status::Partial
    } else {
        Status::Off
    }
}

/// Runs the PowerShell checks in a few parallel processes (each check can take a second).
fn run_checks(tweaks: &[&Tweak]) -> (Option<HashSet<String>>, HashMap<String, serde_json::Value>) {
    let need_apps = tweaks.iter().any(|t| t.actions.iter().any(|a| matches!(a, Action::Appx { .. })));
    let with_check: Vec<&Tweak> = tweaks.iter().copied().filter(|t| t.check.is_some()).collect();
    let workers = 4usize;
    let chunk = with_check.len().div_ceil(workers).max(1);
    let results: Vec<(Option<HashSet<String>>, HashMap<String, serde_json::Value>)> = std::thread::scope(|sc| {
        let mut handles = vec![];
        if need_apps {
            handles.push(sc.spawn(|| run_check_batch(&[], true)));
        }
        for part in with_check.chunks(chunk) {
            handles.push(sc.spawn(move || run_check_batch(part, false)));
        }
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    let mut apps = None;
    let mut map = HashMap::new();
    for (a, m) in results {
        if a.is_some() {
            apps = a;
        }
        map.extend(m);
    }
    (apps, map)
}

fn run_check_batch(with_check: &[&Tweak], need_apps: bool) -> (Option<HashSet<String>>, HashMap<String, serde_json::Value>) {
    if !need_apps && with_check.is_empty() {
        return (None, HashMap::new());
    }
    let mut s = String::from("$__r = [ordered]@{}\n");
    if need_apps {
        s.push_str(
            "$__r['__apps'] = @(try { (Get-AppxPackage -AllUsers -ErrorAction Stop).Name } catch { (Get-AppxPackage).Name })\n",
        );
    }
    for t in with_check {
        let id = t.id.replace('\'', "");
        s.push_str(&format!(
            "try {{ $__v = & {{\n{}\n}} | Select-Object -Last 1; $__r['{id}'] = if ($__v -is [string] -and $__v -eq 'na') {{ 'na' }} else {{ $__v -eq $true }} }} catch {{ $__r['{id}'] = $false }}\n",
            t.check.as_deref().unwrap_or("")
        ));
    }
    s.push_str("'@@JSON@@'\n$__r | ConvertTo-Json -Compress -Depth 3\n");
    let out = ps::powershell(&s);
    let json = out.text.split("@@JSON@@").nth(1).unwrap_or("").trim();
    let json = json.lines().next().unwrap_or("");
    // On failure report nothing: callers then show Unknown instead of guessing.
    let Ok(mut map) = serde_json::from_str::<HashMap<String, serde_json::Value>>(json) else {
        return (None, HashMap::new());
    };
    let apps = map.remove("__apps").and_then(|v| {
        v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_ascii_lowercase())).collect())
    });
    (apps, map)
}

/// Status for all (or some) tweaks. `scripts=false` skips the slower PowerShell checks and
/// reports those tweaks as `Pending`.
pub fn statuses(app: &AppState, ids: Option<&[String]>, scripts: bool) -> HashMap<String, Status> {
    let tweaks: Vec<&Tweak> = match ids {
        Some(ids) => ids.iter().filter_map(|i| app.catalog.get(i).ok()).collect(),
        None => app.catalog.tweaks.iter().collect(),
    };
    let tweaks: Vec<&Tweak> = tweaks.into_iter().filter(|t| t.is_toggle()).collect();
    let need_bcd = tweaks.iter().any(|t| t.actions.iter().any(|a| matches!(a, Action::Bcd { .. })));
    let (apps, checks) = if scripts { run_checks(&tweaks) } else { (None, HashMap::new()) };
    let ctx = Ctx {
        bcd: if need_bcd { bcd_enum() } else { None },
        apps,
        checks,
        applied: app.store.lock().unwrap().applied.iter().cloned().collect(),
        scripts,
    };
    tweaks.iter().map(|t| (t.id.clone(), tweak_status(t, &ctx, scripts))).collect()
}

// ---------------------------------------------------------------- apply / revert

fn backup_reg(app: &AppState, path: &str, name: &str) {
    let key = reg_key(path, name);
    let mut st = app.store.lock().unwrap();
    if st.backups.contains_key(&key) {
        return;
    }
    let b = match reg::read_raw(path, name) {
        Some((vtype, data)) => Backup::Reg { existed: true, vtype, data, created_key: None },
        None => Backup::Reg { existed: false, vtype: 0, data: vec![], created_key: reg::first_missing_key(path) },
    };
    st.backups.insert(key, b);
}

fn restore_reg(app: &AppState, path: &str, name: &str, fallback: Option<crate::catalog::RegData>) -> Result<(), String> {
    let b = app.store.lock().unwrap().backups.remove(&reg_key(path, name));
    match b {
        Some(Backup::Reg { existed: true, vtype, data, .. }) => reg::write_raw(path, name, vtype, data),
        Some(Backup::Reg { existed: false, created_key, .. }) => {
            reg::delete_value(path, name)?;
            if let Some(k) = created_key {
                reg::prune_empty(path, &k);
            }
            Ok(())
        }
        _ => match fallback {
            Some(d) => reg::write(path, name, &d),
            None => reg::delete_value(path, name),
        },
    }
}

fn appx_remove_script(names: &[String]) -> String {
    let list: Vec<String> = names.iter().map(|n| format!("'{}'", n.replace('\'', ""))).collect();
    format!(
        r#"$removed = 0
foreach ($n in @({})) {{
  $pk = @(Get-AppxPackage -AllUsers -Name $n -ErrorAction SilentlyContinue)
  if ($pk.Count -eq 0) {{ $pk = @(Get-AppxPackage -Name $n -ErrorAction SilentlyContinue) }}
  foreach ($p in $pk) {{
    try {{ Remove-AppxPackage -Package $p.PackageFullName -AllUsers -ErrorAction Stop }} catch {{ Remove-AppxPackage -Package $p.PackageFullName -ErrorAction SilentlyContinue }}
    $removed++
  }}
  Get-AppxProvisionedPackage -Online -ErrorAction SilentlyContinue | Where-Object DisplayName -eq $n | Remove-AppxProvisionedPackage -Online -AllUsers -ErrorAction SilentlyContinue | Out-Null
}}
"Removed $removed package(s)""#,
        list.join(",")
    )
}

fn apply_action(app: &AppState, a: &Action, out: &mut Vec<String>) -> Result<(), String> {
    match a {
        Action::Reg { path, name, data, .. } => {
            backup_reg(app, path, name);
            reg::write(path, name, data)
        }
        Action::RegDel { path, name } => {
            backup_reg(app, path, name);
            reg::delete_value(path, name)
        }
        Action::Service { name, start, .. } => {
            let key = format!(r"{SERVICES}\{name}");
            if !reg::key_exists(&key) {
                out.push(format!("Service {name} is not installed; skipped"));
                return Ok(());
            }
            backup_reg(app, &key, "Start");
            reg::write(&key, "Start", &crate::catalog::RegData::Dword(*start))?;
            if *start == 4 {
                ps::run("sc.exe", &["stop", name]);
            }
            Ok(())
        }
        Action::Bcd { name, value } => {
            let map = bcd_enum().ok_or("BCD changes need administrator rights")?;
            {
                let key = format!("bcd:{}", name.to_ascii_lowercase());
                let mut st = app.store.lock().unwrap();
                if !st.backups.contains_key(&key) {
                    st.backups.insert(key, Backup::Bcd { value: map.get(&name.to_ascii_lowercase()).cloned() });
                }
            }
            let o = ps::run("bcdedit.exe", &["/set", "{current}", name, value]);
            if o.ok { Ok(()) } else { Err(format!("bcdedit {name}: {}", o.text)) }
        }
        Action::Appx { names } => {
            let o = ps::powershell(&appx_remove_script(names));
            out.push(o.text.clone());
            if o.ok { Ok(()) } else { Err(o.text) }
        }
    }
}

fn revert_action(app: &AppState, a: &Action) -> Result<(), String> {
    match a {
        Action::Reg { path, name, def, .. } => restore_reg(app, path, name, def.clone()),
        Action::RegDel { path, name } => restore_reg(app, path, name, None).or(Ok(())),
        Action::Service { name, restore, .. } => {
            let key = format!(r"{SERVICES}\{name}");
            if !reg::key_exists(&key) {
                return Ok(());
            }
            restore_reg(app, &key, "Start", Some(crate::catalog::RegData::Dword(*restore)))
        }
        Action::Bcd { name, .. } => {
            let b = app.store.lock().unwrap().backups.remove(&format!("bcd:{}", name.to_ascii_lowercase()));
            let o = match b {
                Some(Backup::Bcd { value: Some(v) }) => ps::run("bcdedit.exe", &["/set", "{current}", name, &v]),
                _ => ps::run("bcdedit.exe", &["/deletevalue", "{current}", name]),
            };
            if o.ok || o.text.to_ascii_lowercase().contains("not found") {
                Ok(())
            } else {
                Err(format!("bcdedit {name}: {}", o.text))
            }
        }
        Action::Appx { .. } => Ok(()),
    }
}

fn finish(app: &AppState, t: &Tweak, op: &str, steps: usize, out: Vec<String>, errors: Vec<String>) -> OpResult {
    let ok = errors.len() < steps.max(1);
    let verb = match op {
        "apply" => "Applied",
        "revert" => "Reverted",
        _ => "Ran",
    };
    let message = if errors.is_empty() {
        format!("{verb} “{}”", t.name)
    } else if ok {
        format!("{verb} “{}” with {} warning(s)", t.name, errors.len())
    } else {
        format!("Could not {op} “{}”", t.name)
    };
    let output = out.into_iter().filter(|s| !s.trim().is_empty()).collect::<Vec<_>>().join("\n");
    {
        let mut st = app.store.lock().unwrap();
        if ok && t.is_toggle() {
            if op == "apply" {
                st.applied.insert(t.id.clone());
            } else {
                st.applied.remove(&t.id);
            }
        }
        let detail = if errors.is_empty() { output.clone() } else { errors.join(" · ") };
        st.log(&t.id, &t.name, op, ok, &detail);
        st.save();
    }
    OpResult { ok, message, output, errors, reboot: ok && t.reboot }
}

pub fn apply(app: &AppState, id: &str) -> Result<OpResult, String> {
    let t = app.catalog.get(id)?;
    if t.kind == "info" {
        return Err("This item is guidance only".into());
    }
    let mut out = vec![];
    let mut errors = vec![];
    for a in &t.actions {
        if let Err(e) = apply_action(app, a, &mut out) {
            errors.push(e);
        }
    }
    if let Some(s) = &t.script {
        let o = ps::powershell(s);
        if o.ok {
            out.push(o.text);
        } else {
            errors.push(if o.text.is_empty() { "Script failed".into() } else { o.text });
        }
    }
    let steps = t.actions.len() + t.script.is_some() as usize;
    let op = if t.is_toggle() { "apply" } else { "run" };
    Ok(finish(app, t, op, steps, out, errors))
}

pub fn revert(app: &AppState, id: &str) -> Result<OpResult, String> {
    let t = app.catalog.get(id)?;
    if !t.is_toggle() {
        return Err("Only toggles can be reverted".into());
    }
    let mut out = vec![];
    let mut errors = vec![];
    if let Some(u) = &t.undo {
        let o = ps::powershell(u);
        if o.ok {
            out.push(o.text);
        } else {
            errors.push(if o.text.is_empty() { "Undo script failed".into() } else { o.text });
        }
    }
    for a in t.actions.iter().rev() {
        if let Err(e) = revert_action(app, a) {
            errors.push(e);
        }
    }
    let steps = t.actions.len() + t.undo.is_some() as usize;
    Ok(finish(app, t, "revert", steps, out, errors))
}

#[cfg(test)]
mod tests {
    //! Round-trip tests against a throwaway key (HKCU\Software\LaglessTest); no real settings are touched.
    use super::*;
    use crate::catalog::RegData;
    use std::sync::Mutex;

    const ROOT: &str = r"HKCU\Software\LaglessTest";

    fn app() -> AppState {
        AppState { catalog: crate::catalog::Catalog::load().unwrap(), store: Mutex::new(Default::default()) }
    }
    fn cleanup() {
        let _ = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER).delete_subkey_all(r"Software\LaglessTest");
    }

    #[test]
    fn registry_apply_revert_round_trips() {
        cleanup();
        let app = app();
        let mut out = vec![];

        // 1. New value in new keys: revert removes the value and prunes the keys it created.
        let deep = format!(r"{ROOT}\A\B");
        let a = Action::Reg { path: deep.clone(), name: "V".into(), data: RegData::Dword(1), def: None };
        apply_action(&app, &a, &mut out).unwrap();
        assert!(reg::matches(&deep, "V", &RegData::Dword(1)));
        revert_action(&app, &a).unwrap();
        assert!(!reg::key_exists(ROOT), "created keys should be pruned");

        // 2. Existing value is restored byte-for-byte, and a second apply doesn't overwrite the backup.
        reg::write(ROOT, "S", &RegData::Sz("original".into())).unwrap();
        let b = Action::Reg { path: ROOT.into(), name: "S".into(), data: RegData::Sz("tweaked".into()), def: None };
        apply_action(&app, &b, &mut out).unwrap();
        apply_action(&app, &b, &mut out).unwrap();
        assert!(reg::matches(ROOT, "S", &RegData::Sz("tweaked".into())));
        revert_action(&app, &b).unwrap();
        assert!(reg::matches(ROOT, "S", &RegData::Sz("original".into())));

        // 3. Delete action restores the deleted value.
        let c = Action::RegDel { path: ROOT.into(), name: "S".into() };
        apply_action(&app, &c, &mut out).unwrap();
        assert!(!reg::value_exists(ROOT, "S"));
        revert_action(&app, &c).unwrap();
        assert!(reg::matches(ROOT, "S", &RegData::Sz("original".into())));

        // 4. Binary and pruning keeps keys that still hold other values.
        let d = Action::Reg { path: ROOT.into(), name: "Bin".into(), data: RegData::Binary(vec![0x90, 0x12, 0x03, 0x80]), def: None };
        apply_action(&app, &d, &mut out).unwrap();
        assert!(reg::matches(ROOT, "Bin", &RegData::Binary(vec![0x90, 0x12, 0x03, 0x80])));
        revert_action(&app, &d).unwrap();
        assert!(!reg::value_exists(ROOT, "Bin"));
        assert!(reg::value_exists(ROOT, "S"), "unrelated values must survive");

        // 5. Every backup is consumed once its value is restored.
        assert!(app.store.lock().unwrap().backups.is_empty(), "all backups consumed on revert");
        cleanup();
    }
}
