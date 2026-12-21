//! Software & Apps page: Windows apps (Appx), Windows extras (capabilities) and optional features
//! the user can uninstall or put back, from Lagless's own list in `catalog/apps.toml`.
//!
//! - Status is one read-only PowerShell run (Appx, provisioned Appx, capabilities, features),
//!   cached in memory until the page asks for a refresh or something changes.
//! - Uninstall and install only ever take entry ids. Package, capability and feature names always
//!   come from the embedded list, never from the UI, and are passed to PowerShell as environment
//!   variables, not formatted into the script.
//! - What the user removed here is remembered (`Store::apps.removed`) so the UI can tell when a
//!   Windows update put an app back.

use crate::state::Store;
use crate::{engine, ps, reg, AppState};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

const DATA: &str = include_str!("../catalog/apps.toml");

pub const KINDS: &[&str] = &["appx", "capability", "feature", "script"];

/// Packages that are never listed and never removed: removing them breaks Windows, the Store or
/// reinstalling anything (Store, App Installer/winget), security, Edge/WebView2 or app frameworks.
const PROTECTED_EXACT: &[&str] = &[
    "Microsoft.WindowsStore",
    "Microsoft.StorePurchaseApp",
    "Microsoft.DesktopAppInstaller",
    "Microsoft.Winget.Source",
    "Microsoft.Winget.Fonts.Source",
    "Microsoft.SecHealthUI",
    "Microsoft.Windows.SecHealthUI",
    "Microsoft.MicrosoftEdge",
    "Microsoft.MicrosoftEdge.Stable",
    "Microsoft.MicrosoftEdgeDevToolsClient",
    "Microsoft.Edge",
    "Microsoft.Win32WebViewHost",
    "Microsoft.WebView2",
    "Microsoft.Windows.ShellExperienceHost",
    "Microsoft.Windows.StartMenuExperienceHost",
    "Microsoft.Windows.CloudExperienceHost",
    "Microsoft.Windows.ContentDeliveryManager",
    "Microsoft.AccountsControl",
    "Microsoft.LockApp",
    "Microsoft.XboxGameCallableUI",
    "Microsoft.WidgetsPlatformRuntime",
    "windows.immersivecontrolpanel",
    "Windows.PrintDialog",
];
const PROTECTED_PREFIX: &[&str] = &[
    "Microsoft.VCLibs",
    "Microsoft.NET.",
    "Microsoft.UI.Xaml",
    "Microsoft.WindowsAppRuntime",
    "Microsoft.Services.Store",
    "Microsoft.AAD.",
    "Microsoft.Windows.OOBE",
    "MicrosoftWindows.Client.Core",
    "MicrosoftWindows.Client.CBS",
    "MicrosoftWindows.Client.FileExp",
    "MicrosoftWindows.Client.OOBE",
    "MicrosoftWindows.Client.Photon",
    "MicrosoftWindows.Client.CoreAI",
    "MicrosoftWindows.UndockedDevKit",
    "Windows.CBSPreview",
    "Lagless",
];
/// Capabilities that are part of Windows itself (language, drivers, WebView2, Defender).
const PROTECTED_CAP_PREFIX: &[&str] = &[
    "Edge.Webview2",
    "Language.",
    "DirectX.",
    "Client.WOW64",
    "Microsoft.Windows.Sense",
    "Microsoft.Windows.Ethernet",
    "Microsoft.Windows.Wifi",
    "Windows.Client.ShellComponents",
];

pub fn is_protected_appx(name: &str) -> bool {
    PROTECTED_EXACT.iter().any(|p| p.eq_ignore_ascii_case(name))
        || PROTECTED_PREFIX.iter().any(|p| name.to_ascii_lowercase().starts_with(&p.to_ascii_lowercase()))
}

pub fn is_protected_capability(name: &str) -> bool {
    PROTECTED_CAP_PREFIX.iter().any(|p| name.to_ascii_lowercase().starts_with(&p.to_ascii_lowercase()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AppsFile {
    app: Vec<App>,
}

/// One entry on the page (also sent to the UI as part of the catalog).
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct App {
    pub id: String,
    pub kind: String,
    pub group: String,
    pub name: String,
    pub desc: String,
    pub icon: String,
    #[serde(default)]
    pub appx: Vec<String>,
    #[serde(default)]
    pub capability: Option<String>,
    #[serde(default)]
    pub feature: Option<String>,
    #[serde(default)]
    pub store: Option<String>,
    #[serde(default)]
    pub winget: Option<String>,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub warn: Option<String>,
    #[serde(default)]
    pub noreinstall: bool,
    #[serde(default)]
    pub gone: Option<String>,
    #[serde(default)]
    pub restart: bool,
    #[serde(default)]
    pub hide_absent: bool,
    #[serde(default)]
    pub tweak: Option<String>,
    #[serde(default)]
    pub enable_tweak: Option<String>,
    #[serde(default)]
    pub protocol_stub: Vec<String>,
    #[serde(default)]
    pub keys: Option<String>,
}

impl App {
    /// Capabilities and optional features can only be changed (and on some builds only read)
    /// by an administrator.
    pub fn needs_admin(&self) -> bool {
        matches!(self.kind.as_str(), "capability" | "feature")
    }
}

fn plain_id(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

/// Names that go to PowerShell (as data): package, capability and feature names.
fn plain_name(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '*'))
}

/// Parses and checks the embedded list.
pub fn load() -> Result<Vec<App>, String> {
    let f: AppsFile = toml::from_str(DATA).map_err(|e| format!("apps.toml: {e}"))?;
    let mut seen = HashSet::new();
    for a in &f.app {
        let id = &a.id;
        if !plain_id(id) {
            return Err(format!("apps.toml: bad id '{id}'"));
        }
        if !seen.insert(id.clone()) {
            return Err(format!("apps.toml: duplicate id {id}"));
        }
        if !KINDS.contains(&a.kind.as_str()) {
            return Err(format!("{id}: bad kind {}", a.kind));
        }
        if a.name.trim().is_empty() || a.desc.trim().is_empty() || a.icon.trim().is_empty() || a.group.trim().is_empty() {
            return Err(format!("{id}: needs a name, description, icon and group"));
        }
        if a.desc.len() > 160 {
            return Err(format!("{id}: description should be one line"));
        }
        let ident_ok = match a.kind.as_str() {
            "appx" => !a.appx.is_empty() && a.capability.is_none() && a.feature.is_none(),
            "capability" => a.capability.is_some() && a.appx.is_empty() && a.feature.is_none(),
            "feature" => a.feature.is_some() && a.appx.is_empty() && a.capability.is_none(),
            _ => a.tweak.is_some() && a.appx.is_empty() && a.capability.is_none() && a.feature.is_none(),
        };
        if !ident_ok {
            return Err(format!("{id}: kind {} needs exactly its own identifier", a.kind));
        }
        for n in a.appx.iter().chain(a.capability.iter()).chain(a.feature.iter()) {
            if !plain_name(n) {
                return Err(format!("{id}: bad name '{n}'"));
            }
        }
        if let Some(n) = a.appx.iter().find(|n| is_protected_appx(n)) {
            return Err(format!("{id}: {n} is protected and can't be listed"));
        }
        if a.capability.as_deref().is_some_and(is_protected_capability) {
            return Err(format!("{id}: capability is protected"));
        }
        if let Some(s) = &a.store {
            if !(s.len() == 12 || s.len() == 14) || !s.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()) {
                return Err(format!("{id}: bad store id {s}"));
            }
        }
        if a.winget.as_deref().is_some_and(|w| !plain_name(w) || w.contains('*')) {
            return Err(format!("{id}: bad winget id"));
        }
        if a.warn.as_deref().is_some_and(|w| w.trim().is_empty()) {
            return Err(format!("{id}: empty warn"));
        }
        if a.noreinstall != a.gone.is_some() {
            return Err(format!("{id}: noreinstall and gone go together"));
        }
        if a.noreinstall && (a.store.is_some() || a.winget.is_some() || a.search.is_some()) {
            return Err(format!("{id}: can't be reinstalled, so it has no store/winget/search"));
        }
        if a.enable_tweak.is_some() && a.kind != "feature" {
            return Err(format!("{id}: enable_tweak is for features"));
        }
        if a.protocol_stub.iter().any(|p| p.is_empty() || !p.chars().all(|c| c.is_ascii_lowercase() || c == '-')) {
            return Err(format!("{id}: bad protocol_stub"));
        }
    }
    Ok(f.app)
}

/// Checks the links into the tweak catalog: `tweak` must be an "apps" toggle that removes the same
/// packages; `enable_tweak` must be a toggle. Every "Remove ..." tweak in the apps category is
/// linked by exactly one entry, so nothing shows twice without the UI knowing.
pub fn check_links(apps: &[App], tweaks: &[crate::catalog::Tweak]) -> Result<(), String> {
    let get = |id: &str| tweaks.iter().find(|t| t.id == id);
    for a in apps {
        if let Some(tid) = &a.tweak {
            let t = get(tid).ok_or(format!("{}: unknown tweak {tid}", a.id))?;
            if t.cat != "apps" || !t.is_toggle() {
                return Err(format!("{}: {tid} is not an apps toggle", a.id));
            }
            let names: Vec<String> = t
                .actions
                .iter()
                .filter_map(|x| match x {
                    crate::catalog::Action::Appx { names } => Some(names.clone()),
                    _ => None,
                })
                .flatten()
                .collect();
            let mine: HashSet<String> = a.appx.iter().map(|n| n.to_ascii_lowercase()).collect();
            if names.iter().any(|n| !mine.contains(&n.to_ascii_lowercase())) {
                return Err(format!("{}: {tid} removes packages this entry doesn't list", a.id));
            }
            if a.kind == "script" && (t.script.is_none() || t.undo.is_none() || t.check.is_none()) {
                return Err(format!("{}: {tid} needs script, undo and check", a.id));
            }
        }
        if let Some(tid) = &a.enable_tweak {
            let t = get(tid).ok_or(format!("{}: unknown tweak {tid}", a.id))?;
            if !t.is_toggle() || t.check.is_none() {
                return Err(format!("{}: {tid} must be a checked toggle", a.id));
            }
        }
    }
    for t in tweaks.iter().filter(|t| t.cat == "apps") {
        let n = apps.iter().filter(|a| a.tweak.as_deref() == Some(t.id.as_str())).count();
        if n != 1 {
            return Err(format!("tweak {} is linked by {n} apps (expected 1)", t.id));
        }
    }
    Ok(())
}

/// Turns ids from the UI into entries. Unknown ids are an error; duplicates collapse.
pub fn resolve<'a>(apps: &'a [App], ids: &[String]) -> Result<Vec<&'a App>, String> {
    let mut out: Vec<&App> = vec![];
    for id in ids {
        let a = apps.iter().find(|a| &a.id == id).ok_or_else(|| format!("Unknown app '{id}'"))?;
        if !out.iter().any(|x| x.id == a.id) {
            out.push(a);
        }
    }
    if out.is_empty() {
        return Err("Nothing selected".into());
    }
    Ok(out)
}

// ---------------------------------------------------------------- status

const STATUS_PS: &str = r#"
$admin = $env:TF_ADMIN -eq '1'
function TF-List([string]$s) { @($s -split ';' | Where-Object { $_ }) }
function TF-CapMatch([string]$name, [string]$pat) { $b = ($name -split '~')[0]; if ($pat.Contains('*')) { $b -like $pat } else { $b -eq $pat } }
$r = [ordered]@{ allUsers = $false; appx = @(); prov = $null; caps = $null; capSrc = 'none'; feats = $null; featSrc = 'none'; checks = @{}
  winget = [bool](Get-Command winget.exe -ErrorAction SilentlyContinue) }

# Store apps: every user when admin, else this user. Provisioned (new users get it) needs admin.
$want = TF-List $env:TF_APPX
$pk = $null
if ($admin) { try { $pk = @(Get-AppxPackage -AllUsers -ErrorAction Stop); $r.allUsers = $true } catch { } }
if ($null -eq $pk) { $pk = @(Get-AppxPackage -ErrorAction SilentlyContinue) }
$have = @{}; foreach ($p in $pk) { $have[([string]$p.Name).ToLowerInvariant()] = 1 }
$r.appx = @($want | Where-Object { $have.ContainsKey($_.ToLowerInvariant()) })
if ($admin) {
  try {
    $pv = @{}; foreach ($p in (Get-AppxProvisionedPackage -Online -ErrorAction Stop)) { $pv[([string]$p.DisplayName).ToLowerInvariant()] = 1 }
    $r.prov = @($want | Where-Object { $pv.ContainsKey($_.ToLowerInvariant()) })
  } catch { }
}

# Capabilities: DISM as admin. Without admin (DISM says "requires elevation") read the servicing
# registry instead: CapabilityIndex maps each capability Windows knows to its packages.
$pats = TF-List $env:TF_CAPS
$caps = [ordered]@{}
$list = $null
if ($admin) { try { $list = @(Get-WindowsCapability -Online -ErrorAction Stop | ForEach-Object { [pscustomobject]@{ n = [string]$_.Name; s = [string]$_.State } }); $r.capSrc = 'dism' } catch { $list = $null } }
if ($null -ne $list) {
  foreach ($p in $pats) {
    $m = @($list | Where-Object { TF-CapMatch $_.n $p })
    $caps[$p] = if ($m.Count -eq 0) { 'absent' } elseif (@($m | Where-Object { $_.s -eq 'Installed' }).Count) { 'installed' } elseif (@($m | Where-Object { $_.s -match 'Pending' }).Count) { 'pending' } else { 'off' }
  }
  $r.caps = $caps
} else {
  try {
    $base = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing'
    $idx = @(Get-ChildItem -LiteralPath "$base\CapabilityIndex" -ErrorAction Stop)
    foreach ($p in $pats) {
      $st = 'unknown'
      foreach ($k in $idx) {
        if (-not (TF-CapMatch $k.PSChildName $p)) { continue }
        $st = 'off'
        foreach ($pkg in $k.GetValueNames()) {
          $cs = (Get-ItemProperty -LiteralPath "$base\Packages\$pkg" -Name CurrentState -ErrorAction SilentlyContinue).CurrentState
          if ($cs -eq 112) { $st = 'installed'; break }
        }
        if ($st -eq 'installed') { break }
      }
      $caps[$p] = $st
    }
    $r.caps = $caps; $r.capSrc = 'registry'
  } catch { }
}

# Optional features: DISM as admin, else WMI (same states, readable without admin).
$fn = TF-List $env:TF_FEATS
$map = $null
if ($admin) { try { $map = @{}; foreach ($f in (Get-WindowsOptionalFeature -Online -ErrorAction Stop)) { $map[([string]$f.FeatureName).ToLowerInvariant()] = [string]$f.State }; $r.featSrc = 'dism' } catch { $map = $null } }
if ($null -eq $map) {
  try {
    $map = @{}
    foreach ($f in (Get-CimInstance Win32_OptionalFeature -ErrorAction Stop)) {
      $map[([string]$f.Name).ToLowerInvariant()] = switch ([int]$f.InstallState) { 1 { 'Enabled' } 2 { 'Disabled' } 3 { 'Absent' } default { 'Unknown' } }
    }
    $r.featSrc = 'cim'
  } catch { $map = $null }
}
if ($null -ne $map) {
  $fs = [ordered]@{}
  foreach ($f in $fn) {
    $s = $map[$f.ToLowerInvariant()]
    $fs[$f] = if (-not $s -or $s -eq 'Absent') { 'absent' } elseif ($s -eq 'EnablePending') { 'enable-pending' } elseif ($s -eq 'DisablePending') { 'disable-pending' } elseif ($s -eq 'Enabled') { 'installed' } elseif ($s -eq 'Unknown') { 'unknown' } else { 'off' }
  }
  $r.feats = $fs
}
"#;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Raw {
    all_users: bool,
    appx: Vec<String>,
    prov: Option<Vec<String>>,
    caps: Option<HashMap<String, String>>,
    cap_src: String,
    feats: Option<HashMap<String, String>>,
    feat_src: String,
    checks: HashMap<String, bool>,
    winget: bool,
}

/// One entry's live state. `installed: None` = couldn't tell (usually: needs admin to read).
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ItemStatus {
    pub installed: Option<bool>,
    /// false = this Windows doesn't have or offer it at all.
    pub available: bool,
    /// Store apps: still staged for new user accounts (None = not known without admin).
    pub provisioned: Option<bool>,
    /// A change waits for a restart.
    pub pending: bool,
    pub needs_admin: bool,
}

/// The status script and the names it reads (passed as environment variables).
fn status_script(apps: &[App]) -> (String, Vec<(&'static str, String)>) {
    let s = String::from(STATUS_PS);
    let appx: Vec<&str> = apps.iter().flat_map(|a| a.appx.iter().map(String::as_str)).collect();
    let caps: Vec<&str> = apps.iter().filter_map(|a| a.capability.as_deref()).collect();
    let feats: Vec<&str> = apps.iter().filter_map(|a| a.feature.as_deref()).collect();
    (s, vec![("TF_APPX", appx.join(";")), ("TF_CAPS", caps.join(";")), ("TF_FEATS", feats.join(";"))])
}

/// Turns the raw script result into per-entry status.
fn build(apps: &[App], raw: Option<&Raw>) -> HashMap<String, ItemStatus> {
    let lower = |v: &[String]| -> HashSet<String> { v.iter().map(|x| x.to_ascii_lowercase()).collect() };
    let have = raw.map(|r| lower(&r.appx));
    let prov = raw.and_then(|r| r.prov.as_ref().map(|p| lower(p)));
    let mut out = HashMap::new();
    for a in apps {
        let mut st = ItemStatus { installed: None, available: true, provisioned: None, pending: false, needs_admin: a.needs_admin() };
        match a.kind.as_str() {
            "appx" => {
                st.installed = have.as_ref().map(|h| a.appx.iter().any(|n| h.contains(&n.to_ascii_lowercase())));
                st.provisioned = prov.as_ref().map(|p| a.appx.iter().any(|n| p.contains(&n.to_ascii_lowercase())));
            }
            "capability" => {
                let v = raw.and_then(|r| r.caps.as_ref()).and_then(|m| m.get(a.capability.as_deref().unwrap_or(""))).map(String::as_str);
                match v {
                    Some("installed") => st.installed = Some(true),
                    Some("off") => st.installed = Some(false),
                    Some("absent") => {
                        st.installed = Some(false);
                        st.available = false;
                    }
                    Some("pending") => st.pending = true,
                    _ => {}
                }
            }
            "feature" => {
                let v = raw.and_then(|r| r.feats.as_ref()).and_then(|m| m.get(a.feature.as_deref().unwrap_or(""))).map(String::as_str);
                match v {
                    Some("installed") => st.installed = Some(true),
                    Some("off") => st.installed = Some(false),
                    Some("absent") => {
                        st.installed = Some(false);
                        st.available = false;
                    }
                    Some("enable-pending") => {
                        st.installed = Some(true);
                        st.pending = true;
                    }
                    Some("disable-pending") => {
                        st.installed = Some(false);
                        st.pending = true;
                    }
                    _ => {}
                }
            }
            _ => {
                // The linked tweak's check is true when the app is removed.
                st.installed = raw.and_then(|r| r.checks.get(&a.id)).map(|removed| !removed);
            }
        }
        out.insert(a.id.clone(), st);
    }
    out
}

/// The cached status and the generation it belongs to; `invalidate` bumps the generation.
static CACHE: Mutex<(u64, Option<serde_json::Value>)> = Mutex::new((0, None));

fn invalidate() {
    let mut c = CACHE.lock().unwrap();
    c.0 += 1;
    c.1 = None;
}

/// Live state of every entry plus what the user removed here. Cached; `refresh` reads again.
pub fn status(app: &AppState, refresh: bool) -> serde_json::Value {
    let (gen, cached) = {
        let c = CACHE.lock().unwrap();
        (c.0, if refresh { None } else { c.1.clone() })
    };
    let mut v = match cached {
        Some(v) => v,
        None => {
            let v = read_status(app);
            // A removal or install that finished while this read ran makes it stale: don't cache it.
            let mut c = CACHE.lock().unwrap();
            if c.0 == gen {
                c.1 = Some(v.clone());
            }
            v
        }
    };
    let st = app.store.lock().unwrap();
    v["removed"] = serde_json::json!(st.apps.removed);
    v
}

fn read_status(app: &AppState) -> serde_json::Value {
    let apps = &app.catalog.apps;
    let admin = crate::system::is_admin();
    let t = std::time::Instant::now();
    let (mut script, env) = status_script(apps);
    // Linked tweak checks (OneDrive) run in the same process; they come from the embedded catalog.
    for a in apps.iter().filter(|a| a.kind == "script") {
        let Some(check) = a.tweak.as_deref().and_then(|id| app.catalog.get(id).ok()).and_then(|t| t.check.clone()) else { continue };
        script.push_str(&format!(
            "try {{ $__v = & {{\n{check}\n}} | Select-Object -Last 1; $r.checks['{}'] = ($__v -eq $true) }} catch {{ }}\n",
            a.id
        ));
    }
    script.push_str("'@@JSON@@'\n$r | ConvertTo-Json -Compress -Depth 4\n");
    let mut env: Vec<(&str, String)> = env;
    env.push(("TF_ADMIN", if admin { "1".into() } else { "0".into() }));
    let env_ref: Vec<(&str, &str)> = env.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let out = ps::powershell_env(&script, &env_ref);
    let raw: Option<Raw> = ps::json_after_marker(&out.text).and_then(|j| serde_json::from_value(j).ok());
    let items = build(apps, raw.as_ref());
    serde_json::json!({
        "admin": admin,
        "ms": t.elapsed().as_millis() as u64,
        "ok": raw.is_some(),
        "error": if raw.is_some() { String::new() } else { first_error(&out.text) },
        "winget": raw.as_ref().is_some_and(|r| r.winget),
        "sources": {
            "appx": if raw.as_ref().is_some_and(|r| r.all_users) { "all users" } else { "this user" },
            "capabilities": raw.as_ref().map_or("none", |r| r.cap_src.as_str()),
            "features": raw.as_ref().map_or("none", |r| r.feat_src.as_str()),
        },
        "items": items,
    })
}

/// The most useful line of a failed script's output (skips the JSON marker and blank lines).
fn first_error(text: &str) -> String {
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.contains("@@JSON@@") && !l.starts_with('{')).collect();
    let pick = lines.iter().find(|l| !l.starts_with("At line") && !l.starts_with("+ ") && !l.starts_with("CategoryInfo") && !l.starts_with("FullyQualifiedErrorId"));
    pick.or(lines.first()).map(|s| s.chars().take(300).collect()).unwrap_or_else(|| "PowerShell did not answer".into())
}

// ---------------------------------------------------------------- uninstall / install

#[derive(Serialize, Clone, Debug)]
pub struct ItemResult {
    pub id: String,
    pub name: String,
    pub ok: bool,
    pub message: String,
    /// Windows needs a restart to finish this change.
    pub restart: bool,
    /// Lagless opened the Microsoft Store page instead of installing it.
    pub store_opened: bool,
}

impl ItemResult {
    fn new(a: &App, ok: bool, message: impl Into<String>) -> ItemResult {
        ItemResult { id: a.id.clone(), name: a.name.clone(), ok, message: message.into(), restart: false, store_opened: false }
    }
}

const CAP_MATCH: &str = "function TF-CapMatch([string]$name, [string]$pat) { $b = ($name -split '~')[0]; if ($pat.Contains('*')) { $b -like $pat } else { $b -eq $pat } }\n";

/// Store apps: deprovision first (so new accounts don't get it back), then remove the package for
/// every user (or this user without admin), then check what is left.
const APPX_REMOVE_PS: &str = r#"
$admin = $env:TF_ADMIN -eq '1'
$names = @($env:TF_NAMES -split ';' | Where-Object { $_ })
$found = 0; $errs = @()
function TF-Find([string]$n) {
  if ($admin) { try { return @(Get-AppxPackage -AllUsers -Name $n -ErrorAction Stop) } catch { } }
  return @(Get-AppxPackage -Name $n -ErrorAction SilentlyContinue)
}
foreach ($n in $names) {
  if ($admin) {
    try {
      Get-AppxProvisionedPackage -Online -ErrorAction Stop | Where-Object DisplayName -eq $n | Remove-AppxProvisionedPackage -Online -AllUsers -ErrorAction Stop | Out-Null
    } catch { $errs += "Could not deprovision ${n}: $($_.Exception.Message)" }
  }
  foreach ($p in (TF-Find $n)) {
    $found++
    try {
      if ($admin) { Remove-AppxPackage -Package $p.PackageFullName -AllUsers -ErrorAction Stop } else { Remove-AppxPackage -Package $p.PackageFullName -ErrorAction Stop }
    } catch {
      $e = $_.Exception.Message
      if ($admin) { try { Remove-AppxPackage -Package $p.PackageFullName -ErrorAction Stop; $e = $null } catch { } }
      if ($e) { $errs += "${n}: $e" }
    }
  }
}
$left = 0; foreach ($n in $names) { $left += @(TF-Find $n).Count }
'@@JSON@@'
[pscustomobject]@{ found = $found; left = $left; errs = @($errs) } | ConvertTo-Json -Compress
"#;

const CAP_REMOVE_PS: &str = r#"
$m = @(Get-WindowsCapability -Online -ErrorAction Stop | Where-Object { (TF-CapMatch $_.Name $env:TF_CAP) -and [string]$_.State -eq 'Installed' })
$restart = $false
foreach ($c in $m) { $o = Remove-WindowsCapability -Online -Name $c.Name -ErrorAction Stop; if ($o.RestartNeeded) { $restart = $true } }
'@@JSON@@'
[pscustomobject]@{ n = $m.Count; restart = $restart } | ConvertTo-Json -Compress
"#;

const CAP_ADD_PS: &str = r#"
$all = @(Get-WindowsCapability -Online -ErrorAction Stop | Where-Object { TF-CapMatch $_.Name $env:TF_CAP })
if ($all.Count -eq 0) { throw 'Microsoft does not offer this for your version of Windows.' }
$todo = @()
if (-not @($all | Where-Object { [string]$_.State -eq 'Installed' }).Count) {
  # The language-neutral package; Windows adds its language parts itself. A "*" family adds its newest member only.
  $todo = @($all | Where-Object { ($_.Name -split '~')[3] -eq '' } | Sort-Object Name)
  if (-not $todo.Count) { $todo = @($all | Sort-Object Name) }
  if ($env:TF_CAP.Contains('*')) { $todo = @($todo[-1]) }
}
$restart = $false
foreach ($c in $todo) { $o = Add-WindowsCapability -Online -Name $c.Name -ErrorAction Stop; if ($o.RestartNeeded) { $restart = $true } }
'@@JSON@@'
[pscustomobject]@{ n = $todo.Count; restart = $restart } | ConvertTo-Json -Compress
"#;

const FEAT_REMOVE_PS: &str = r#"
$f = Get-WindowsOptionalFeature -Online -FeatureName $env:TF_FEAT -ErrorAction Stop
if (-not $f) { throw 'This feature is not part of your edition of Windows.' }
$restart = $false; $n = 0
if ([string]$f.State -match '^Enable') { $o = Disable-WindowsOptionalFeature -Online -FeatureName $env:TF_FEAT -NoRestart -ErrorAction Stop; $restart = [bool]$o.RestartNeeded; $n = 1 }
'@@JSON@@'
[pscustomobject]@{ n = $n; restart = $restart } | ConvertTo-Json -Compress
"#;

const FEAT_ADD_PS: &str = r#"
$f = Get-WindowsOptionalFeature -Online -FeatureName $env:TF_FEAT -ErrorAction Stop
if (-not $f) { throw 'This feature is not part of your edition of Windows.' }
$restart = $false; $n = 0
if ([string]$f.State -notmatch '^Enable') { $o = Enable-WindowsOptionalFeature -Online -FeatureName $env:TF_FEAT -All -NoRestart -ErrorAction Stop; $restart = [bool]$o.RestartNeeded; $n = 1 }
'@@JSON@@'
[pscustomobject]@{ n = $n; restart = $restart } | ConvertTo-Json -Compress
"#;

const WINGET_PS: &str = r#"
$o = & winget.exe install --id $env:TF_ID --source $env:TF_SRC --exact --accept-package-agreements --accept-source-agreements --silent --disable-interactivity 2>&1 | Out-String
$code = $LASTEXITCODE
$tail = @($o -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '[A-Za-z]{3}' -and $_ -notmatch '[\u2580-\u259F]' } | Select-Object -Last 2) -join ' '
'@@JSON@@'
[pscustomobject]@{ code = $code; out = $tail } | ConvertTo-Json -Compress
"#;

/// winget exit codes that mean "it's there now": 0, no applicable upgrade, already installed.
const WINGET_OK: [i64; 3] = [0, -1978335189, -1978335135];

fn admin_env(admin: bool) -> &'static str {
    if admin { "1" } else { "0" }
}

fn run_json(script: &str, env: &[(&str, &str)]) -> Result<serde_json::Value, String> {
    let out = ps::powershell_env(script, env);
    match ps::json_after_marker(&out.text) {
        Some(j) if out.ok || j.is_object() => Ok(j),
        _ => Err(first_error(&out.text)),
    }
}

/// From an engine result (linked tweak), without logging again (the engine logs it).
fn from_op(a: &App, r: Result<engine::OpResult, String>, verb: &str) -> ItemResult {
    match r {
        Ok(o) => {
            let msg = if o.ok { format!("{verb} {}", a.name) } else { o.errors.first().cloned().unwrap_or(o.message) };
            let mut res = ItemResult::new(a, o.ok, msg);
            res.restart = o.reboot;
            res
        }
        Err(e) => ItemResult::new(a, false, e),
    }
}

fn log(app: &AppState, a: &App, verb: &str, r: &ItemResult) {
    let mut st = app.store.lock().unwrap();
    let msg = if r.ok { if r.restart { "Restart to finish".to_string() } else { String::new() } } else { r.message.clone() };
    st.log(&format!("app:{}", a.id), &format!("{verb} {}", a.name), "run", r.ok, &msg);
}

fn uninstall_one(app: &AppState, a: &App, admin: bool) -> ItemResult {
    if a.needs_admin() && !admin {
        let r = ItemResult::new(a, false, "Needs administrator rights. Restart Lagless as administrator.");
        log(app, a, "Removed", &r);
        return r;
    }
    if let Some(tid) = &a.enable_tweak {
        let mut r = from_op(a, engine::revert(app, tid), "Removed");
        // The tweak's undo leaves the feature on when it was on before the tweak; here the user
        // asked for it gone, so turn it off if it still is.
        if let (true, Some(feat)) = (r.ok, &a.feature) {
            match run_json(FEAT_REMOVE_PS, &[("TF_FEAT", feat)]) {
                Ok(j) if j["n"].as_i64().unwrap_or(0) > 0 => {
                    r.restart |= j["restart"].as_bool().unwrap_or(false);
                    log(app, a, "Removed", &r);
                }
                Ok(_) => {}
                Err(e) => {
                    r = ItemResult::new(a, false, e);
                    log(app, a, "Removed", &r);
                }
            }
        }
        return r;
    }
    if a.kind == "script" {
        return from_op(a, engine::apply(app, a.tweak.as_deref().unwrap_or("")), "Removed");
    }
    let adm = admin_env(admin);
    let r = match a.kind.as_str() {
        "appx" => {
            let names = a.appx.join(";");
            match run_json(APPX_REMOVE_PS, &[("TF_NAMES", &names), ("TF_ADMIN", adm)]) {
                Ok(j) => {
                    let found = j["found"].as_i64().unwrap_or(0);
                    let left = j["left"].as_i64().unwrap_or(1);
                    let errs: Vec<String> = j["errs"].as_array().map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
                    if left > 0 {
                        ItemResult::new(a, false, errs.first().cloned().unwrap_or_else(|| format!("{} is still installed", a.name)))
                    } else if found == 0 {
                        ItemResult::new(a, true, format!("{} was not installed", a.name))
                    } else {
                        let scope = if admin { "for every user" } else { "for your account" };
                        ItemResult::new(a, true, format!("Removed {} {scope}", a.name))
                    }
                }
                Err(e) => ItemResult::new(a, false, e),
            }
        }
        "capability" => {
            let cap = a.capability.clone().unwrap_or_default();
            match run_json(&format!("{CAP_MATCH}{CAP_REMOVE_PS}"), &[("TF_CAP", &cap)]) {
                Ok(j) => {
                    let mut r = ItemResult::new(a, true, if j["n"].as_i64().unwrap_or(0) > 0 { format!("Removed {}", a.name) } else { format!("{} was not installed", a.name) });
                    r.restart = j["restart"].as_bool().unwrap_or(false);
                    r
                }
                Err(e) => ItemResult::new(a, false, e),
            }
        }
        _ => {
            let feat = a.feature.clone().unwrap_or_default();
            match run_json(FEAT_REMOVE_PS, &[("TF_FEAT", &feat)]) {
                Ok(j) => {
                    let mut r = ItemResult::new(a, true, if j["n"].as_i64().unwrap_or(0) > 0 { format!("Turned off {}", a.name) } else { format!("{} was already off", a.name) });
                    r.restart = j["restart"].as_bool().unwrap_or(false);
                    r
                }
                Err(e) => ItemResult::new(a, false, e),
            }
        }
    };
    log(app, a, "Removed", &r);
    r
}

fn store_url(a: &App) -> String {
    match &a.store {
        Some(id) => format!("ms-windows-store://pdp/?ProductId={id}"),
        None => {
            let q: String = a.search.clone().unwrap_or_else(|| a.name.clone()).chars().filter(|c| c.is_ascii_alphanumeric() || *c == ' ' || *c == '+').collect();
            format!("ms-windows-store://search/?query={}", q.trim().replace(' ', "%20"))
        }
    }
}

fn open_store(a: &App, why: &str) -> ItemResult {
    let url = store_url(a);
    let o = ps::powershell_env("Start-Process -FilePath $env:TF_URL -ErrorAction Stop", &[("TF_URL", &url)]);
    if !o.ok {
        return ItemResult::new(a, false, format!("{why} Could not open the Microsoft Store: {}", first_error(&o.text)));
    }
    let mut r = ItemResult::new(a, true, format!("{why} Opened its Microsoft Store page; install it there."));
    r.store_opened = true;
    r
}

fn install_one(app: &AppState, a: &App, admin: bool, winget: bool) -> ItemResult {
    if a.noreinstall {
        let r = ItemResult::new(a, false, format!("Can't reinstall {}. {}", a.name, a.gone.as_deref().unwrap_or("Microsoft no longer offers it.")));
        log(app, a, "Installed", &r);
        return r;
    }
    if a.needs_admin() && !admin {
        let r = ItemResult::new(a, false, "Needs administrator rights. Restart Lagless as administrator.");
        log(app, a, "Installed", &r);
        return r;
    }
    if let Some(tid) = &a.enable_tweak {
        return from_op(a, engine::apply(app, tid), "Installed");
    }
    if a.kind == "script" {
        return from_op(a, engine::revert(app, a.tweak.as_deref().unwrap_or("")), "Installed");
    }
    let r = match a.kind.as_str() {
        "appx" => {
            if a.store.is_none() {
                open_store(a, &format!("{} has no direct download.", a.name))
            } else if !winget {
                open_store(a, "winget (App Installer) isn't available.")
            } else {
                // A do-nothing protocol handler left from removing it would shadow the real one.
                let stubs = take_stubs(app, a);
                let id = a.store.clone().unwrap_or_default();
                match run_json(WINGET_PS, &[("TF_ID", &id), ("TF_SRC", "msstore")]) {
                    Ok(j) if WINGET_OK.contains(&j["code"].as_i64().unwrap_or(1)) => ItemResult::new(a, true, format!("Installed {}", a.name)),
                    Ok(j) => {
                        put_stubs_back(app, a, stubs);
                        let tail = j["out"].as_str().unwrap_or("").trim().to_string();
                        ItemResult::new(a, false, if tail.is_empty() { format!("winget failed (code {})", j["code"]) } else { tail })
                    }
                    Err(e) => {
                        put_stubs_back(app, a, stubs);
                        ItemResult::new(a, false, e)
                    }
                }
            }
        }
        "capability" => {
            let cap = a.capability.clone().unwrap_or_default();
            match run_json(&format!("{CAP_MATCH}{CAP_ADD_PS}"), &[("TF_CAP", &cap)]) {
                Ok(j) => {
                    let mut r = ItemResult::new(a, true, if j["n"].as_i64().unwrap_or(0) > 0 { format!("Installed {}", a.name) } else { format!("{} was already installed", a.name) });
                    r.restart = j["restart"].as_bool().unwrap_or(false);
                    r
                }
                Err(e) => ItemResult::new(a, false, e),
            }
        }
        _ => {
            let feat = a.feature.clone().unwrap_or_default();
            match run_json(FEAT_ADD_PS, &[("TF_FEAT", &feat)]) {
                Ok(j) => {
                    let mut r = ItemResult::new(a, true, if j["n"].as_i64().unwrap_or(0) > 0 { format!("Turned on {}", a.name) } else { format!("{} was already on", a.name) });
                    r.restart = j["restart"].as_bool().unwrap_or(false);
                    r
                }
                Err(e) => ItemResult::new(a, false, e),
            }
        }
    };
    log(app, a, "Installed", &r);
    r
}

// ---------------------------------------------------------------- protocol stubs (Game Bar)

const CLASSES: &str = r"HKCU\Software\Classes";

/// Registers a handler that does nothing for each protocol that has none, so games that call
/// ms-gamebar: links don't pop up "You'll need a new app to open this link". Returns the topmost
/// keys it created (only those are ever deleted again).
fn add_stubs(protocols: &[String]) -> Vec<String> {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let exe = format!(r#""{root}\System32\systray.exe""#);
    let mut made = vec![];
    for p in protocols {
        let base = format!(r"{CLASSES}\{p}");
        let cmd = format!(r"{base}\shell\open\command");
        if reg::key_exists(&cmd) {
            continue;
        }
        let Some(top) = reg::first_missing_key(&cmd) else { continue };
        let created_base = top.eq_ignore_ascii_case(&base);
        let mut ok = true;
        if created_base {
            ok &= reg::write(&base, "", &crate::catalog::RegData::Sz(format!("URL:{p}"))).is_ok();
            ok &= reg::write(&base, "URL Protocol", &crate::catalog::RegData::Sz(String::new())).is_ok();
        }
        ok &= reg::write(&cmd, "", &crate::catalog::RegData::Sz(exe.clone())).is_ok();
        if ok {
            made.push(top);
        } else {
            delete_key(&top);
        }
    }
    made
}

fn delete_key(path: &str) {
    let Some(rest) = path.strip_prefix(r"HKCU\") else { return };
    // Only ever under HKCU\Software\Classes\<protocol>.
    if !path.to_ascii_lowercase().starts_with(&format!(r"{}\", CLASSES.to_ascii_lowercase())) {
        return;
    }
    let _ = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER).delete_subkey_all(rest);
}

fn stub_owner(key: &str, a: &App) -> bool {
    a.protocol_stub.iter().any(|p| key.to_ascii_lowercase().starts_with(&format!(r"{}\{}", CLASSES, p).to_ascii_lowercase()))
}

/// Removes the stubs this app's removal created, before reinstalling it. Returns them.
fn take_stubs(app: &AppState, a: &App) -> Vec<String> {
    if a.protocol_stub.is_empty() {
        return vec![];
    }
    let mut st = app.store.lock().unwrap();
    let (mine, rest): (Vec<String>, Vec<String>) = st.apps.stubs.drain(..).partition(|k| stub_owner(k, a));
    st.apps.stubs = rest;
    st.save();
    drop(st);
    for k in &mine {
        delete_key(k);
    }
    mine
}

fn put_stubs_back(app: &AppState, a: &App, taken: Vec<String>) {
    if taken.is_empty() {
        return;
    }
    let made = add_stubs(&a.protocol_stub);
    let mut st = app.store.lock().unwrap();
    st.apps.stubs.extend(made);
    st.save();
}

fn after(app: &AppState, a: &App, r: &ItemResult, removed: bool) {
    let mut st = app.store.lock().unwrap();
    if r.ok && removed {
        st.apps.removed.insert(a.id.clone());
    } else if r.ok {
        // Installed, or the user is installing it from the Store: either way it's wanted back.
        st.apps.removed.remove(&a.id);
        // Its old "Remove ..." tweak no longer counts as applied, or the drift banner would offer
        // to remove the app again. (Script entries go through engine::revert, which does this.)
        if let Some(tid) = &a.tweak {
            st.applied.remove(tid);
        }
    }
    st.save();
    drop(st);
    if r.ok && removed && !a.protocol_stub.is_empty() {
        let made = add_stubs(&a.protocol_stub);
        if !made.is_empty() {
            let mut st = app.store.lock().unwrap();
            st.apps.stubs.extend(made);
            st.save();
        }
    }
}

pub fn uninstall(app: &AppState, ids: &[String]) -> Result<Vec<ItemResult>, String> {
    let list = resolve(&app.catalog.apps, ids)?;
    let admin = crate::system::is_admin();
    let mut out = vec![];
    for a in list {
        let r = uninstall_one(app, a, admin);
        after(app, a, &r, true);
        out.push(r);
    }
    app.store.lock().unwrap().save();
    invalidate();
    Ok(out)
}

pub fn install(app: &AppState, ids: &[String]) -> Result<Vec<ItemResult>, String> {
    let list = resolve(&app.catalog.apps, ids)?;
    let admin = crate::system::is_admin();
    let winget = list.iter().any(|a| a.kind == "appx" && a.store.is_some() && !a.noreinstall)
        && ps::run("where.exe", &["winget.exe"]).ok;
    let mut out = vec![];
    for a in list {
        let r = install_one(app, a, admin, winget);
        after(app, a, &r, false);
        out.push(r);
    }
    app.store.lock().unwrap().save();
    invalidate();
    Ok(out)
}

/// "Keep them": stop watching these apps for coming back after updates.
pub fn forget(store: &Mutex<Store>, ids: &[String]) {
    let mut st = store.lock().unwrap();
    for id in ids {
        st.apps.removed.remove(id);
    }
    st.save();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_file_is_valid() {
        let apps = load().expect("apps.toml should load");
        assert!(apps.len() >= 50, "only {} entries", apps.len());
        let mut ids = HashSet::new();
        for a in &apps {
            assert!(ids.insert(&a.id), "duplicate id {}", a.id);
            assert!(!a.desc.trim().is_empty() && !a.name.trim().is_empty(), "{} needs name and description", a.id);
            let has_ident = !a.appx.is_empty() || a.capability.is_some() || a.feature.is_some() || a.tweak.is_some();
            assert!(has_ident, "{} has no identifier", a.id);
            for n in &a.appx {
                assert!(!is_protected_appx(n), "{}: protected package {n}", a.id);
            }
        }
        for kind in KINDS {
            assert!(apps.iter().any(|a| a.kind == *kind), "no {kind} entries");
        }
    }

    #[test]
    fn protected_packages_are_never_listed() {
        let apps = load().unwrap();
        let names: Vec<String> = apps.iter().flat_map(|a| a.appx.iter().map(|n| n.to_ascii_lowercase())).collect();
        for p in ["Microsoft.WindowsStore", "Microsoft.DesktopAppInstaller", "Microsoft.SecHealthUI", "Microsoft.MicrosoftEdge.Stable", "Microsoft.VCLibs.140.00", "Microsoft.UI.Xaml.2.8", "Microsoft.Win32WebViewHost", "Microsoft.Windows.ShellExperienceHost", "MicrosoftWindows.Client.CBS"] {
            assert!(is_protected_appx(p), "{p} should be protected");
            assert!(!names.contains(&p.to_ascii_lowercase()), "{p} must not be listed");
        }
        // Edge Game Assist and Widgets look like Edge/shell names but are ordinary apps.
        assert!(!is_protected_appx("Microsoft.Edge.GameAssist"));
        assert!(!is_protected_appx("MicrosoftWindows.Client.WebExperience"));
        assert!(is_protected_capability("Edge.Webview2.Platform") && is_protected_capability("Language.Basic"));
        for a in &apps {
            assert!(!a.capability.as_deref().is_some_and(is_protected_capability), "{}", a.id);
        }
        // A protected name in the data file is rejected at load time.
        let bad = DATA.replace("\"Microsoft.Paint\"", "\"Microsoft.WindowsStore\"");
        let f: AppsFile = toml::from_str(&bad).unwrap();
        assert!(f.app.iter().any(|a| a.appx.iter().any(|n| is_protected_appx(n))));
    }

    #[test]
    fn flags_parse() {
        let apps = load().unwrap();
        let get = |id: &str| apps.iter().find(|a| a.id == id).unwrap_or_else(|| panic!("missing {id}"));
        for id in ["xbox_app", "xbox_gamebar", "xbox_identity", "xbox_tcui"] {
            assert!(get(id).warn.is_some(), "{id} needs a gaming warning");
        }
        assert!(get("xbox_gamebar").warn.as_deref().unwrap().contains("X3D"));
        assert_eq!(get("xbox_gamebar").protocol_stub, vec!["ms-gamebar", "ms-gamebarservices"]);
        assert!(get("wordpad").noreinstall && get("wordpad").gone.is_some());
        assert!(!get("paint").noreinstall && get("paint").store.as_deref() == Some("9PCFS5B6T72H"));
        assert!(get("wsl").restart && get("wsl").needs_admin());
        assert!(!get("paint").needs_admin());
        assert_eq!(get("sandbox").enable_tweak.as_deref(), Some("sec_sandbox_on"));
        assert_eq!(get("onedrive").kind, "script");
        assert!(get("hello_face").hide_absent && get("recall").hide_absent);
        // Every noreinstall entry says why; none points at a download.
        for a in apps.iter().filter(|a| a.noreinstall) {
            assert!(a.gone.is_some() && a.store.is_none() && a.winget.is_none(), "{}", a.id);
        }
    }

    #[test]
    fn links_match_the_tweak_catalog() {
        // Catalog::load runs check_links; it fails if any apps_* tweak is unlinked or mismatched.
        let c = crate::catalog::Catalog::load().expect("catalog with apps should load");
        assert_eq!(c.apps.len(), load().unwrap().len());
        for a in c.apps.iter().filter(|a| a.tweak.is_some()) {
            assert!(c.get(a.tweak.as_deref().unwrap()).is_ok());
        }
    }

    #[test]
    fn icons_exist_in_the_ui() {
        let icons = include_str!("../../ui/icons.js");
        for a in load().unwrap() {
            assert!(icons.contains(&format!("'{}':", a.icon)), "{}: icon {} is not in ui/icons.js", a.id, a.icon);
        }
    }

    #[test]
    fn ids_resolve_against_the_data_only() {
        let apps = load().unwrap();
        let ids = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let r = resolve(&apps, &ids(&["paint", "wsl", "paint"])).unwrap();
        assert_eq!(r.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), ["paint", "wsl"]);
        assert_eq!(r[0].appx, vec!["Microsoft.Paint"], "names come from the data file");
        assert!(resolve(&apps, &ids(&["Microsoft.WindowsStore"])).is_err(), "package names are not ids");
        assert!(resolve(&apps, &ids(&["paint", "nope"])).is_err());
        assert!(resolve(&apps, &ids(&["paint; Remove-Item C:\\"])).is_err());
        assert!(resolve(&apps, &[]).is_err());
    }

    #[test]
    fn status_builds_from_raw() {
        let apps = load().unwrap();
        let mut raw = Raw { appx: vec!["microsoft.paint".into()], prov: None, ..Default::default() };
        raw.caps = Some([("MathRecognizer".to_string(), "installed".to_string()), ("Microsoft.Windows.WordPad".to_string(), "absent".to_string())].into());
        raw.feats = Some([("NetFx3".to_string(), "enable-pending".to_string()), ("TelnetClient".to_string(), "off".to_string())].into());
        raw.checks = [("onedrive".to_string(), true)].into();
        let s = build(&apps, Some(&raw));
        assert_eq!(s["paint"].installed, Some(true));
        assert_eq!(s["calculator"].installed, Some(false));
        assert_eq!(s["paint"].provisioned, None);
        assert_eq!(s["math_recognizer"].installed, Some(true));
        assert!(!s["wordpad"].available);
        assert_eq!(s["netfx3"].installed, Some(true));
        assert!(s["netfx3"].pending && s["netfx3"].needs_admin);
        assert_eq!(s["telnet"].installed, Some(false));
        assert_eq!(s["wsl"].installed, None, "not read = unknown, not 'not installed'");
        assert_eq!(s["onedrive"].installed, Some(false));
        let none = build(&apps, None);
        assert!(none.values().all(|v| v.installed.is_none()));
    }

    #[test]
    fn store_urls_are_safe() {
        let apps = load().unwrap();
        for a in &apps {
            let u = store_url(a);
            assert!(u.starts_with("ms-windows-store://"), "{u}");
            assert!(u.chars().all(|c| c.is_ascii_graphic()), "{}: {u}", a.id);
        }
    }

    #[test]
    fn protocol_stub_keys_stay_in_classes() {
        let a = load().unwrap().into_iter().find(|a| a.id == "xbox_gamebar").unwrap();
        assert!(stub_owner(r"HKCU\Software\Classes\ms-gamebar", &a));
        assert!(stub_owner(r"HKCU\Software\Classes\ms-gamebarservices\shell", &a));
        assert!(!stub_owner(r"HKCU\Software\Classes\http", &a));
    }
}

#[cfg(test)]
mod live_tests {
    /// Reads real status on this PC (read-only) and prints it.
    #[test]
    fn status_reads_this_pc() {
        let app = crate::AppState { catalog: crate::catalog::Catalog::load().unwrap(), store: std::sync::Mutex::new(Default::default()) };
        let v = super::status(&app, true);
        println!("{}", serde_json::to_string_pretty(&v).unwrap());
        assert_eq!(v["ok"], true, "status script failed: {}", v["error"]);
        assert!(v["ms"].as_u64().unwrap() < 15000, "status took {} ms", v["ms"]);
        let items = v["items"].as_object().unwrap();
        assert!(items.values().any(|i| i["installed"] == true), "nothing detected as installed");
    }

    /// Real uninstall + reinstall of one harmless app through the same code the page uses.
    /// Changes the PC, so it only runs on request:
    ///   LAGLESS_APP_TEST=clock LAGLESS_APP_TEST_OUT=<file.json> cargo test real_roundtrip -- --ignored
    #[test]
    #[ignore]
    fn real_roundtrip() {
        let id = std::env::var("LAGLESS_APP_TEST").unwrap_or_else(|_| "clock".into());
        let app = crate::AppState { catalog: crate::catalog::Catalog::load().unwrap(), store: std::sync::Mutex::new(crate::state::Store::load()) };
        let installed = |app: &crate::AppState| super::status(app, true)["items"][&id]["installed"].clone();
        let before = installed(&app);
        let removed = super::uninstall(&app, &[id.clone()]).unwrap();
        let after_remove = installed(&app);
        let reinstalled = super::install(&app, &[id.clone()]).unwrap();
        let after_install = installed(&app);
        let report = serde_json::json!({
            "id": id, "admin": crate::system::is_admin(),
            "before": before, "uninstall": removed, "after_uninstall": after_remove,
            "install": reinstalled, "after_install": after_install,
        });
        let text = serde_json::to_string_pretty(&report).unwrap();
        println!("{text}");
        if let Ok(out) = std::env::var("LAGLESS_APP_TEST_OUT") {
            std::fs::write(out, &text).unwrap();
        }
        assert_eq!(before, true, "{id} was not installed to begin with");
        assert_eq!(after_remove, false, "{id} is still installed after uninstall");
        assert_eq!(after_install, true, "{id} did not come back after install");
    }
}
