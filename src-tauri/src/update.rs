//! Update check: asks GitHub for the latest release (one anonymous request, no user data) and
//! compares its tag with this build. "Update" runs the official installer in a visible
//! PowerShell window once Lagless has exited; the installer replaces the exe and starts it again.

use crate::auth;
use std::cmp::Ordering;
use std::os::windows::process::CommandExt;

const INSTALL_URL: &str = "https://raw.githubusercontent.com/galaxytrooper/Lagless/main/install.ps1";
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

/// A parsed "v2.1.0" / "2.1.0-beta.2". Build metadata (+...) is ignored, as semver says.
#[derive(Debug, PartialEq, Eq)]
pub struct Version {
    nums: [u64; 3],
    pre: Vec<String>,
}

pub fn parse_version(s: &str) -> Option<Version> {
    let s = s.trim();
    let s = s.strip_prefix(['v', 'V']).unwrap_or(s);
    let s = s.split('+').next()?;
    let (core, pre) = match s.split_once('-') {
        Some((c, p)) => (c, p.split('.').map(String::from).collect::<Vec<_>>()),
        None => (s, vec![]),
    };
    if pre.iter().any(|p| p.is_empty() || !p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')) {
        return None;
    }
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let mut nums = [0u64; 3];
    for (n, p) in nums.iter_mut().zip(&parts) {
        if p.is_empty() || !p.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        *n = p.parse().ok()?;
    }
    Some(Version { nums, pre })
}

impl Ord for Version {
    fn cmp(&self, o: &Self) -> Ordering {
        self.nums.cmp(&o.nums).then_with(|| match (self.pre.is_empty(), o.pre.is_empty()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater, // 2.1.0 > 2.1.0-beta
            (false, true) => Ordering::Less,
            (false, false) => {
                for (a, b) in self.pre.iter().zip(&o.pre) {
                    let c = match (a.parse::<u64>(), b.parse::<u64>()) {
                        (Ok(x), Ok(y)) => x.cmp(&y),
                        (Ok(_), Err(_)) => Ordering::Less, // numeric ids sort before text
                        (Err(_), Ok(_)) => Ordering::Greater,
                        (Err(_), Err(_)) => a.cmp(b),
                    };
                    if c != Ordering::Equal {
                        return c;
                    }
                }
                self.pre.len().cmp(&o.pre.len())
            }
        })
    }
}
impl PartialOrd for Version {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}

/// Turns GitHub's "latest release" answer into what the UI shows. Notes are plain text (the UI
/// escapes them) and capped in length.
pub fn read_release(current: &str, body: &str) -> Result<serde_json::Value, String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|_| "GitHub sent something unexpected".to_string())?;
    let tag = v["tag_name"].as_str().ok_or("No release tag")?;
    let latest = parse_version(tag).ok_or("The release tag isn't a version")?;
    let cur = parse_version(current).ok_or("Bad app version")?;
    let newer = !v["draft"].as_bool().unwrap_or(false) && !v["prerelease"].as_bool().unwrap_or(false) && latest > cur;
    let notes: String = v["body"].as_str().unwrap_or("").replace("\r\n", "\n").chars().take(8000).collect();
    let version = tag.trim().trim_start_matches(['v', 'V']).to_string();
    Ok(serde_json::json!({
        "current": current,
        "latest": version,
        "newer": newer,
        "name": v["name"].as_str().unwrap_or("").chars().take(120).collect::<String>(),
        "notes": notes,
    }))
}

/// Whether this process is the copy install.ps1 manages (%LOCALAPPDATA%\Programs\Lagless).
/// The installer only ever replaces that one, so a downloaded Lagless.exe run from anywhere
/// else (README "Option 2") can't update itself: running the installer would add a second copy
/// and leave this one old.
pub fn is_installed_copy() -> bool {
    let Some(base) = std::env::var_os("LOCALAPPDATA") else { return false };
    let installed = std::path::Path::new(&base).join(r"Programs\Lagless\Lagless.exe");
    match (std::env::current_exe().and_then(std::fs::canonicalize), std::fs::canonicalize(installed)) {
        (Ok(a), Ok(b)) => a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy()),
        _ => false,
    }
}

/// One anonymous request to GitHub. Err means "couldn't tell" (offline, rate limited...).
/// `installed` says whether "Update" can run the installer; otherwise the UI sends the user to
/// `url`, the release page, to download the new exe themselves.
pub fn check() -> Result<serde_json::Value, String> {
    let url = format!("https://api.github.com/repos/{}/releases/latest", auth::REPO);
    let mut r = match auth::http("GET", &url, None, &[]) {
        auth::Net::Ok(200, body) => read_release(env!("CARGO_PKG_VERSION"), &body)?,
        auth::Net::Ok(code, _) => return Err(format!("GitHub answered {code}")),
        auth::Net::Down(e) => return Err(e),
    };
    r["installed"] = is_installed_copy().into();
    r["url"] = format!("https://github.com/{}/releases/latest", auth::REPO).into();
    Ok(r)
}

/// Opens a PowerShell window that waits for this process to exit, then runs the installer.
/// The window stays open with a message if the new version didn't start.
pub fn start_installer() -> Result<(), String> {
    if !is_installed_copy() {
        return Err("This copy of Lagless wasn't installed by the installer, so it can't update itself. Download the new Lagless.exe from the release page instead.".into());
    }
    let script = r#"
$Host.UI.RawUI.WindowTitle = 'Lagless update'
Write-Host ''
Write-Host '  Updating Lagless. Waiting for it to close...' -ForegroundColor Cyan
try { Wait-Process -Id ([int]$env:LAGLESS_PID) -Timeout 20 -ErrorAction Stop } catch {}
$tls = [Net.ServicePointManager]::SecurityProtocol
if ([int]$tls -ne 0 -and -not ($tls -band [Net.SecurityProtocolType]::Tls12)) { [Net.ServicePointManager]::SecurityProtocol = $tls -bor [Net.SecurityProtocolType]::Tls12 }
try {
  $code = Invoke-RestMethod -Uri $env:LAGLESS_INSTALL -Headers @{ 'User-Agent' = 'Lagless' } -UseBasicParsing
  Invoke-Expression $code
} catch {
  Write-Host "  Couldn't download the installer: $($_.Exception.Message)" -ForegroundColor Red
}
Start-Sleep -Seconds 2
if (-not (Get-Process -Name Lagless -ErrorAction SilentlyContinue)) {
  Write-Host ''
  Read-Host '  Lagless did not start again. Press Enter to close this window'
}
"#;
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &crate::ps::b64(&utf16)])
        .env("LAGLESS_PID", std::process::id().to_string())
        .env("LAGLESS_INSTALL", INSTALL_URL)
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Couldn't start the installer: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(s: &str) -> Version {
        parse_version(s).unwrap_or_else(|| panic!("{s}"))
    }

    #[test]
    fn versions_compare_like_semver() {
        assert!(v("v2.2.0") > v("2.1.0"));
        assert!(v("2.10.0") > v("2.9.9"));
        assert!(v("v2.1.0") == v("2.1.0"));
        assert!(v("2.1.0") > v("2.1.0-beta.2"));
        assert!(v("2.1.0-beta.11") > v("2.1.0-beta.2"));
        assert!(v("2.1.0-rc.1") > v("2.1.0-beta.9"));
        assert!(v("2.1.0-beta") < v("2.1.0-beta.1"));
        assert!(v("2.1.1+build.5") == v("2.1.1"));
        for bad in ["", "2.1", "2.1.0.0", "x2.1.0", "2.a.0", "2.1.0-", "2..0"] {
            assert!(parse_version(bad).is_none(), "{bad}");
        }
        assert!(parse_version(env!("CARGO_PKG_VERSION")).is_some());
    }

    #[test]
    fn release_answer_is_read() {
        let body = r#"{"tag_name":"v9.0.0","name":"Big one","body":"<script>x</script>\r\nFixes","draft":false,"prerelease":false}"#;
        let r = read_release("2.1.0", body).unwrap();
        assert_eq!(r["newer"], true);
        assert_eq!(r["latest"], "9.0.0");
        assert_eq!(r["notes"], "<script>x</script>\nFixes"); // plain text; the UI escapes it
        let r = read_release("2.1.0", r#"{"tag_name":"v2.1.0","body":null}"#).unwrap();
        assert_eq!(r["newer"], false);
        let r = read_release("2.1.0", r#"{"tag_name":"v3.0.0","prerelease":true}"#).unwrap();
        assert_eq!(r["newer"], false);
        assert!(read_release("2.1.0", r#"{"message":"Not Found"}"#).is_err());
        assert!(read_release("2.1.0", "garbage").is_err());
    }

    #[test]
    fn latest_release_reads() {
        // Live: one anonymous GitHub request. Offline or rate limited is fine (the app stays quiet).
        match check() {
            Ok(r) => {
                assert!(r["latest"].is_string() && r["newer"].is_boolean(), "{r}");
                eprintln!("{r}");
            }
            Err(e) => eprintln!("update check skipped: {e}"),
        }
    }
}
