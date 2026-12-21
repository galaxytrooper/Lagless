//! Tweak catalog: data-driven definitions loaded from the embedded TOML files in `catalog/`.
//!
//! Each tweak is a list of declarative actions (registry values, services, BCD entries, Appx
//! packages) plus optional PowerShell for things the registry cannot express. Declarative
//! actions are backed up automatically before they change anything, so every toggle can be
//! reverted to the exact value the machine had before.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

const FILES: &[(&str, &str)] = &[
    ("layout.toml", include_str!("../catalog/layout.toml")),
    ("performance.toml", include_str!("../catalog/performance.toml")),
    ("hardware.toml", include_str!("../catalog/hardware.toml")),
    ("gaming.toml", include_str!("../catalog/gaming.toml")),
    ("network.toml", include_str!("../catalog/network.toml")),
    ("privacy.toml", include_str!("../catalog/privacy.toml")),
    ("security.toml", include_str!("../catalog/security.toml")),
    ("debloat.toml", include_str!("../catalog/debloat.toml")),
    ("system.toml", include_str!("../catalog/system.toml")),
    ("maintenance.toml", include_str!("../catalog/maintenance.toml")),
    ("extras.toml", include_str!("../catalog/extras.toml")),
    ("levels.toml", include_str!("../catalog/levels.toml")),
];

/// Hardware a tweak can depend on (`needs = [...]`). The UI greys out tweaks whose needs this PC
/// doesn't meet; `system::pc_traits` reports one true/false/unknown value per entry.
pub const NEEDS: &[&str] = &[
    "nvidia",
    "amd-gpu",
    "hybrid-gpu",
    "amd-cpu",
    "laptop",
    "touchpad",
    "pro-edition",
    "wifi",
    "bluetooth",
];

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct CatalogFile {
    #[serde(default)]
    group: Vec<NavGroup>,
    #[serde(default)]
    category: Vec<Category>,
    #[serde(default)]
    preset: Vec<Preset>,
    #[serde(default)]
    level: Vec<Level>,
    #[serde(default)]
    tweak: Vec<TweakSpec>,
}

/// An FPS boost level. Levels are cumulative: applying level 3 also applies levels 1 and 2.
#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Level {
    pub id: String,
    pub name: String,
    /// cyan (Essential) | violet (Performance)
    pub tone: String,
    pub tagline: String,
    pub blurb: String,
    /// What you give up at this level (shown before applying).
    #[serde(default)]
    pub lose: Vec<String>,
    /// Tweaks this level adds on top of the previous ones.
    pub ids: Vec<String>,
    /// Filled in at load time: this level plus every level below it.
    #[serde(default)]
    pub members: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct NavGroup {
    pub id: String,
    pub name: String,
    pub categories: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Category {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub blurb: String,
    /// Special views rendered by the UI instead of a plain tweak list ("bios").
    #[serde(default)]
    pub view: Option<String>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Preset {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub blurb: String,
    /// Tweaks carrying any of these tags are included ("recommended" matches recommended tweaks).
    #[serde(default)]
    pub tags: Vec<String>,
    /// Explicit tweak ids.
    #[serde(default)]
    pub ids: Vec<String>,
    /// Filled in at load time.
    #[serde(default)]
    pub members: Vec<String>,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct TweakSpec {
    id: String,
    cat: String,
    #[serde(default)]
    also: Vec<String>,
    name: String,
    desc: String,
    #[serde(default = "default_risk")]
    risk: String,
    #[serde(default)]
    reboot: bool,
    #[serde(default)]
    recommended: bool,
    #[serde(default = "default_kind")]
    kind: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    warn: Option<String>,
    /// Hardware this tweak only makes sense on (see `NEEDS`).
    #[serde(default)]
    needs: Vec<String>,
    #[serde(default, rename = "do")]
    actions: Vec<ActionSpec>,
    #[serde(default)]
    script: Option<String>,
    #[serde(default)]
    undo: Option<String>,
    #[serde(default)]
    check: Option<String>,
    /// Store search text used to reinstall a removed app.
    #[serde(default)]
    store: Option<String>,
}

fn default_risk() -> String {
    "safe".into()
}
fn default_kind() -> String {
    "toggle".into()
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct ActionSpec {
    reg: Option<String>,
    name: Option<String>,
    dword: Option<i64>,
    qword: Option<i64>,
    sz: Option<String>,
    binary: Option<String>,
    #[serde(default)]
    delete: bool,
    def: Option<toml::Value>,
    service: Option<String>,
    start: Option<String>,
    restore: Option<String>,
    bcd: Option<String>,
    value: Option<String>,
    appx: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum RegData {
    Dword(u32),
    Qword(u64),
    Sz(String),
    Binary(Vec<u8>),
}

impl RegData {
    pub fn display(&self) -> String {
        match self {
            RegData::Dword(v) => format!("{v} (DWORD)"),
            RegData::Qword(v) => format!("{v} (QWORD)"),
            RegData::Sz(s) => format!("\"{s}\""),
            RegData::Binary(b) => {
                let hex: Vec<String> = b.iter().map(|x| format!("{x:02X}")).collect();
                format!("{} (BINARY)", hex.join(" "))
            }
        }
    }
}

#[derive(Clone, Debug)]
pub enum Action {
    Reg { path: String, name: String, data: RegData, def: Option<RegData> },
    RegDel { path: String, name: String },
    Service { name: String, start: u32, restore: u32 },
    Bcd { name: String, value: String },
    Appx { names: Vec<String> },
}

impl Action {
    pub fn describe(&self) -> String {
        match self {
            Action::Reg { path, name, data, .. } => {
                let n = if name.is_empty() { "(Default)" } else { name };
                format!("{path} → {n} = {}", data.display())
            }
            Action::RegDel { path, name } => format!("{path} → delete {name}"),
            Action::Service { name, start, .. } => {
                format!("Service {name} → {}", start_name(*start))
            }
            Action::Bcd { name, value } => format!("bcdedit /set {{current}} {name} {value}"),
            Action::Appx { names } => format!("Remove Appx package {}", names.join(", ")),
        }
    }
}

pub fn start_name(v: u32) -> &'static str {
    match v {
        0 => "Boot",
        1 => "System",
        2 => "Automatic",
        3 => "Manual",
        4 => "Disabled",
        _ => "Unknown",
    }
}

fn parse_start(s: &str) -> Option<u32> {
    match s.to_ascii_lowercase().as_str() {
        "auto" | "automatic" => Some(2),
        "manual" => Some(3),
        "disabled" => Some(4),
        _ => None,
    }
}

#[derive(Clone, Debug)]
pub struct Tweak {
    pub id: String,
    pub cat: String,
    pub also: Vec<String>,
    pub name: String,
    pub desc: String,
    pub risk: String,
    pub reboot: bool,
    pub recommended: bool,
    pub kind: String,
    pub tags: Vec<String>,
    pub warn: Option<String>,
    pub needs: Vec<String>,
    pub actions: Vec<Action>,
    pub script: Option<String>,
    pub undo: Option<String>,
    pub check: Option<String>,
}

impl Tweak {
    pub fn is_toggle(&self) -> bool {
        self.kind == "toggle"
    }
}

/// What the UI needs to render a tweak.
#[derive(Serialize, Clone)]
pub struct UiTweak {
    pub id: String,
    pub cat: String,
    pub also: Vec<String>,
    pub name: String,
    pub desc: String,
    pub risk: String,
    pub reboot: bool,
    pub recommended: bool,
    pub kind: String,
    pub tags: Vec<String>,
    pub warn: Option<String>,
    pub needs: Vec<String>,
    pub details: Vec<String>,
    pub script: Option<String>,
    pub undo: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct UiCatalog {
    pub groups: Vec<NavGroup>,
    pub categories: Vec<Category>,
    pub presets: Vec<Preset>,
    pub levels: Vec<Level>,
    pub tweaks: Vec<UiTweak>,
    /// Software & Apps page entries.
    pub apps: Vec<crate::apps::App>,
}

pub struct Catalog {
    pub groups: Vec<NavGroup>,
    pub categories: Vec<Category>,
    pub presets: Vec<Preset>,
    pub levels: Vec<Level>,
    pub tweaks: Vec<Tweak>,
    pub apps: Vec<crate::apps::App>,
    index: HashMap<String, usize>,
}

fn hex_bytes(s: &str) -> Result<Vec<u8>, String> {
    let clean: String = s.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    if clean.len() % 2 != 0 {
        return Err(format!("odd-length hex string '{s}'"));
    }
    (0..clean.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&clean[i..i + 2], 16).map_err(|e| e.to_string()))
        .collect()
}

fn toml_to_regdata(v: &toml::Value, like: &RegData) -> Result<RegData, String> {
    Ok(match (like, v) {
        (RegData::Dword(_), toml::Value::Integer(i)) => RegData::Dword(*i as u32),
        (RegData::Qword(_), toml::Value::Integer(i)) => RegData::Qword(*i as u64),
        (RegData::Sz(_), toml::Value::String(s)) => RegData::Sz(s.clone()),
        (RegData::Binary(_), toml::Value::String(s)) => RegData::Binary(hex_bytes(s)?),
        _ => return Err("'def' type does not match the value type".into()),
    })
}

fn convert_action(a: &ActionSpec, tweak: &str) -> Result<Action, String> {
    let kinds = [a.reg.is_some(), a.service.is_some(), a.bcd.is_some(), a.appx.is_some()];
    if kinds.iter().filter(|k| **k).count() != 1 {
        return Err(format!("{tweak}: each action needs exactly one of reg/service/bcd/appx"));
    }
    if let Some(path) = &a.reg {
        let name = a.name.clone().ok_or(format!("{tweak}: reg action needs 'name'"))?;
        if a.delete {
            return Ok(Action::RegDel { path: path.clone(), name });
        }
        let mut datas = vec![];
        if let Some(v) = a.dword {
            datas.push(RegData::Dword(v as u32));
        }
        if let Some(v) = a.qword {
            datas.push(RegData::Qword(v as u64));
        }
        if let Some(v) = &a.sz {
            datas.push(RegData::Sz(v.clone()));
        }
        if let Some(v) = &a.binary {
            datas.push(RegData::Binary(hex_bytes(v).map_err(|e| format!("{tweak}: {e}"))?));
        }
        if datas.len() != 1 {
            return Err(format!("{tweak}: reg action {path}\\{name} needs exactly one value"));
        }
        let data = datas.remove(0);
        let def = match &a.def {
            Some(v) => Some(toml_to_regdata(v, &data).map_err(|e| format!("{tweak}: {e}"))?),
            None => None,
        };
        let hive = path.split('\\').next().unwrap_or("").to_ascii_uppercase();
        if !["HKLM", "HKCU", "HKU", "HKCR"].contains(&hive.as_str()) {
            return Err(format!("{tweak}: unknown hive in {path}"));
        }
        return Ok(Action::Reg { path: path.clone(), name, data, def });
    }
    if let Some(name) = &a.service {
        let start = parse_start(a.start.as_deref().unwrap_or("disabled"))
            .ok_or(format!("{tweak}: bad service start"))?;
        let restore = parse_start(a.restore.as_deref().unwrap_or("manual"))
            .ok_or(format!("{tweak}: bad service restore"))?;
        return Ok(Action::Service { name: name.clone(), start, restore });
    }
    if let Some(name) = &a.bcd {
        let value = a.value.clone().ok_or(format!("{tweak}: bcd action needs 'value'"))?;
        return Ok(Action::Bcd { name: name.clone(), value });
    }
    let names = a.appx.clone().unwrap_or_default();
    if names.is_empty() {
        return Err(format!("{tweak}: empty appx list"));
    }
    Ok(Action::Appx { names })
}

impl Catalog {
    pub fn load() -> Result<Catalog, String> {
        let mut groups = vec![];
        let mut categories = vec![];
        let mut presets = vec![];
        let mut levels: Vec<Level> = vec![];
        let mut specs = vec![];
        for (name, text) in FILES {
            let f: CatalogFile = toml::from_str(text).map_err(|e| format!("{name}: {e}"))?;
            groups.extend(f.group);
            categories.extend(f.category);
            presets.extend(f.preset);
            levels.extend(f.level);
            specs.extend(f.tweak);
        }

        let cat_ids: HashSet<String> = categories.iter().map(|c| c.id.clone()).collect();
        let mut tweaks = vec![];
        let mut index = HashMap::new();
        for s in specs {
            if index.contains_key(&s.id) {
                return Err(format!("duplicate tweak id {}", s.id));
            }
            for c in std::iter::once(&s.cat).chain(s.also.iter()) {
                if !cat_ids.contains(c) {
                    return Err(format!("{}: unknown category {c}", s.id));
                }
            }
            if !["safe", "moderate", "advanced"].contains(&s.risk.as_str()) {
                return Err(format!("{}: bad risk {}", s.id, s.risk));
            }
            if !["toggle", "action", "info"].contains(&s.kind.as_str()) {
                return Err(format!("{}: bad kind {}", s.id, s.kind));
            }
            if let Some(n) = s.needs.iter().find(|n| !NEEDS.contains(&n.as_str())) {
                return Err(format!("{}: unknown need {n}", s.id));
            }
            let mut actions = vec![];
            for a in &s.actions {
                actions.push(convert_action(a, &s.id)?);
            }
            if s.kind == "toggle" && actions.is_empty() && s.script.is_none() {
                return Err(format!("{}: toggle without actions or script", s.id));
            }
            if s.kind == "toggle" && s.script.is_some() && s.undo.is_none() {
                return Err(format!("{}: scripted toggle needs 'undo'", s.id));
            }
            let mut undo = s.undo.clone();
            if undo.is_none() && actions.iter().any(|a| matches!(a, Action::Appx { .. })) {
                let q = s.store.clone().unwrap_or_else(|| s.name.replace("Remove ", ""));
                let q = q.replace(' ', "%20").replace('\'', "");
                undo = Some(format!("Start-Process 'ms-windows-store://search/?query={q}'\n'Opened Microsoft Store so you can reinstall it.'"));
            }
            index.insert(s.id.clone(), tweaks.len());
            tweaks.push(Tweak {
                id: s.id,
                cat: s.cat,
                also: s.also,
                name: s.name,
                desc: s.desc,
                risk: s.risk,
                reboot: s.reboot,
                recommended: s.recommended,
                kind: s.kind,
                tags: s.tags,
                warn: s.warn,
                needs: s.needs,
                actions,
                script: s.script,
                undo,
                check: s.check,
            });
        }

        for g in &groups {
            for c in &g.categories {
                if !cat_ids.contains(c) {
                    return Err(format!("group {}: unknown category {c}", g.id));
                }
            }
        }
        for p in presets.iter_mut() {
            let mut members: Vec<String> = vec![];
            for t in &tweaks {
                if !t.is_toggle() {
                    continue;
                }
                let tagged = p.tags.iter().any(|tag| {
                    (tag == "recommended" && t.recommended) || t.tags.iter().any(|x| x == tag)
                });
                if tagged && !members.contains(&t.id) {
                    members.push(t.id.clone());
                }
            }
            for id in &p.ids {
                let i = index.get(id).ok_or(format!("preset {}: unknown tweak {id}", p.id))?;
                if !tweaks[*i].is_toggle() {
                    return Err(format!("preset {}: {id} is not a toggle", p.id));
                }
                if !members.contains(id) {
                    members.push(id.clone());
                }
            }
            p.members = members;
        }

        let mut seen: Vec<String> = vec![];
        for l in levels.iter_mut() {
            if !["cyan", "violet"].contains(&l.tone.as_str()) {
                return Err(format!("level {}: bad tone {}", l.id, l.tone));
            }
            for id in &l.ids {
                let i = index.get(id).ok_or(format!("level {}: unknown tweak {id}", l.id))?;
                let t = &tweaks[*i];
                if !t.is_toggle() {
                    return Err(format!("level {}: {id} is not a toggle", l.id));
                }
                if t.risk == "advanced" || t.warn.is_some() {
                    return Err(format!("level {}: {id} is advanced and can't be part of a level", l.id));
                }
                if seen.contains(id) {
                    return Err(format!("level {}: {id} is already in a lower level", l.id));
                }
                seen.push(id.clone());
            }
            l.members = seen.clone();
        }

        let apps = crate::apps::load()?;
        crate::apps::check_links(&apps, &tweaks)?;

        Ok(Catalog { groups, categories, presets, levels, tweaks, apps, index })
    }

    pub fn get(&self, id: &str) -> Result<&Tweak, String> {
        self.index
            .get(id)
            .map(|i| &self.tweaks[*i])
            .ok_or_else(|| format!("Unknown tweak '{id}'"))
    }

    pub fn to_ui(&self) -> UiCatalog {
        UiCatalog {
            groups: self.groups.clone(),
            categories: self.categories.clone(),
            presets: self.presets.clone(),
            levels: self.levels.clone(),
            tweaks: self
                .tweaks
                .iter()
                .map(|t| UiTweak {
                    id: t.id.clone(),
                    cat: t.cat.clone(),
                    also: t.also.clone(),
                    name: t.name.clone(),
                    desc: t.desc.clone(),
                    risk: t.risk.clone(),
                    reboot: t.reboot,
                    recommended: t.recommended,
                    kind: t.kind.clone(),
                    tags: t.tags.clone(),
                    warn: t.warn.clone(),
                    needs: t.needs.clone(),
                    details: t.actions.iter().map(|a| a.describe()).collect(),
                    script: t.script.as_ref().map(|s| s.trim().to_string()),
                    undo: t.undo.as_ref().map(|s| s.trim().to_string()),
                })
                .collect(),
            apps: self.apps.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_loads_and_validates() {
        let c = Catalog::load().expect("catalog should load");
        assert!(c.tweaks.len() > 150, "only {} tweaks", c.tweaks.len());
        for cat in &c.categories {
            let n = c.tweaks.iter().filter(|t| t.cat == cat.id || t.also.contains(&cat.id)).count();
            assert!(n > 0 || cat.view.is_some(), "category {} is empty", cat.id);
        }
        for p in &c.presets {
            assert!(!p.members.is_empty(), "preset {} is empty", p.id);
        }
        assert_eq!(c.levels.len(), 2, "expected two FPS levels");
        assert!(c.levels.iter().all(|l| !l.lose.is_empty()), "every level must list its trade-offs");
        for w in c.levels.windows(2) {
            assert!(w[1].members.len() > w[0].members.len(), "levels must be cumulative");
        }
    }

    #[test]
    fn needs_are_known_and_used() {
        let c = Catalog::load().expect("catalog should load");
        for t in &c.tweaks {
            for n in &t.needs {
                assert!(NEEDS.contains(&n.as_str()), "{}: need {n} is not in NEEDS", t.id);
            }
        }
        for n in NEEDS {
            assert!(c.tweaks.iter().any(|t| t.needs.iter().any(|x| x == n)), "need {n} is listed but no tweak uses it");
        }
    }
}
