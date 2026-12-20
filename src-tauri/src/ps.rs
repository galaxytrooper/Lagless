//! Runs PowerShell and native tools without flashing console windows.

use std::os::windows::process::CommandExt;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub const PRELUDE: &str = include_str!("prelude.ps1");

pub struct Output {
    pub ok: bool,
    pub text: String,
}

fn b64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

static SEQ: AtomicU64 = AtomicU64::new(0);

/// Runs a script with the Lagless helper prelude. Short scripts go through -EncodedCommand
/// (no quoting issues); long ones through a temporary .ps1 file, because Windows command lines
/// are limited to 32K characters.
pub fn powershell(script: &str) -> Output {
    powershell_env(script, &[])
}

/// Like `powershell`, with extra environment variables (used for secrets, so they never appear
/// on a command line or in a script file).
pub fn powershell_env(script: &str, env: &[(&str, &str)]) -> Output {
    let full = format!("{PRELUDE}\n{script}");
    let state = crate::state::state_dir();
    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]);
    let mut temp: Option<std::path::PathBuf> = None;
    if full.len() < 9000 {
        let utf16: Vec<u8> = full.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
        cmd.args(["-EncodedCommand", &b64(&utf16)]);
    } else {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let path = state.join(format!("run-{}-{n}.ps1", std::process::id()));
        // UTF-8 with BOM so Windows PowerShell 5.1 reads non-ASCII text correctly.
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(full.as_bytes());
        if let Err(e) = std::fs::write(&path, bytes) {
            return Output { ok: false, text: format!("Could not write script file: {e}") };
        }
        cmd.args(["-File", &path.to_string_lossy()]);
        temp = Some(path);
    }
    for (k, v) in env {
        cmd.env(k, v);
    }
    let res = cmd.env("TF_STATE", state).creation_flags(CREATE_NO_WINDOW).output();
    if let Some(p) = temp {
        let _ = std::fs::remove_file(p);
    }
    match res {
        Ok(o) => {
            let mut text = String::from_utf8_lossy(&o.stdout).trim().to_string();
            let err = String::from_utf8_lossy(&o.stderr).trim().to_string();
            if !err.is_empty() && !err.starts_with("#< CLIXML") {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(&err);
            }
            Output { ok: o.status.success(), text }
        }
        Err(e) => Output { ok: false, text: format!("Could not start PowerShell: {e}") },
    }
}

pub fn run(exe: &str, args: &[&str]) -> Output {
    match Command::new(exe).args(args).creation_flags(CREATE_NO_WINDOW).output() {
        Ok(o) => {
            let mut text = String::from_utf8_lossy(&o.stdout).trim().to_string();
            let err = String::from_utf8_lossy(&o.stderr).trim().to_string();
            if !err.is_empty() {
                text.push_str(&err);
            }
            Output { ok: o.status.success(), text }
        }
        Err(e) => Output { ok: false, text: format!("Could not start {exe}: {e}") },
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn base64_matches_reference() {
        assert_eq!(super::b64(b"Man"), "TWFu");
        assert_eq!(super::b64(b"Ma"), "TWE=");
        assert_eq!(super::b64(b"M"), "TQ==");
    }
}

#[cfg(test)]
mod live_tests {
    #[test]
    fn powershell_runs() {
        let o = super::powershell("'hello'; 1 + 1");
        assert!(o.ok, "powershell failed: {}", o.text);
        assert!(o.text.contains("hello"), "unexpected output: {}", o.text);
    }

    #[test]
    fn long_scripts_use_a_file() {
        let filler = "# padding\n".repeat(4000);
        let o = super::powershell(&format!("{filler}'long ok ✓'"));
        assert!(o.ok, "powershell failed: {}", o.text);
        assert!(o.text.contains("long ok ✓"), "unexpected output: {}", o.text);
    }
}
