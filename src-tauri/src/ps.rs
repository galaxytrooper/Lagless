//! Runs PowerShell and native tools without flashing console windows.

use std::os::windows::process::CommandExt;
use std::io::Write;
use std::process::{Command, Stdio};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub const PRELUDE: &str = include_str!("prelude.ps1");

pub struct Output {
    pub ok: bool,
    pub text: String,
}

pub fn b64(bytes: &[u8]) -> String {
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

/// A tiny fixed bootstrap: reads the real script from stdin as UTF-8 and runs it. Scripts never
/// touch the disk (a temp .ps1 could be swapped by another process while Lagless runs elevated)
/// and never appear on the command line, so there is no length limit either.
/// The script runs as a function named LaglessScript: errors behave exactly as in a normal script
/// (a failed command doesn't stop the rest; `throw` and `exit N` end it) and error messages name
/// "LaglessScript" instead of echoing the whole script text.
const BOOTSTRAP: &str = "$ms = New-Object IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($ms); \
$s = [Text.Encoding]::UTF8.GetString($ms.ToArray()).TrimStart([char]0xFEFF); \
. ([scriptblock]::Create(\"function LaglessScript {`n$s`n}\")); LaglessScript; if (-not $?) { exit 1 }";

/// Runs a script with the Lagless helper prelude.
pub fn powershell(script: &str) -> Output {
    powershell_env(script, &[])
}

/// Like `powershell`, with extra environment variables. Use these for any value that comes from
/// outside the app (registry names, paths, URLs) instead of formatting it into the script.
pub fn powershell_env(script: &str, env: &[(&str, &str)]) -> Output {
    let full = format!("{PRELUDE}\n{script}");
    let boot: Vec<u8> = BOOTSTRAP.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &b64(&boot)]);
    for (k, v) in env {
        cmd.env(k, v);
    }
    let child = cmd
        .env("TF_STATE", crate::state::state_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) => return Output { ok: false, text: format!("Could not start PowerShell: {e}") },
    };
    if let Some(mut stdin) = child.stdin.take() {
        // The child reads all of stdin before doing anything else, so this can't deadlock.
        let _ = stdin.write_all(full.as_bytes());
    }
    match child.wait_with_output() {
        Ok(o) => {
            let mut text = String::from_utf8_lossy(&o.stdout).trim().to_string();
            let err = clean_stderr(&String::from_utf8_lossy(&o.stderr));
            if !err.is_empty() {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(&err);
            }
            Output { ok: o.status.success(), text }
        }
        Err(e) => Output { ok: false, text: format!("PowerShell failed: {e}") },
    }
}

/// PowerShell started with -EncodedCommand reports errors as "#< CLIXML" + XML. Keep the plain
/// lines and pull the text out of the XML error records, so messages aren't lost.
fn clean_stderr(raw: &str) -> String {
    let raw = raw.trim();
    let Some(rest) = raw.strip_prefix("#< CLIXML") else { return raw.to_string() };
    let (plain, xml) = rest.split_once("<Objs").unwrap_or((rest, ""));
    let mut out: Vec<String> = plain.lines().map(str::trim).filter(|l| !l.is_empty()).map(String::from).collect();
    for part in xml.split("<S S=\"Error\">").skip(1) {
        let text = part.split("</S>").next().unwrap_or("");
        let text = text
            .replace("_x000D_", "")
            .replace("_x000A_", "\n")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&amp;", "&");
        let text = text.trim();
        if !text.is_empty() && !out.iter().any(|l| l == text) {
            out.push(text.to_string());
        }
    }
    out.join("\n")
}

/// The JSON a script printed on the line after its `@@JSON@@` marker. Anything after that line
/// (such as error text from stderr) is ignored.
pub fn json_after_marker(text: &str) -> Option<serde_json::Value> {
    // Split at the first marker only: the data itself may contain the marker text.
    let (_, rest) = text.split_once("@@JSON@@")?;
    let line = rest.lines().map(str::trim).find(|l| !l.is_empty())?;
    serde_json::from_str(line).ok()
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
    fn long_unicode_scripts_run_from_stdin() {
        let filler = "# padding\n".repeat(4000);
        let o = super::powershell(&format!("{filler}'long ok ✓'"));
        assert!(o.ok, "powershell failed: {}", o.text);
        assert!(o.text.contains("long ok ✓"), "unexpected output: {}", o.text);
    }

    #[test]
    fn env_values_are_not_code() {
        // A curly apostrophe ends a '...' string in PowerShell; passed via env it stays plain data.
        let evil = "x’; Write-Output INJECTED; #";
        let o = super::powershell_env("Write-Output \"[$env:TF_T]\"", &[("TF_T", evil)]);
        assert!(o.ok, "{}", o.text);
        assert!(o.text.contains(&format!("[{evil}]")), "{}", o.text);
        assert!(!o.text.lines().any(|l| l.trim() == "INJECTED"), "{}", o.text);
    }

    #[test]
    fn failed_command_does_not_stop_the_script() {
        let o = super::powershell("'a'; Nonexistent-Cmd-Zz; 'b'");
        assert!(o.text.contains('a') && o.text.lines().any(|l| l.trim() == "b"), "{}", o.text);
        let o = super::powershell("'x'; exit 7");
        assert!(!o.ok && o.text.contains('x'), "{}", o.text);
        let o = super::powershell("'@@JSON@@'; '[\"a@@JSON@@b\"]'");
        assert_eq!(super::json_after_marker(&o.text), Some(serde_json::json!(["a@@JSON@@b"])), "{}", o.text);
    }

    #[test]
    fn errors_fail_and_json_marker_ignores_stderr() {
        let o = super::powershell("throw 'boom'");
        assert!(!o.ok && o.text.contains("boom"), "{}", o.text);
        let o = super::powershell("'@@JSON@@'; '[1,2]'; Write-Error 'noise'");
        assert_eq!(super::json_after_marker(&o.text), Some(serde_json::json!([1, 2])), "{}", o.text);
    }
}
