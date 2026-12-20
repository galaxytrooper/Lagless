//! Persistent state: original values captured before any change, which tweaks Lagless
//! applied, and an activity history. Stored as JSON in %LOCALAPPDATA%\Lagless.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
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

#[derive(Serialize, Deserialize, Clone)]
pub struct HistoryEntry {
    pub t: u64,
    pub id: String,
    pub name: String,
    pub op: String,
    pub ok: bool,
    pub msg: String,
}

#[derive(Serialize, Deserialize, Default)]
pub struct Store {
    #[serde(default)]
    pub backups: BTreeMap<String, Backup>,
    #[serde(default)]
    pub applied: BTreeSet<String>,
    #[serde(default)]
    pub history: Vec<HistoryEntry>,
    #[serde(skip)]
    path: PathBuf,
}

pub fn state_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let dir = base.join("Lagless");
    if !dir.join("state.json").exists() {
        // Carry backups over from the app's previous name so earlier changes stay revertible.
        let old = base.join("TweakForge");
        if old.join("state.json").exists() {
            let _ = std::fs::create_dir_all(&dir);
            if let Ok(entries) = std::fs::read_dir(&old) {
                for e in entries.flatten() {
                    if e.path().is_file() {
                        let _ = std::fs::copy(e.path(), dir.join(e.file_name()));
                    }
                }
            }
        }
    }
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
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

    pub fn log(&mut self, id: &str, name: &str, op: &str, ok: bool, msg: &str) {
        self.history.push(HistoryEntry {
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
