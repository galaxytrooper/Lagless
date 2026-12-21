//! Persistent state: original values captured before any change, which tweaks Lagless
//! applied, and an activity history. Stored as JSON in %LOCALAPPDATA%\Lagless.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Backup {
    /// Registry value as it was before the first change. `created_key` is the topmost key the
    /// change had to create, pruned again on revert if it ends up empty.
    Reg { existed: bool, vtype: u32, data: Vec<u8>, created_key: Option<String> },
    /// BCD element value before the change (None = element was not set).
    Bcd { value: Option<String> },
}

/// What a per-game switch replaced, so turning it off puts back exactly that.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GameBackup {
    /// A whole registry value, byte for byte (high CPU priority).
    Value { existed: bool, vtype: u32, data: Vec<u8>, created_key: Option<String> },
    /// One `GpuPreference=` style setting inside a shared string (None = it wasn't set).
    Token { value: Option<String>, created_key: Option<String> },
}

/// A game the user added by hand.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct AddedGame {
    pub id: String,
    pub name: String,
    pub exe: String,
}

/// Per-game profiles on the Games page.
#[derive(Serialize, Deserialize, Default)]
pub struct Games {
    #[serde(default)]
    pub added: Vec<AddedGame>,
    /// The .exe the user picked for a found game (game id -> path).
    #[serde(default)]
    pub exe: BTreeMap<String, String>,
    /// Keyed "cpu|<exe name>", "gpu|<exe path>", "fso|<exe path>" (lowercase).
    #[serde(default)]
    pub backups: BTreeMap<String, GameBackup>,
}

/// Software & Apps page: what the user removed there (to notice Windows putting it back) and the
/// protocol handler keys Lagless created after removing an app (deleted again on reinstall).
#[derive(Serialize, Deserialize, Default)]
pub struct AppsState {
    #[serde(default)]
    pub removed: BTreeSet<String>,
    #[serde(default)]
    pub stubs: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct HistoryEntry {
    pub t: u64,
    pub id: String,
    pub name: String,
    pub op: String,
    pub ok: bool,
    pub msg: String,
    /// Session: when the Lagless process that made this change started (0 = logged before sessions).
    #[serde(default)]
    pub s: u64,
}

#[derive(Serialize, Deserialize, Default)]
pub struct Store {
    #[serde(default)]
    pub backups: BTreeMap<String, Backup>,
    #[serde(default)]
    pub applied: BTreeSet<String>,
    #[serde(default)]
    pub history: Vec<HistoryEntry>,
    /// Windows build + UBR seen at the last launch ("26100.4652"), to tell Windows Update drift apart.
    #[serde(default)]
    pub build: String,
    /// Tweaks the user last dismissed in the "turned off outside Lagless" banner.
    #[serde(default)]
    pub drift_dismissed: BTreeSet<String>,
    /// Added games, chosen exes and per-game switch backups.
    #[serde(default)]
    pub games: Games,
    /// Apps removed on the Software & Apps page.
    #[serde(default)]
    pub apps: AppsState,
    /// The build changed between the last launch and this one (not saved).
    #[serde(skip)]
    pub build_changed: bool,
    #[serde(skip)]
    path: PathBuf,
}

pub fn state_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    #[allow(unused_variables)]
    let dir = base.join("Lagless");
    // Unit tests never touch the real backups or sign-in.
    #[cfg(test)]
    let dir = std::env::temp_dir().join(format!("lagless-test-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// This process's start time, which marks every history entry it logs as one session.
pub fn session() -> u64 {
    static SESSION: OnceLock<u64> = OnceLock::new();
    *SESSION.get_or_init(now)
}

/// Windows build and update revision, e.g. "26100.4652" (empty if it can't be read).
pub fn windows_build() -> String {
    const NT: &str = r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    match (crate::reg::read_sz(NT, "CurrentBuild"), crate::reg::read_dword(NT, "UBR")) {
        (Some(b), Some(u)) => format!("{}.{u}", b.trim()),
        (Some(b), None) => b.trim().to_string(),
        _ => String::new(),
    }
}

impl Store {
    pub fn load() -> Store {
        let path = state_dir().join("state.json");
        let mut s: Store = std::fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        s.path = path;
        s
    }

    pub fn save(&self) {
        if let Ok(text) = serde_json::to_string_pretty(self) {
            let tmp = self.path.with_extension("json.tmp");
            if std::fs::write(&tmp, text).is_ok() {
                let _ = std::fs::rename(&tmp, &self.path);
            }
        }
    }

    /// Remembers this launch's Windows build. A different build than last time means Windows
    /// updated in between, so tweaks found switched off were most likely reset by the update.
    pub fn record_build(&mut self, build: String) {
        if build.is_empty() {
            return;
        }
        self.build_changed = !self.build.is_empty() && self.build != build;
        if self.build != build {
            self.build = build;
            self.save();
        }
    }

    /// 2.0.x applied "Optimizations for windowed games" by overwriting the whole
    /// DirectXUserGlobalSettings string and backing that value up here. 2.1 makes it a script that
    /// backs up only its own token in `dx_SwapEffectUpgradeEnable.json`, so revert would never read
    /// the old backup. Move it into that file (its token as `v`, the other tokens as `rest`, which
    /// the undo puts back) and drop it from the store.
    pub fn migrate_dx_backup(&mut self, dir: &std::path::Path) {
        const KEY: &str = r"reg:hkcu\software\microsoft\directx\usergpupreferences|directxuserglobalsettings";
        const TOKEN: &str = "SwapEffectUpgradeEnable";
        let Some(Backup::Reg { existed, data, .. }) = self.backups.get(KEY).cloned() else { return };
        let old = if existed {
            let words: Vec<u16> = data.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
            String::from_utf16_lossy(&words).trim_end_matches('\0').to_string()
        } else {
            String::new()
        };
        let (mut v, mut rest) = (None, Vec::new());
        for p in old.split(';').map(str::trim).filter(|p| !p.is_empty()) {
            match p.split_once('=') {
                Some((k, val)) if k.trim().eq_ignore_ascii_case(TOKEN) => {
                    v.get_or_insert_with(|| val.trim().to_string());
                }
                _ => rest.push(p.to_string()),
            }
        }
        let f = dir.join(format!("dx_{TOKEN}.json"));
        // A 2.1 backup already there knows the token's value; it only lacks the wiped tokens.
        let mut obj = std::fs::read_to_string(&f)
            .ok()
            .and_then(|t| serde_json::from_str::<serde_json::Value>(t.trim_start_matches('\u{feff}')).ok())
            .filter(|j| j.is_object())
            .unwrap_or_else(|| serde_json::json!({ "v": v }));
        obj["rest"] = serde_json::json!(rest);
        if std::fs::write(&f, obj.to_string()).is_ok() {
            self.backups.remove(KEY);
            self.save();
        }
    }

    pub fn log(&mut self, id: &str, name: &str, op: &str, ok: bool, msg: &str) {
        self.history.push(HistoryEntry {
            s: session(),
            t: now(),
            id: id.into(),
            name: name.into(),
            op: op.into(),
            ok,
            msg: msg.chars().take(400).collect(),
        });
        let n = self.history.len();
        if n > 400 {
            self.history.drain(0..n - 400);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_state_files_still_load() {
        let old = r#"{"backups":{},"applied":["a"],"history":[{"t":5,"id":"a","name":"A","op":"apply","ok":true,"msg":""}]}"#;
        let s: Store = serde_json::from_str(old).unwrap();
        assert_eq!(s.history[0].s, 0);
        assert!(s.build.is_empty() && s.drift_dismissed.is_empty());
        assert!(s.games.added.is_empty() && s.games.backups.is_empty());
        assert!(s.apps.removed.is_empty() && s.apps.stubs.is_empty());
    }

    #[test]
    fn log_marks_the_session() {
        let mut s = Store::default();
        s.log("a", "A", "apply", true, "");
        s.log("b", "B", "revert", true, "");
        assert!(s.history[0].s > 0);
        assert_eq!(s.history[0].s, s.history[1].s);
        assert_eq!(s.history[0].s, session());
    }

    #[test]
    fn old_dx_backup_moves_to_the_token_file() {
        let dir = state_dir().join("dx-migrate");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut s = Store { path: dir.join("state.json"), ..Default::default() };
        let old = "VRROptimizeEnable=1;SwapEffectUpgradeEnable=0;AutoHDREnable=2097;\0";
        let data: Vec<u8> = old.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
        let key = r"reg:hkcu\software\microsoft\directx\usergpupreferences|directxuserglobalsettings";
        s.backups.insert(key.into(), Backup::Reg { existed: true, vtype: 1, data, created_key: None });
        s.backups.insert("bcd:x".into(), Backup::Bcd { value: None });
        s.migrate_dx_backup(&dir);
        assert!(!s.backups.contains_key(key) && s.backups.len() == 1);
        let text = std::fs::read_to_string(dir.join("dx_SwapEffectUpgradeEnable.json")).unwrap();
        let j: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(j, serde_json::json!({ "v": "0", "rest": ["VRROptimizeEnable=1", "AutoHDREnable=2097"] }));
        s.migrate_dx_backup(&dir); // nothing left to move
        assert_eq!(s.backups.len(), 1);
    }

    #[test]
    fn build_change_is_detected() {
        let mut s = Store { path: state_dir().join("build-test.json"), ..Default::default() };
        s.record_build("26100.1".into());
        assert!(!s.build_changed, "first launch is not a change");
        s.record_build("26100.1".into());
        assert!(!s.build_changed);
        s.record_build("26100.2".into());
        assert!(s.build_changed);
        assert_eq!(s.build, "26100.2");
        let b = windows_build();
        assert!(b.contains('.'), "build + UBR: {b}");
    }
}
