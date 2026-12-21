//! Profiles: the tweaks Lagless has applied, saved to a small JSON `.lagless` file that another
//! PC (or this one, later) can load. Export writes to Documents\Lagless and shows it in Explorer.
//! Import picks a file with the native Open dialog, then validates it here: only toggles from
//! this catalog come back as tweaks to apply; anything else is reported, never applied.

use crate::catalog::Catalog;
use std::collections::BTreeSet;
use std::ffi::c_void;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};

pub const FORMAT: u64 = 1;
/// Real profiles are a few KB; anything bigger isn't one.
const MAX_BYTES: u64 = 256 * 1024;
const MAX_IDS: usize = 2000;
const STARTUP_SOURCES: [&str; 5] = ["hkcu", "hklm", "hklm32", "fcu", "flm"];

// ------------------------------------------------------------------ Win32
#[repr(C)]
struct Guid(u32, u16, u16, [u8; 8]);
const FOLDERID_DOCUMENTS: Guid = Guid(0xFDD3_9AD0, 0x238F, 0x46AF, [0xAD, 0xB4, 0x6C, 0x85, 0x48, 0x03, 0x69, 0xC7]);

/// OPENFILENAMEW (commdlg.h).
#[repr(C)]
struct OpenFileName {
    struct_size: u32,
    owner: isize,
    instance: isize,
    filter: *const u16,
    custom_filter: *mut u16,
    max_cust_filter: u32,
    filter_index: u32,
    file: *mut u16,
    max_file: u32,
    file_title: *mut u16,
    max_file_title: u32,
    initial_dir: *const u16,
    title: *const u16,
    flags: u32,
    file_offset: u16,
    file_extension: u16,
    def_ext: *const u16,
    cust_data: isize,
    hook: *const c_void,
    template_name: *const u16,
    reserved_ptr: *mut c_void,
    reserved: u32,
    flags_ex: u32,
}

#[link(name = "shell32")]
extern "system" {
    fn SHGetKnownFolderPath(id: *const Guid, flags: u32, token: isize, path: *mut *mut u16) -> i32;
}
#[link(name = "ole32")]
extern "system" {
    fn CoTaskMemFree(p: *mut c_void);
    fn CoInitializeEx(reserved: *mut c_void, coinit: u32) -> i32;
    fn CoUninitialize();
}
#[link(name = "comdlg32")]
extern "system" {
    fn GetOpenFileNameW(ofn: *mut OpenFileName) -> i32;
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// The user's Documents folder (follows OneDrive or a moved folder), else %USERPROFILE%\Documents.
fn documents() -> PathBuf {
    let mut p: *mut u16 = std::ptr::null_mut();
    let hr = unsafe { SHGetKnownFolderPath(&FOLDERID_DOCUMENTS, 0, 0, &mut p) };
    let mut out = None;
    if hr >= 0 && !p.is_null() {
        let len = (0..).take_while(|&i| unsafe { *p.add(i) } != 0).count();
        let s = std::ffi::OsString::from_wide(unsafe { std::slice::from_raw_parts(p, len) });
        out = Some(PathBuf::from(s));
    }
    if !p.is_null() {
        unsafe { CoTaskMemFree(p as *mut c_void) };
    }
    out.unwrap_or_else(|| {
        let home = std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        home.join("Documents")
    })
}

pub fn profile_dir() -> PathBuf {
    documents().join("Lagless")
}

/// A safe file name from what the user typed: letters, digits, spaces and a few marks, at most
/// 60 characters, never a reserved device name. Empty input gives "Lagless profile".
pub fn clean_name(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() || " -_().,+".contains(c) { c } else { ' ' })
        .collect();
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let s: String = s.chars().take(60).collect();
    let s = s.trim_matches(|c: char| c == '.' || c == ' ').to_string();
    if s.is_empty() {
        return "Lagless profile".into();
    }
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let stem = s.split('.').next().unwrap_or("").trim().to_ascii_uppercase();
    if RESERVED.contains(&stem.as_str()) {
        format!("{s} profile")
    } else {
        s
    }
}

/// `dir\name.lagless`, or `name (2).lagless` and so on when that file already exists.
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(format!("{name}.lagless"));
    if !first.exists() {
        return first;
    }
    (2..1000).map(|i| dir.join(format!("{name} ({i}).lagless"))).find(|p| !p.exists()).unwrap_or(first)
}

/// The profile JSON for the given applied tweaks (only toggles this catalog knows are kept).
pub fn build(catalog: &Catalog, applied: &BTreeSet<String>, startup: Option<serde_json::Value>, theme: &str) -> serde_json::Value {
    let ids: Vec<&String> = applied.iter().filter(|id| catalog.get(id).is_ok_and(|t| t.is_toggle())).collect();
    let mut v = serde_json::json!({
        "app": "Lagless",
        "format": FORMAT,
        "version": env!("CARGO_PKG_VERSION"),
        "created": crate::state::now(),
        "applied": ids,
    });
    if let Some(list) = startup.as_ref().and_then(|s| s.as_array()) {
        let items: Vec<serde_json::Value> = list
            .iter()
            .filter(|e| e["source"].is_string() && e["name"].is_string() && e["enabled"].is_boolean())
            .map(|e| serde_json::json!({ "source": e["source"], "name": e["name"], "enabled": e["enabled"] }))
            .collect();
        v["startup"] = items.into();
    }
    if valid_theme(theme) {
        v["theme"] = theme.into();
    }
    v
}

fn valid_theme(t: &str) -> bool {
    !t.is_empty() && t.len() <= 40 && t.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Writes the profile and returns its full path.
pub fn export(catalog: &Catalog, applied: &BTreeSet<String>, name: &str, theme: &str) -> Result<String, String> {
    let startup = crate::system::startup_list().ok();
    let v = build(catalog, applied, startup, theme);
    let dir = profile_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
    let path = free_path(&dir, &clean_name(name));
    let text = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("Couldn't save the profile: {e}"))?;
    let path = path.to_string_lossy().to_string();
    let _ = reveal(&path);
    Ok(path)
}

/// Opens Explorer with the file selected.
fn reveal(path: &str) -> Result<(), String> {
    let p = Path::new(path);
    if !p.is_file() || p.extension().and_then(|e| e.to_str()) != Some("lagless") {
        return Err("Profile not found".into());
    }
    let sys = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    // Windows paths can't contain quotes, so quoting the path is enough for explorer's parser.
    std::process::Command::new(Path::new(&sys).join("explorer.exe"))
        .raw_arg(format!("/select,\"{path}\""))
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Checks a profile's text and sorts its tweaks: `ids` are toggles in this catalog (to apply),
/// `unknown` are ids this version doesn't have (or that aren't on/off tweaks).
pub fn parse(catalog: &Catalog, text: &str) -> Result<serde_json::Value, String> {
    let v: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| "This file isn't a Lagless profile (it isn't valid JSON).".to_string())?;
    if v["app"] != "Lagless" {
        return Err("This file isn't a Lagless profile.".into());
    }
    let format = v["format"].as_u64().ok_or("This profile has no format number.")?;
    if format > FORMAT {
        return Err("This profile was made by a newer Lagless. Update Lagless, then try again.".into());
    }
    if format == 0 {
        return Err("This profile has an unknown format.".into());
    }
    let list = v["applied"].as_array().ok_or("This profile has no tweak list.")?;
    if list.len() > MAX_IDS {
        return Err("This profile lists too many tweaks.".into());
    }
    let mut ids = vec![];
    let mut unknown = vec![];
    let mut seen = BTreeSet::new();
    for x in list {
        let Some(id) = x.as_str() else { continue };
        let id: String = id.chars().take(100).collect();
        if !seen.insert(id.clone()) {
            continue;
        }
        if catalog.get(&id).is_ok_and(|t| t.is_toggle()) {
            ids.push(id);
        } else {
            unknown.push(id);
        }
    }
    let startup: Vec<serde_json::Value> = v["startup"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|e| {
                    let src = e["source"].as_str()?;
                    let name = e["name"].as_str()?;
                    let enabled = e["enabled"].as_bool()?;
                    (STARTUP_SOURCES.contains(&src) && !name.is_empty() && name.len() <= 260).then(|| serde_json::json!({ "source": src, "name": name, "enabled": enabled }))
                })
                .take(500)
                .collect()
        })
        .unwrap_or_default();
    let theme = v["theme"].as_str().filter(|t| valid_theme(t));
    let version: String = v["version"].as_str().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-').take(20).collect();
    Ok(serde_json::json!({
        "version": version,
        "created": v["created"].as_u64(),
        "ids": ids,
        "unknown": unknown,
        "startup": startup,
        "theme": theme,
    }))
}

/// Reads and checks a profile file.
pub fn load(catalog: &Catalog, path: &Path) -> Result<serde_json::Value, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Couldn't open the file: {e}"))?;
    if !meta.is_file() {
        return Err("That isn't a file.".into());
    }
    if meta.len() > MAX_BYTES {
        return Err("This file is too big to be a Lagless profile.".into());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("Couldn't read the file: {e}"))?;
    let text = String::from_utf8(bytes).map_err(|_| "This file isn't a Lagless profile.".to_string())?;
    let mut v = parse(catalog, &text)?;
    v["file"] = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default().into();
    Ok(v)
}

/// Shows the native Open dialog (modal to `owner`) and returns the chosen file, or None if the
/// user cancelled. Runs on its own STA thread, as the common dialogs expect.
pub fn pick_file(owner: isize) -> Option<PathBuf> {
    pick_open(owner, "Lagless profile (*.lagless)\0*.lagless\0All files (*.*)\0*.*\0\0", "Import a Lagless profile", profile_dir(), "lagless")
}

/// The native Open dialog with any filter (pairs of "label\0pattern\0", ending in "\0\0"), title
/// and starting folder (ignored if it doesn't exist). None if the user cancelled.
pub fn pick_open(owner: isize, filter: &str, title: &str, dir: PathBuf, def_ext: &str) -> Option<PathBuf> {
    let filter: Vec<u16> = filter.encode_utf16().collect();
    let title = wide(title);
    let def_ext = wide(def_ext);
    std::thread::spawn(move || {
        let co = unsafe { CoInitializeEx(std::ptr::null_mut(), 0x2) }; // COINIT_APARTMENTTHREADED
        let dir_w: Vec<u16> = dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let mut buf = vec![0u16; 4096];
        let mut ofn = OpenFileName {
            struct_size: std::mem::size_of::<OpenFileName>() as u32,
            owner,
            instance: 0,
            filter: filter.as_ptr(),
            custom_filter: std::ptr::null_mut(),
            max_cust_filter: 0,
            filter_index: 1,
            file: buf.as_mut_ptr(),
            max_file: buf.len() as u32,
            file_title: std::ptr::null_mut(),
            max_file_title: 0,
            initial_dir: if dir.is_dir() { dir_w.as_ptr() } else { std::ptr::null() },
            title: title.as_ptr(),
            // OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_HIDEREADONLY | OFN_NOCHANGEDIR | OFN_DONTADDTORECENT
            flags: 0x0008_0000 | 0x1000 | 0x0800 | 0x0004 | 0x0008 | 0x0200_0000,
            file_offset: 0,
            file_extension: 0,
            def_ext: def_ext.as_ptr(),
            cust_data: 0,
            hook: std::ptr::null(),
            template_name: std::ptr::null(),
            reserved_ptr: std::ptr::null_mut(),
            reserved: 0,
            flags_ex: 0,
        };
        let ok = unsafe { GetOpenFileNameW(&mut ofn) } != 0;
        if co >= 0 {
            unsafe { CoUninitialize() };
        }
        if !ok {
            return None;
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(PathBuf::from(std::ffi::OsString::from_wide(&buf[..len])))
    })
    .join()
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cat() -> Catalog {
        Catalog::load().unwrap()
    }

    #[test]
    fn struct_matches_win32() {
        assert_eq!(std::mem::size_of::<OpenFileName>(), 152);
    }

    #[test]
    fn names_are_safe() {
        assert_eq!(clean_name(""), "Lagless profile");
        assert_eq!(clean_name("  My  PC: fast/clean?  "), "My PC fast clean");
        assert_eq!(clean_name("..\\..\\evil"), "evil");
        assert_eq!(clean_name("con"), "con profile");
        assert_eq!(clean_name("COM1.txt"), "COM1.txt profile");
        assert_eq!(clean_name(&"a".repeat(200)).len(), 60);
        assert!(documents().is_absolute());
    }

    #[test]
    fn round_trip_keeps_only_known_toggles() {
        let c = cat();
        let toggle = c.tweaks.iter().find(|t| t.is_toggle()).unwrap().id.clone();
        let action = c.tweaks.iter().find(|t| !t.is_toggle()).map(|t| t.id.clone());
        let mut applied: BTreeSet<String> = [toggle.clone(), "gone_tweak".to_string()].into();
        if let Some(a) = &action {
            applied.insert(a.clone());
        }
        let startup = serde_json::json!([{ "source": "hkcu", "name": "Discord", "enabled": false, "command": "x" }]);
        let v = build(&c, &applied, Some(startup), "midnight");
        assert_eq!(v["applied"], serde_json::json!([toggle]));
        assert_eq!(v["startup"][0], serde_json::json!({ "source": "hkcu", "name": "Discord", "enabled": false }));
        let p = parse(&c, &v.to_string()).unwrap();
        assert_eq!(p["ids"], serde_json::json!([toggle]));
        assert_eq!(p["theme"], "midnight");
        assert_eq!(p["startup"].as_array().unwrap().len(), 1);

        // A hand-made profile: unknown and non-toggle ids are reported, duplicates dropped.
        let mut list = vec![toggle.clone(), toggle.clone(), "nope_xyz".to_string()];
        if let Some(a) = &action {
            list.push(a.clone());
        }
        let text = serde_json::json!({ "app": "Lagless", "format": 1, "applied": list, "startup": [{ "source": "evil", "name": "x", "enabled": false }], "theme": "<b>" }).to_string();
        let p = parse(&c, &text).unwrap();
        assert_eq!(p["ids"], serde_json::json!([toggle]));
        assert!(p["unknown"].as_array().unwrap().contains(&"nope_xyz".into()));
        if let Some(a) = &action {
            assert!(p["unknown"].as_array().unwrap().contains(&a.as_str().into()));
        }
        assert_eq!(p["startup"], serde_json::json!([]));
        assert!(p["theme"].is_null());
    }

    #[test]
    fn bad_files_are_rejected() {
        let c = cat();
        assert!(parse(&c, "not json").is_err());
        assert!(parse(&c, r#"{"app":"Other","format":1,"applied":[]}"#).is_err());
        assert!(parse(&c, r#"{"app":"Lagless","format":2,"applied":[]}"#).unwrap_err().contains("newer"));
        assert!(parse(&c, r#"{"app":"Lagless","format":1}"#).is_err());
        assert!(parse(&c, r#"{"app":"Lagless","format":1,"applied":[]}"#).is_ok());
        // Too big on disk.
        let dir = crate::state::state_dir();
        let big = dir.join("big.lagless");
        std::fs::write(&big, vec![b' '; (MAX_BYTES + 1) as usize]).unwrap();
        assert!(load(&c, &big).unwrap_err().contains("too big"));
        let ok = dir.join("ok.lagless");
        std::fs::write(&ok, "\u{feff}{\"app\":\"Lagless\",\"format\":1,\"applied\":[]}").unwrap();
        assert_eq!(load(&c, &ok).unwrap()["file"], "ok.lagless");
        // Export naming never overwrites.
        std::fs::write(dir.join("dup.lagless"), "x").unwrap();
        assert_eq!(free_path(&dir, "dup"), dir.join("dup (2).lagless"));
    }
}
