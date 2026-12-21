//! "Star the repo to unlock": GitHub sign-in through the OAuth device flow, then a check that
//! the signed-in account has starred the Lagless repository.
//!
//! - HTTP goes through Windows' built-in curl.exe (some antivirus setups block PowerShell from
//!   the network). Secrets are passed to curl on stdin, never on the command line.
//! - The token is requested with no scopes (public data only) and stored encrypted with DPAPI
//!   for the current Windows user. The UI only ever sees login, avatar and starred/not starred.

use crate::state;
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

pub const CLIENT_ID: &str = "Ov23liMqPDeHYCQGYN0Q";
pub const REPO: &str = "galaxytrooper/Lagless";
/// How long a successful check is trusted when GitHub can't be reached.
const OFFLINE_GRACE_SECS: u64 = 14 * 24 * 3600;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static UNLOCKED: AtomicBool = AtomicBool::new(false);
static DEVICE_CODE: Mutex<Option<String>> = Mutex::new(None);

pub fn unlocked() -> bool {
    UNLOCKED.load(Ordering::Relaxed)
}

// ------------------------------------------------------------------ DPAPI
mod dpapi {
    use std::ffi::c_void;
    #[repr(C)]
    struct Blob {
        cb: u32,
        pb: *mut u8,
    }
    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(i: *const Blob, d: *const u16, e: *const Blob, r: *mut c_void, p: *mut c_void, f: u32, o: *mut Blob) -> i32;
        fn CryptUnprotectData(i: *const Blob, d: *mut *mut u16, e: *const Blob, r: *mut c_void, p: *mut c_void, f: u32, o: *mut Blob) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h: *mut c_void) -> *mut c_void;
    }
    const UI_FORBIDDEN: u32 = 1;

    fn call(data: &[u8], protect: bool) -> Option<Vec<u8>> {
        let input = Blob { cb: data.len() as u32, pb: data.as_ptr() as *mut u8 };
        let mut out = Blob { cb: 0, pb: std::ptr::null_mut() };
        let ok = unsafe {
            if protect {
                CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), UI_FORBIDDEN, &mut out)
            } else {
                CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), UI_FORBIDDEN, &mut out)
            }
        };
        if ok == 0 || out.pb.is_null() {
            return None;
        }
        let v = unsafe { std::slice::from_raw_parts(out.pb, out.cb as usize).to_vec() };
        unsafe { LocalFree(out.pb as *mut c_void) };
        Some(v)
    }
    pub fn protect(d: &[u8]) -> Option<Vec<u8>> {
        call(d, true)
    }
    pub fn unprotect(d: &[u8]) -> Option<Vec<u8>> {
        call(d, false)
    }
}

fn token_path() -> std::path::PathBuf {
    state::state_dir().join("github.dat")
}
fn cache_path() -> std::path::PathBuf {
    state::state_dir().join("github-cache.dat")
}
/// The last successful check, DPAPI-protected so a hand-edited file isn't trusted.
fn load_cache() -> Option<serde_json::Value> {
    let raw = std::fs::read(cache_path()).ok()?;
    let v = json(&String::from_utf8(dpapi::unprotect(&raw)?).ok()?);
    if v.is_object() { Some(v) } else { None }
}
fn save_cache(v: &serde_json::Value) {
    if let Some(enc) = dpapi::protect(v.to_string().as_bytes()) {
        let _ = std::fs::write(cache_path(), enc);
    }
}
fn clear_cache() {
    let _ = std::fs::remove_file(cache_path());
    let _ = std::fs::remove_file(state::state_dir().join("github.json")); // pre-release plain cache
}
fn load_token() -> Option<String> {
    let raw = std::fs::read(token_path()).ok()?;
    String::from_utf8(dpapi::unprotect(&raw)?).ok()
}
fn save_token(t: &str) -> Result<(), String> {
    let enc = dpapi::protect(t.as_bytes()).ok_or("Couldn't encrypt the sign-in token")?;
    std::fs::write(token_path(), enc).map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ HTTP via curl.exe
pub enum Net {
    /// HTTP status and body.
    Ok(u16, String),
    /// Couldn't reach GitHub at all.
    Down(String),
}

fn q(v: &str) -> String {
    v.replace('\\', "\\\\").replace('"', "\\\"")
}

pub fn http(method: &str, url: &str, token: Option<&str>, form: &[(&str, &str)]) -> Net {
    let mut cfg = String::new();
    cfg.push_str(&format!("url = \"{}\"\nrequest = \"{method}\"\n", q(url)));
    cfg.push_str("header = \"Accept: application/json\"\nheader = \"User-Agent: Lagless\"\nheader = \"X-GitHub-Api-Version: 2022-11-28\"\n");
    if let Some(t) = token {
        cfg.push_str(&format!("header = \"Authorization: Bearer {}\"\n", q(t)));
    }
    for (k, v) in form {
        cfg.push_str(&format!("data-urlencode = \"{}={}\"\n", q(k), q(v)));
    }
    let sys = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let exe = std::path::Path::new(&sys).join(r"System32\curl.exe");
    let child = Command::new(if exe.exists() { exe.as_os_str().to_owned() } else { "curl.exe".into() })
        // -q first: ignore any personal .curlrc so the output format is always ours.
        .args(["-q", "-s", "-S", "--max-time", "15", "-w", "\n%{http_code}", "-K", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) => return Net::Down(format!("curl.exe is missing ({e})")),
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(cfg.as_bytes());
    }
    let out = match child.wait_with_output() {
        Ok(o) => o,
        Err(e) => return Net::Down(e.to_string()),
    };
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let (body, code) = text.rsplit_once('\n').unwrap_or(("", text.as_str()));
    match code.trim().parse::<u16>() {
        Ok(c) if c > 0 => Net::Ok(c, body.to_string()),
        _ => Net::Down(String::from_utf8_lossy(&out.stderr).trim().to_string()),
    }
}

fn json(body: &str) -> serde_json::Value {
    serde_json::from_str(body).unwrap_or(serde_json::Value::Null)
}

/// Looks up the account and whether it starred the repo.
fn check(token: &str) -> serde_json::Value {
    let user = match http("GET", "https://api.github.com/user", Some(token), &[]) {
        Net::Ok(200, b) => json(&b),
        Net::Ok(401, _) => return serde_json::json!({ "state": "signedout" }),
        Net::Ok(c, _) => return serde_json::json!({ "state": "offline", "error": format!("GitHub answered {c}") }),
        Net::Down(e) => return serde_json::json!({ "state": "offline", "error": e }),
    };
    let starred = match http("GET", &format!("https://api.github.com/user/starred/{REPO}"), Some(token), &[]) {
        Net::Ok(204, _) => true,
        Net::Ok(404, _) => false,
        Net::Ok(c, _) => return serde_json::json!({ "state": "offline", "error": format!("GitHub answered {c}") }),
        Net::Down(e) => return serde_json::json!({ "state": "offline", "error": e }),
    };
    serde_json::json!({
        "state": if starred { "ok" } else { "nostar" },
        "login": user["login"],
        "name": user["name"],
        "avatar": user["avatar_url"],
    })
}

/// Records the result, unlocks the app on success and returns what the UI shows.
fn settle(mut v: serde_json::Value) -> serde_json::Value {
    let st = v["state"].as_str().unwrap_or("").to_string();
    match st.as_str() {
        "ok" => {
            UNLOCKED.store(true, Ordering::Relaxed);
            v["checked"] = state::now().into();
            save_cache(&v);
        }
        "offline" => {
            // Trust a recent successful check so the app still opens without internet.
            // A timestamp in the future (clock moved back) is treated as stale.
            if let Some(mut c) = load_cache() {
                let fresh = c["checked"].as_u64().and_then(|t| state::now().checked_sub(t)).is_some_and(|age| age < OFFLINE_GRACE_SECS);
                if fresh && c["state"] == "ok" {
                    UNLOCKED.store(true, Ordering::Relaxed);
                    c["offline"] = true.into();
                    c["repo"] = REPO.into();
                    return c;
                }
            }
            UNLOCKED.store(false, Ordering::Relaxed);
        }
        "pending" => {}
        _ => {
            // Signed out, or signed in without a star: no stale "ok" may survive for offline use.
            UNLOCKED.store(false, Ordering::Relaxed);
            clear_cache();
            if st == "signedout" {
                let _ = std::fs::remove_file(token_path());
            }
        }
    }
    v["repo"] = REPO.into();
    v
}

/// Current state: signedout | ok | nostar | offline (with login/avatar when known).
pub fn status() -> serde_json::Value {
    match load_token() {
        None => settle(serde_json::json!({ "state": "signedout" })),
        Some(t) => settle(check(&t)),
    }
}

/// Starts the device flow and returns the code the user types on github.com/login/device.
pub fn start() -> Result<serde_json::Value, String> {
    let v = match http("POST", "https://github.com/login/device/code", None, &[("client_id", CLIENT_ID), ("scope", "")]) {
        Net::Ok(200, b) => json(&b),
        Net::Ok(c, b) => return Err(format!("GitHub refused the sign-in ({c}): {}", json(&b)["error_description"].as_str().unwrap_or(""))),
        Net::Down(e) => return Err(format!("Couldn't reach GitHub. {e}")),
    };
    let code = v["device_code"].as_str().ok_or("GitHub didn't return a sign-in code")?.to_string();
    *DEVICE_CODE.lock().unwrap() = Some(code);
    Ok(serde_json::json!({
        "user_code": v["user_code"],
        "verification_uri": v["verification_uri"],
        "interval": v["interval"],
        "expires_in": v["expires_in"],
    }))
}

/// One poll of the device flow: pending | expired | denied | error | ok | nostar.
pub fn poll() -> Result<serde_json::Value, String> {
    let code = DEVICE_CODE.lock().unwrap().clone().ok_or("Sign-in hasn't been started")?;
    let form = [("client_id", CLIENT_ID), ("device_code", code.as_str()), ("grant_type", "urn:ietf:params:oauth:grant-type:device_code")];
    let v = match http("POST", "https://github.com/login/oauth/access_token", None, &form) {
        Net::Ok(_, b) => json(&b),
        Net::Down(_) => return Ok(serde_json::json!({ "state": "pending" })),
    };
    if let Some(tok) = v["access_token"].as_str() {
        *DEVICE_CODE.lock().unwrap() = None;
        save_token(tok)?;
        return Ok(settle(check(tok)));
    }
    let st = match v["error"].as_str().unwrap_or("") {
        "authorization_pending" | "slow_down" => "pending",
        "expired_token" => "expired",
        "access_denied" => "denied",
        _ => "error",
    };
    if st != "pending" {
        *DEVICE_CODE.lock().unwrap() = None;
    }
    Ok(serde_json::json!({ "state": st, "interval": v["interval"], "error": v["error_description"] }))
}

pub fn sign_out() {
    let _ = std::fs::remove_file(token_path());
    clear_cache();
    UNLOCKED.store(false, Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_round_trips() {
        let enc = dpapi::protect(b"secret").unwrap();
        assert_ne!(enc, b"secret");
        assert_eq!(dpapi::unprotect(&enc).unwrap(), b"secret");
    }

    #[test]
    fn device_flow_is_enabled() {
        // Only asks GitHub for a device code; nobody signs in. Proves the client id works.
        let v = start().expect("device code");
        assert!(v["user_code"].as_str().is_some_and(|c| c.len() >= 8), "{v}");
        *DEVICE_CODE.lock().unwrap() = None;
    }

    #[test]
    fn offline_grace_rules() {
        // Tests use a private state dir (see state::state_dir), so the real sign-in is untouched.
        let offline = || settle(serde_json::json!({ "state": "offline" }))["state"].clone();

        // Plain (unencrypted) cache is ignored.
        std::fs::write(cache_path(), r#"{"state":"ok","checked":9999999999}"#).unwrap();
        assert_eq!(offline(), "offline");
        assert!(!unlocked());
        // A recent real success unlocks while offline...
        settle(serde_json::json!({ "state": "ok", "login": "t" }));
        assert_eq!(offline(), "ok");
        // ...but a later "nostar" wipes it.
        settle(serde_json::json!({ "state": "nostar", "login": "t" }));
        assert_eq!(offline(), "offline");
        // A timestamp from the future is stale.
        save_cache(&serde_json::json!({ "state": "ok", "checked": state::now() + 86_400 }));
        assert_eq!(offline(), "offline");
    }

    #[test]
    fn unauthenticated_star_check_is_rejected() {
        // A bogus token must come back as signed out, never as starred.
        assert_eq!(check("not-a-token")["state"], "signedout");
    }
}
