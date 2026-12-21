//! Thin registry layer over `winreg` with raw read/write so any value can be backed up and
//! restored byte-for-byte.

use crate::catalog::RegData;
use std::io::ErrorKind;
use winreg::enums::*;
use winreg::{RegKey, RegValue};

fn split(path: &str) -> Result<(RegKey, &str), String> {
    let (hive, rest) = path.split_once('\\').ok_or_else(|| format!("Bad registry path: {path}"))?;
    let root = match hive.to_ascii_uppercase().as_str() {
        "HKLM" | "HKEY_LOCAL_MACHINE" => HKEY_LOCAL_MACHINE,
        "HKCU" | "HKEY_CURRENT_USER" => HKEY_CURRENT_USER,
        "HKCR" | "HKEY_CLASSES_ROOT" => HKEY_CLASSES_ROOT,
        "HKU" | "HKEY_USERS" => HKEY_USERS,
        _ => return Err(format!("Unknown hive in {path}")),
    };
    Ok((RegKey::predef(root), rest))
}

fn type_to_u32(t: &RegType) -> u32 {
    match t {
        REG_NONE => 0,
        REG_SZ => 1,
        REG_EXPAND_SZ => 2,
        REG_BINARY => 3,
        REG_DWORD => 4,
        REG_DWORD_BIG_ENDIAN => 5,
        REG_LINK => 6,
        REG_MULTI_SZ => 7,
        REG_QWORD => 11,
        _ => 3,
    }
}

fn u32_to_type(v: u32) -> RegType {
    match v {
        0 => REG_NONE,
        1 => REG_SZ,
        2 => REG_EXPAND_SZ,
        4 => REG_DWORD,
        5 => REG_DWORD_BIG_ENDIAN,
        7 => REG_MULTI_SZ,
        11 => REG_QWORD,
        _ => REG_BINARY,
    }
}

fn friendly(e: std::io::Error, what: &str) -> String {
    if e.kind() == ErrorKind::PermissionDenied {
        format!("{what}: access denied (run Lagless as administrator; some keys are protected by Windows)")
    } else {
        format!("{what}: {e}")
    }
}

fn encode(data: &RegData) -> (u32, Vec<u8>) {
    match data {
        RegData::Dword(v) => (4, v.to_le_bytes().to_vec()),
        RegData::Qword(v) => (11, v.to_le_bytes().to_vec()),
        RegData::Sz(s) => {
            let mut b: Vec<u8> = s.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
            b.extend_from_slice(&[0, 0]);
            (1, b)
        }
        RegData::Binary(b) => (3, b.clone()),
    }
}

fn decode_sz(bytes: &[u8]) -> String {
    let words: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    String::from_utf16_lossy(&words).trim_end_matches('\0').to_string()
}

pub fn key_exists(path: &str) -> bool {
    match split(path) {
        Ok((root, rest)) => root.open_subkey_with_flags(rest, KEY_READ).is_ok(),
        Err(_) => false,
    }
}

/// Returns (type, bytes) or None when the key or value does not exist.
pub fn read_raw(path: &str, name: &str) -> Option<(u32, Vec<u8>)> {
    let (root, rest) = split(path).ok()?;
    let key = root.open_subkey_with_flags(rest, KEY_READ).ok()?;
    let v = key.get_raw_value(name).ok()?;
    Some((type_to_u32(&v.vtype), v.bytes))
}

pub fn read_dword(path: &str, name: &str) -> Option<u32> {
    let (t, b) = read_raw(path, name)?;
    if t == 4 && b.len() >= 4 {
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    } else {
        None
    }
}

/// A REG_SZ or REG_EXPAND_SZ value as text.
pub fn read_sz(path: &str, name: &str) -> Option<String> {
    let (t, b) = read_raw(path, name)?;
    if t == 1 || t == 2 {
        Some(decode_sz(&b))
    } else {
        None
    }
}

/// The topmost key along `path` that does not exist yet (what a write would create).
pub fn first_missing_key(path: &str) -> Option<String> {
    let parts: Vec<&str> = path.split('\\').collect();
    for i in 2..=parts.len() {
        let p = parts[..i].join("\\");
        if !key_exists(&p) {
            return Some(p);
        }
    }
    None
}

pub fn write_raw(path: &str, name: &str, vtype: u32, bytes: Vec<u8>) -> Result<(), String> {
    let (root, rest) = split(path)?;
    let (key, _) = root.create_subkey(rest).map_err(|e| friendly(e, path))?;
    key.set_raw_value(name, &RegValue { bytes, vtype: u32_to_type(vtype) })
        .map_err(|e| friendly(e, &format!("{path}\\{name}")))
}

pub fn write(path: &str, name: &str, data: &RegData) -> Result<(), String> {
    let (t, b) = encode(data);
    write_raw(path, name, t, b)
}

pub fn delete_value(path: &str, name: &str) -> Result<(), String> {
    let (root, rest) = split(path)?;
    let key = match root.open_subkey_with_flags(rest, KEY_READ | KEY_WRITE) {
        Ok(k) => k,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(friendly(e, path)),
    };
    match key.delete_value(name) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(friendly(e, &format!("{path}\\{name}"))),
    }
}

/// Deletes `path` and its now-empty parents up to and including `stop_at`, but only while each
/// key is empty, so values that other tweaks or apps added are never thrown away.
pub fn prune_empty(path: &str, stop_at: &str) {
    let mut cur = path.to_string();
    loop {
        let Ok((root, rest)) = split(&cur) else { return };
        let Ok(key) = root.open_subkey_with_flags(rest, KEY_READ) else { return };
        let Ok(info) = key.query_info() else { return };
        if info.values > 0 || info.sub_keys > 0 {
            return;
        }
        drop(key);
        let Some((parent, leaf)) = rest.rsplit_once('\\') else { return };
        let Ok(pkey) = root.open_subkey_with_flags(parent, KEY_READ | KEY_WRITE) else { return };
        if pkey.delete_subkey(leaf).is_err() {
            return;
        }
        if cur.eq_ignore_ascii_case(stop_at) {
            return;
        }
        match cur.rsplit_once('\\') {
            Some((p, _)) if p.len() >= stop_at.len() => cur = p.to_string(),
            _ => return,
        }
    }
}

/// Some(true) when the live value equals `data`.
pub fn matches(path: &str, name: &str, data: &RegData) -> bool {
    let Some((t, b)) = read_raw(path, name) else { return false };
    match data {
        RegData::Dword(v) => t == 4 && b.len() >= 4 && u32::from_le_bytes([b[0], b[1], b[2], b[3]]) == *v,
        RegData::Qword(v) => {
            t == 11 && b.len() >= 8 && u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) == *v
        }
        RegData::Sz(s) => (t == 1 || t == 2) && decode_sz(&b).eq_ignore_ascii_case(s),
        RegData::Binary(x) => t == 3 && &b == x,
    }
}

pub fn value_exists(path: &str, name: &str) -> bool {
    read_raw(path, name).is_some()
}
