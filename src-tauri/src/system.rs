//! Machine information, elevation and system-level actions.

use crate::ps;

#[link(name = "shell32")]
extern "system" {
    fn IsUserAnAdmin() -> i32;
}

pub fn is_admin() -> bool {
    unsafe { IsUserAnAdmin() != 0 }
}

fn json_from(out: ps::Output) -> Result<serde_json::Value, String> {
    let line = out.text.lines().rev().find(|l| l.trim_start().starts_with('{')).unwrap_or("");
    serde_json::from_str(line).map_err(|_| format!("Could not read system information: {}", out.text))
}

pub fn system_info() -> Result<serde_json::Value, String> {
    json_from(ps::powershell(
        r#"
$os  = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$cs  = Get-CimInstance Win32_ComputerSystem
$bb  = Get-CimInstance Win32_BaseBoard
$gpu = @(Get-CimInstance Win32_VideoController | Where-Object { $_.Name -notmatch 'Basic Display|Remote|Virtual|Parsec|Meta Virtual' } | ForEach-Object { $_.Name })
$disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$env:SystemDrive'"
$nt  = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
$scheme = (powercfg /getactivescheme) -join ' '
$plan = if ($scheme -match '\((.+)\)') { $Matches[1] } else { 'Unknown' }
$mem = @(Get-CimInstance Win32_PhysicalMemory)
$mt = ($mem | Select-Object -First 1).SMBIOSMemoryType
$ddr = switch ($mt) { 26 { 'DDR4' } 34 { 'DDR5' } 24 { 'DDR3' } default { '' } }
[pscustomobject]@{
  os = $os.Caption -replace '^Microsoft ', ''
  version = $nt.DisplayVersion
  build = "$($os.BuildNumber).$($nt.UBR)"
  cpu = ($cpu.Name -replace '\s+', ' ').Trim()
  cores = $cpu.NumberOfCores
  threads = $cpu.NumberOfLogicalProcessors
  gpu = $gpu
  ram = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1)
  board = "$($bb.Manufacturer) $($bb.Product)".Trim()
  uptime = [int]((Get-Date) - $os.LastBootUpTime).TotalSeconds
  diskFree = [math]::Round($disk.FreeSpace / 1GB, 1)
  diskSize = [math]::Round($disk.Size / 1GB, 1)
  plan = $plan
  computer = $env:COMPUTERNAME
  memSticks = $mem.Count
  memType = $ddr
  memSpeed = ($mem | Measure-Object ConfiguredClockSpeed -Maximum).Maximum
  cpuVendor = "$($cpu.Manufacturer)"
} | ConvertTo-Json -Compress
"#,
    ))
}

pub fn bios_info() -> Result<serde_json::Value, String> {
    json_from(ps::powershell(
        r#"
$b = Get-CimInstance Win32_BIOS
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$cs = Get-CimInstance Win32_ComputerSystem
$mem = @(Get-CimInstance Win32_PhysicalMemory)
$sb = try { Confirm-SecureBootUEFI -ErrorAction Stop } catch { $null }
$tpm = try { $t = Get-Tpm -ErrorAction Stop; [bool]$t.TpmPresent -and [bool]$t.TpmReady } catch { $null }
$type = ($mem | Select-Object -First 1).SMBIOSMemoryType
$ddr = switch ($type) { 26 { 'DDR4' } 34 { 'DDR5' } 24 { 'DDR3' } default { 'RAM' } }
$hv = [bool]$cs.HypervisorPresent
$vbs = try { (Get-CimInstance -Namespace root\Microsoft\Windows\DeviceGuard -ClassName Win32_DeviceGuard -ErrorAction Stop).VirtualizationBasedSecurityStatus } catch { $null }
[pscustomobject]@{
  vendor = $b.Manufacturer
  version = $b.SMBIOSBIOSVersion
  date = if ($b.ReleaseDate) { $b.ReleaseDate.ToString('yyyy-MM-dd') } else { $null }
  firmware = if ($env:firmware_type) { $env:firmware_type } else { 'Unknown' }
  secureBoot = $sb
  tpm = $tpm
  virtualization = if ($hv) { $true } else { [bool]$cpu.VirtualizationFirmwareEnabled }
  hypervisor = $hv
  vbs = $vbs
  memType = $ddr
  memRated = ($mem | Measure-Object Speed -Maximum).Maximum
  memConfigured = ($mem | Measure-Object ConfiguredClockSpeed -Maximum).Maximum
  memSticks = $mem.Count
  memTotal = [math]::Round(($mem | Measure-Object Capacity -Sum).Sum / 1GB)
  cpu = ($cpu.Name -replace '\s+', ' ').Trim()
  maxClock = $cpu.MaxClockSpeed
} | ConvertTo-Json -Compress
"#,
    ))
}

/// The hardware facts behind tweak `needs` (one key per `catalog::NEEDS` entry): true, false or
/// null when it couldn't be read. The UI treats null as matching, so a failed check never hides
/// anything. Read once (main() starts it in the background at launch) and cached.
pub fn pc_traits() -> serde_json::Value {
    static TRAITS: std::sync::OnceLock<serde_json::Value> = std::sync::OnceLock::new();
    TRAITS.get_or_init(detect_traits).clone()
}

fn detect_traits() -> serde_json::Value {
    let o = ps::powershell(
        r#"
$t = [ordered]@{ nvidia = $null; 'amd-gpu' = $null; 'hybrid-gpu' = $null; 'amd-cpu' = $null; laptop = $null; touchpad = $null; 'pro-edition' = $null; wifi = $null; bluetooth = $null }
try {
  $g = @(Get-CimInstance Win32_VideoController -ErrorAction Stop | Where-Object { $_.Name -notmatch 'Basic Display|Remote|Virtual|Parsec|Meta|Mirage|DisplayLink|Citrix|VMware|Hyper-V|Spacedesk' })
  if ($g.Count) {
    $names = @($g | ForEach-Object { "$($_.Name) $($_.AdapterCompatibility)" })
    $t.nvidia = @($names -match 'NVIDIA').Count -gt 0
    $t['amd-gpu'] = @($names -match 'AMD|Radeon|Advanced Micro|\bATI\b').Count -gt 0
    # Integrated: Intel graphics other than Arc A/B cards, Radeon "Graphics"/Vega/780M-style iGPUs.
    $igpu = @($g | Where-Object { ($_.Name -match 'Intel' -and $_.Name -notmatch 'Arc\S* [AB]\d{3}') -or $_.Name -match 'Radeon\S*( Vega \d+)? Graphics|\b\d{3}M\b' })
    $t['hybrid-gpu'] = $g.Count -ge 2 -and $igpu.Count -ge 1
  }
} catch {}
try {
  $v = (Get-ItemProperty 'HKLM:\HARDWARE\DESCRIPTION\System\CentralProcessor\0' -ErrorAction Stop).VendorIdentifier
  if ($v) { $t['amd-cpu'] = $v -match 'AMD' }
} catch {}
try {
  # Portable chassis, or a battery in a case that isn't a known desktop type (a USB UPS shows up as a battery too).
  $ch = @((Get-CimInstance Win32_SystemEnclosure -ErrorAction Stop).ChassisTypes)
  $bat = @(Get-CimInstance Win32_Battery -ErrorAction Stop).Count -gt 0
  $portable = @($ch | Where-Object { $_ -in 8, 9, 10, 11, 12, 14, 18, 21, 30, 31, 32 }).Count -gt 0
  $desk = @($ch | Where-Object { $_ -in 3, 4, 5, 6, 7, 13, 15, 16, 17, 23, 24, 35, 36 }).Count -gt 0
  $t.laptop = $portable -or ($bat -and -not $desk)
} catch {}
try {
  $ed = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop).EditionID
  if ($ed) { $t['pro-edition'] = $ed -notlike 'Core*' }
} catch {}
try {
  # A precision touchpad is a HID digitizer collection with usage 0x0D/0x05 (same in every language).
  $pnp = @(Get-CimInstance Win32_PnPEntity -Filter "PNPClass='HIDClass' OR PNPClass='Bluetooth'" -ErrorAction Stop)
  $t.touchpad = @($pnp | Where-Object { $_.PNPClass -eq 'HIDClass' -and ((@($_.CompatibleID) -contains 'HID_DEVICE_UP:000D_U:0005') -or $_.Name -match 'touch ?pad') }).Count -gt 0
  $t.bluetooth = @($pnp | Where-Object { $_.PNPClass -eq 'Bluetooth' }).Count -gt 0
} catch {}
try {
  $t.wifi = @(Get-CimInstance -Namespace root\StandardCimv2 -ClassName MSFT_NetAdapter -Filter 'NdisPhysicalMedium = 9 AND HardwareInterface = TRUE' -ErrorAction Stop).Count -gt 0
} catch {}
'@@JSON@@'
[pscustomobject]$t | ConvertTo-Json -Compress
"#,
    );
    match ps::json_after_marker(&o.text) {
        Some(v) if v.is_object() => v,
        _ => serde_json::json!({}),
    }
}

pub fn create_restore_point() -> Result<String, String> {
    let o = ps::powershell(
        r#"
Set-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\SystemRestore' -Name SystemRestorePointCreationFrequency -Value 0 -Type DWord -ErrorAction SilentlyContinue
Enable-ComputerRestore -Drive "$env:SystemDrive\" -ErrorAction SilentlyContinue
Checkpoint-Computer -Description 'Lagless' -RestorePointType MODIFY_SETTINGS -ErrorAction Stop
'Restore point created'
"#,
    );
    if o.ok {
        Ok("Restore point created".into())
    } else {
        Err(format!("Could not create a restore point. {}", o.text.lines().next().unwrap_or("")))
    }
}

pub fn relaunch_as_admin() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = exe.to_string_lossy().to_string();
    let o = ps::powershell_env("Start-Process -FilePath $env:TF_EXE -Verb RunAs -ErrorAction Stop", &[("TF_EXE", &exe)]);
    if o.ok { Ok(()) } else { Err("Elevation was cancelled".into()) }
}

pub fn reboot(firmware: bool) -> Result<(), String> {
    let args: Vec<&str> = if firmware { vec!["/r", "/fw", "/t", "5"] } else { vec!["/r", "/t", "5"] };
    let o = ps::run("shutdown.exe", &args);
    if o.ok { Ok(()) } else { Err(o.text) }
}

/// Is this something the UI may open? Exact tools, ms-settings: pages, or plain https URLs.
fn target_allowed(t: &str) -> bool {
    const EXACT: [&str; 6] = ["sysdm.cpl", "powercfg.cpl", "devmgmt.msc", "services.msc", "rstrui.exe", "taskmgr.exe"];
    if EXACT.contains(&t) {
        return true;
    }
    if let Some(page) = t.strip_prefix("ms-settings:") {
        return page.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    }
    if let Some(rest) = t.strip_prefix("https://") {
        let host = rest.split(['/', '?', '#']).next().unwrap_or("");
        let bad = ['"', '\'', '`', '<', '>', '\\', '{', '}', '|', '^'];
        return !host.is_empty()
            && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
            && rest.chars().all(|c| c.is_ascii_graphic() && !bad.contains(&c));
    }
    false
}

pub fn open_target(target: &str) -> Result<(), String> {
    if !target_allowed(target) {
        return Err("Target not allowed".into());
    }
    // Passed as data, never formatted into the script.
    let o = ps::powershell_env("Start-Process -FilePath $env:TF_TARGET -ErrorAction Stop", &[("TF_TARGET", target)]);
    if o.ok { Ok(()) } else { Err(o.text.lines().next().unwrap_or("Could not open it").to_string()) }
}

/// PowerShell that resolves the Run key / Startup folder sources and their StartupApproved keys.
const STARTUP_SOURCES: &str = r#"
$sources = @(
  @{ id = 'hkcu';   scope = 'user';    run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run';             ap = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run' },
  @{ id = 'hklm';   scope = 'machine'; run = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run';             ap = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run' },
  @{ id = 'hklm32'; scope = 'machine'; run = 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'; ap = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32' },
  @{ id = 'fcu';    scope = 'user';    dir = [Environment]::GetFolderPath('Startup');       ap = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder' },
  @{ id = 'flm';    scope = 'machine'; dir = [Environment]::GetFolderPath('CommonStartup'); ap = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder' }
)
"#;

pub fn startup_list() -> Result<serde_json::Value, String> {
    let script = format!(
        r#"{STARTUP_SOURCES}
function Get-Exe([string]$cmd) {{
  $c = [Environment]::ExpandEnvironmentVariables($cmd).Trim()
  if ($c.StartsWith('"')) {{ $i = $c.IndexOf('"', 1); if ($i -gt 1) {{ return $c.Substring(1, $i - 1) }} else {{ return $c.Trim('"') }} }}
  $m = [regex]::Match($c, '^(.+?\.(exe|cmd|bat|lnk))', 'IgnoreCase')
  if ($m.Success) {{ return $m.Groups[1].Value }}
  return ($c -split ' ')[0]
}}
$shell = New-Object -ComObject WScript.Shell
$out = @()
foreach ($s in $sources) {{
  $items = @()
  if ($s.run) {{
    $k = Get-Item $s.run -ErrorAction SilentlyContinue
    if ($k) {{ foreach ($n in $k.GetValueNames()) {{ if ($n) {{ $items += @{{ name = $n; cmd = [string]$k.GetValue($n) }} }} }} }}
  }} elseif ($s.dir -and (Test-Path $s.dir)) {{
    foreach ($f in Get-ChildItem $s.dir -File -ErrorAction SilentlyContinue | Where-Object {{ $_.Name -ne 'desktop.ini' }}) {{
      $cmd = $f.FullName
      if ($f.Extension -eq '.lnk') {{ try {{ $l = $shell.CreateShortcut($f.FullName); $cmd = ('"' + $l.TargetPath + '" ' + $l.Arguments).Trim() }} catch {{}} }}
      $items += @{{ name = $f.Name; cmd = $cmd }}
    }}
  }}
  $ap = Get-Item $s.ap -ErrorAction SilentlyContinue
  foreach ($it in $items) {{
    $b = if ($ap) {{ $ap.GetValue($it.name) }} else {{ $null }}
    $enabled = -not ($b -is [byte[]] -and $b.Length -gt 0 -and ($b[0] % 2) -eq 1)
    $exe = Get-Exe $it.cmd
    $desc = ''; $pub = ''
    try {{ if ($exe -and (Test-Path -LiteralPath $exe)) {{ $v = (Get-Item -LiteralPath $exe).VersionInfo; $desc = $v.FileDescription; $pub = $v.CompanyName }} }} catch {{}}
    $out += [pscustomobject]@{{ source = $s.id; scope = $s.scope; name = $it.name; command = $it.cmd; description = "$desc".Trim(); publisher = "$pub".Trim(); enabled = $enabled }}
  }}
}}
'@@JSON@@'
ConvertTo-Json -Compress -InputObject @($out)
"#
    );
    let o = ps::powershell(&script);
    ps::json_after_marker(&o.text).ok_or_else(|| format!("Could not read startup apps. {}", o.text.lines().next().unwrap_or("")))
}

pub fn startup_set(source: &str, name: &str, enabled: bool) -> Result<(), String> {
    if !["hkcu", "hklm", "hklm32", "fcu", "flm"].contains(&source) {
        return Err("Unknown startup source".into());
    }
    // Names come from the registry / Startup folder, which any program can write, so they are
    // passed as environment variables and never formatted into the script.
    let script = format!(
        r#"{STARTUP_SOURCES}
$s = $sources | Where-Object {{ $_.id -eq $env:TF_SRC }}
if (-not $s) {{ throw 'Unknown startup source' }}
if (-not (Test-Path $s.ap)) {{ New-Item -Path $s.ap -Force | Out-Null }}
$bytes = if ($env:TF_ON -eq '1') {{ [byte[]](2,0,0,0,0,0,0,0,0,0,0,0) }} else {{ [byte[]](@(3,0,0,0) + [BitConverter]::GetBytes([DateTime]::Now.ToFileTime())) }}
Set-ItemProperty -LiteralPath $s.ap -Name $env:TF_NAME -Value $bytes -Type Binary -ErrorAction Stop
'ok'
"#
    );
    let o = ps::powershell_env(&script, &[("TF_SRC", source), ("TF_NAME", name), ("TF_ON", if enabled { "1" } else { "0" })]);
    if o.ok {
        Ok(())
    } else if ["denied", "Unauthorized", "not allowed"].iter().any(|w| o.text.contains(w)) {
        Err("This entry is for all users. Restart Lagless as administrator to change it.".into())
    } else {
        Err(o.text.lines().next().unwrap_or("Could not change the startup entry").to_string())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn open_target_allow_list() {
        use super::target_allowed as ok;
        assert!(ok("https://www.nvidia.com/en-us/software/nvidia-app/"));
        assert!(ok("ms-settings:windowsupdate-optionalupdates"));
        assert!(ok("services.msc"));
        assert!(ok("taskmgr.exe"));
        assert!(ok("ms-settings:display-advanced"));
        assert!(!ok("https://x.com/’; calc.exe; ’"));
        assert!(!ok("ms-settings:'; calc; '"));
        assert!(!ok("services.msc; calc.exe"));
        assert!(!ok("http://example.com"));
        assert!(!ok("https://a b"));
    }

    #[test]
    fn startup_list_reads() {
        let v = super::startup_list().expect("startup list");
        let arr = v.as_array().expect("array");
        for e in arr {
            assert!(e["name"].is_string() && e["enabled"].is_boolean() && e["source"].is_string());
        }
        eprintln!("{} startup entries", arr.len());
    }

    #[test]
    fn pc_traits_reads() {
        let v = super::pc_traits();
        for n in crate::catalog::NEEDS {
            assert!(v[*n].is_boolean(), "trait {n} missing or unknown: {v}");
        }
        eprintln!("{v}");
    }

    #[test]
    fn drivers_info_reads() {
        let v = super::drivers_info().expect("drivers");
        let d = v["drivers"].as_array().expect("array");
        assert!(d.iter().any(|x| x["kind"] == "gpu"), "{v}");
        eprintln!("{}", serde_json::to_string_pretty(&v).unwrap());
    }
}

/// Drivers worth keeping current: graphics, chipset, network and audio. Local data only.
pub fn drivers_info() -> Result<serde_json::Value, String> {
    let o = ps::powershell(
        r#"
$fmt = { param($d) if ($d) { ([datetime]$d).ToString('yyyy-MM-dd') } else { $null } }
$board = (Get-CimInstance Win32_BaseBoard).Manufacturer
$sd = @(Get-CimInstance Win32_PnPSignedDriver -ErrorAction SilentlyContinue)
$out = @()
foreach ($g in Get-CimInstance Win32_VideoController | Where-Object { $_.Name -notmatch 'Basic Display|Remote|Virtual|Parsec|Meta' }) {
  $p = ($sd | Where-Object { $_.DeviceID -eq $g.PNPDeviceID } | Select-Object -First 1).DriverProviderName
  $out += [pscustomobject]@{ kind = 'gpu'; name = $g.Name; version = $g.DriverVersion; date = (& $fmt $g.DriverDate); provider = "$p" }
}
$chip = $sd | Where-Object { $_.DeviceClass -eq 'SYSTEM' -and "$($_.DriverProviderName)" -match 'AMD|Advanced Micro|Intel' } | Sort-Object DriverDate -Descending | Select-Object -First 1
if ($chip) {
  $amd = "$($chip.DriverProviderName)" -match 'AMD|Advanced Micro'
  $out += [pscustomobject]@{ kind = 'chipset'; name = $(if ($amd) { 'AMD Chipset (Ryzen)' } else { 'Intel Chipset' }); version = $chip.DriverVersion; date = (& $fmt $chip.DriverDate); provider = "$($chip.DriverProviderName)" }
}
$nics = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | ForEach-Object InterfaceDescription)
foreach ($n in $sd | Where-Object { $_.DeviceClass -eq 'NET' -and $nics -contains $_.DeviceName }) {
  $out += [pscustomobject]@{ kind = 'network'; name = $n.DeviceName; version = $n.DriverVersion; date = (& $fmt $n.DriverDate); provider = "$($n.DriverProviderName)" }
}
$aud = $sd | Where-Object { $_.DeviceClass -eq 'MEDIA' -and "$($_.DeviceName)" -notmatch 'NVIDIA|AMD High Definition|Intel.*Display|HDMI|Virtual|Steam|Voicemeeter|VB-Audio|Microphone' -and "$($_.DriverProviderName)" -notmatch '^Microsoft$' } | Select-Object -First 1
if ($aud) { $out += [pscustomobject]@{ kind = 'audio'; name = $aud.DeviceName; version = $aud.DriverVersion; date = (& $fmt $aud.DriverDate); provider = "$($aud.DriverProviderName)" } }
'@@JSON@@'
[pscustomobject]@{ board = "$board"; drivers = @($out) } | ConvertTo-Json -Compress -Depth 4
"#,
    );
    ps::json_after_marker(&o.text).ok_or_else(|| format!("Could not read drivers. {}", o.text.lines().next().unwrap_or("")))
}

// ---------------------------------------------------------------- Lag Doctor
// One read-only scan for setup problems that cost more FPS than any tweak. Display modes, GPU
// scheduling and power come straight from Win32 (instant); everything else is one PowerShell pass
// of about two seconds. Nothing here changes the system.

#[repr(C)]
struct DisplayDevice {
    cb: u32,
    name: [u16; 32],
    string: [u16; 128],
    flags: u32,
    id: [u16; 128],
    key: [u16; 128],
}

/// DEVMODEW, display half of the unions (220 bytes).
#[repr(C)]
struct DevMode {
    device_name: [u16; 32],
    spec_version: u16,
    driver_version: u16,
    size: u16,
    driver_extra: u16,
    fields: u32,
    position: [u32; 4],
    color: i16,
    duplex: i16,
    y_resolution: i16,
    tt_option: i16,
    collate: i16,
    form_name: [u16; 32],
    log_pixels: u16,
    bits_per_pel: u32,
    width: u32,
    height: u32,
    display_flags: u32,
    frequency: u32,
    rest: [u32; 8],
}

#[repr(C)]
#[derive(Default)]
struct PowerStatus {
    ac: u8,
    battery_flag: u8,
    battery_pct: u8,
    saver: u8,
    life: u32,
    full_life: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct KmtAdapterInfo {
    adapter: u32,
    luid_low: u32,
    luid_high: i32,
    sources: u32,
    precise_present: i32,
}

#[repr(C)]
struct KmtEnumAdapters2 {
    count: u32,
    adapters: *mut KmtAdapterInfo,
}

#[repr(C)]
struct KmtQueryAdapterInfo {
    adapter: u32,
    kind: u32,
    data: *mut std::ffi::c_void,
    size: u32,
}

#[link(name = "user32")]
extern "system" {
    fn EnumDisplayDevicesW(device: *const u16, index: u32, dd: *mut DisplayDevice, flags: u32) -> i32;
    fn EnumDisplaySettingsW(device: *const u16, mode: u32, dm: *mut DevMode) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn GetSystemPowerStatus(status: *mut PowerStatus) -> i32;
}

#[link(name = "gdi32")]
extern "system" {
    fn D3DKMTEnumAdapters2(p: *mut KmtEnumAdapters2) -> i32;
    fn D3DKMTQueryAdapterInfo(p: *const KmtQueryAdapterInfo) -> i32;
    fn D3DKMTCloseAdapter(p: *const u32) -> i32;
}

fn wide(s: &[u16]) -> String {
    String::from_utf16_lossy(&s[..s.iter().position(|&c| c == 0).unwrap_or(s.len())]).trim().to_string()
}

/// One monitor on the desktop: its current mode and the fastest refresh at that resolution.
struct Display {
    code: String,
    name: String,
    width: u32,
    height: u32,
    current: u32,
    max: u32,
}

fn displays() -> Vec<Display> {
    const ATTACHED: u32 = 0x1;
    const ENUM_CURRENT: u32 = u32::MAX;
    const INTERLACED: u32 = 0x2;
    let mut out = vec![];
    for i in 0..32 {
        let mut dd: DisplayDevice = unsafe { std::mem::zeroed() };
        dd.cb = std::mem::size_of::<DisplayDevice>() as u32;
        if unsafe { EnumDisplayDevicesW(std::ptr::null(), i, &mut dd, 0) } == 0 {
            break;
        }
        if dd.flags & ATTACHED == 0 {
            continue;
        }
        let mode = |n: u32| {
            let mut dm: DevMode = unsafe { std::mem::zeroed() };
            dm.size = std::mem::size_of::<DevMode>() as u16;
            (unsafe { EnumDisplaySettingsW(dd.name.as_ptr(), n, &mut dm) } != 0).then_some(dm)
        };
        let Some(cur) = mode(ENUM_CURRENT) else { continue };
        let mut max = cur.frequency;
        for n in 0..10_000 {
            let Some(m) = mode(n) else { break };
            // Same resolution either way round (portrait screens), progressive modes only.
            let same = (m.width, m.height) == (cur.width, cur.height) || (m.height, m.width) == (cur.width, cur.height);
            if same && m.display_flags & INTERLACED == 0 {
                max = max.max(m.frequency);
            }
        }
        let mut mon: DisplayDevice = unsafe { std::mem::zeroed() };
        mon.cb = std::mem::size_of::<DisplayDevice>() as u32;
        let (code, name) = if unsafe { EnumDisplayDevicesW(dd.name.as_ptr(), 0, &mut mon, 0) } != 0 {
            // DeviceID looks like MONITOR\SAM7278\{4d36e96e-...}\0003; the middle part is the EDID code.
            (wide(&mon.id).split('\\').nth(1).unwrap_or("").to_string(), wide(&mon.string))
        } else {
            (String::new(), String::new())
        };
        out.push(Display { code, name, width: cur.width, height: cur.height, current: cur.frequency, max });
    }
    out
}

/// Hardware-accelerated GPU scheduling as the driver reports it: (supported, enabled) on any GPU.
fn gpu_scheduling() -> Option<(bool, bool)> {
    const WDDM_2_7_CAPS: u32 = 70; // KMTQAITYPE_WDDM_2_7_CAPS
    unsafe {
        let mut e = KmtEnumAdapters2 { count: 0, adapters: std::ptr::null_mut() };
        if D3DKMTEnumAdapters2(&mut e) != 0 || e.count == 0 {
            return None;
        }
        let mut list = vec![KmtAdapterInfo::default(); e.count as usize];
        e.adapters = list.as_mut_ptr();
        if D3DKMTEnumAdapters2(&mut e) != 0 {
            return None;
        }
        let (mut any, mut supported, mut enabled) = (false, false, false);
        for a in list.iter().take(e.count as usize) {
            let mut caps: u32 = 0;
            let q = KmtQueryAdapterInfo { adapter: a.adapter, kind: WDDM_2_7_CAPS, data: &mut caps as *mut u32 as *mut _, size: 4 };
            if D3DKMTQueryAdapterInfo(&q) == 0 {
                any = true;
                supported |= caps & 1 != 0; // HwSchSupported
                enabled |= caps & 2 != 0; // HwSchEnabled
            }
            D3DKMTCloseAdapter(&a.adapter);
        }
        any.then_some((supported, enabled))
    }
}

fn power_status() -> Option<PowerStatus> {
    let mut s = PowerStatus::default();
    (unsafe { GetSystemPowerStatus(&mut s) } != 0).then_some(s)
}

const DOCTOR_PS: &str = r#"
$sw = [Diagnostics.Stopwatch]::StartNew()
# CPU use: two snapshots of process CPU time about a second apart, with the other checks in between.
$t0 = @{}
foreach ($p in Get-Process) { $c = $p.TotalProcessorTime; if ($c) { $t0[$p.Id] = $c.TotalMilliseconds } }
$s0 = $sw.Elapsed.TotalMilliseconds
$r = [ordered]@{}
try {
  $mem = @(Get-CimInstance Win32_PhysicalMemory -ErrorAction Stop)
  $r.memRated = ($mem | Measure-Object Speed -Maximum).Maximum
  $r.memConfigured = ($mem | Measure-Object ConfiguredClockSpeed -Maximum).Maximum
} catch {}
try {
  if (((powercfg /getactivescheme) -join ' ') -match '([0-9a-fA-F-]{36})\s*\((.+)\)') {
    $r.planGuid = $Matches[1].ToLower(); $r.planName = $Matches[2].Trim()
    # The plan's hidden "personality": 0 power saver, 1 high performance, 2 balanced (any language).
    $q = (powercfg /qh $r.planGuid fea3413e-7e05-4911-9a71-700331f1c294 245d8541-3943-4422-b025-13a784f679b7) -join ' '
    if ($q -match ': 0x([0-9a-fA-F]{8})') { $r.planKind = [Convert]::ToInt32($Matches[1], 16) }
  }
  $ov = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Power\User\PowerSchemes' -ErrorAction SilentlyContinue).ActiveOverlayAcPowerSchemeOverlay
  if ($ov) { $r.overlay = "$ov".ToLower() }
} catch {}
$gm = Get-ItemProperty 'HKCU:\Software\Microsoft\GameBar' -ErrorAction SilentlyContinue
$r.gameMode = if ($gm -and $null -ne $gm.AutoGameModeEnabled) { [int]$gm.AutoGameModeEnabled } else { $null }
$hs = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\GraphicsDrivers' -ErrorAction SilentlyContinue).HwSchMode
$r.hagsReg = if ($null -ne $hs) { [int]$hs } else { $null }
try {
  $d = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$env:SystemDrive'" -ErrorAction Stop
  $r.drive = $env:SystemDrive; $r.diskFree = [math]::Round($d.FreeSpace / 1GB, 1); $r.diskSize = [math]::Round($d.Size / 1GB, 1)
} catch {}
try {
  $r.gpus = @(Get-CimInstance Win32_VideoController -ErrorAction Stop | Where-Object { $_.Name -notmatch 'Basic Display|Remote|Virtual|Parsec|Meta|Mirage|DisplayLink|Citrix|VMware|Hyper-V|Spacedesk' } | ForEach-Object {
    [pscustomobject]@{ name = "$($_.Name)".Trim(); days = if ($_.DriverDate) { [int]((Get-Date) - $_.DriverDate).TotalDays } else { $null } }
  })
} catch {}
$why = @()
if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') { $why += 'updates' }
if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') { $why += 'servicing' }
$pf = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager' -ErrorAction SilentlyContinue).PendingFileRenameOperations
if (@($pf | Where-Object { $_ }).Count) { $why += 'files' }
$r.reboot = $why
try {
  $dg = Get-CimInstance -Namespace root\Microsoft\Windows\DeviceGuard -ClassName Win32_DeviceGuard -ErrorAction Stop
  $r.vbs = [int]$dg.VirtualizationBasedSecurityStatus
  $r.hvci = @($dg.SecurityServicesRunning) -contains 2
} catch {}
try {
  $r.monitors = @(Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorID -ErrorAction Stop | ForEach-Object {
    [pscustomobject]@{ code = ("$($_.InstanceName)" -split '\\')[1]; name = (-join ($_.UserFriendlyName | Where-Object { $_ } | ForEach-Object { [char]$_ })).Trim() }
  })
} catch {}
$wait = 1000 - ($sw.Elapsed.TotalMilliseconds - $s0)
if ($wait -gt 0) { Start-Sleep -Milliseconds ([int]$wait) }
$span = $sw.Elapsed.TotalMilliseconds - $s0
$use = @{}; $one = @{}
foreach ($p in Get-Process) {
  if ($p.Id -eq $PID -or -not $t0.ContainsKey($p.Id)) { continue }
  $c = $p.TotalProcessorTime; if (-not $c) { continue }
  $d = $c.TotalMilliseconds - $t0[$p.Id]
  if ($d -le 0) { continue }
  $use[$p.ProcessName] = [double]$use[$p.ProcessName] + $d
  if (-not $one[$p.ProcessName]) { $one[$p.ProcessName] = $p }
}
$n = [Environment]::ProcessorCount
$r.hogs = @($use.GetEnumerator() | Where-Object { $_.Key -notmatch '^(Idle|System|Secure System|Registry|Memory Compression|lagless)$' } |
  ForEach-Object { [pscustomobject]@{ name = $_.Key; pct = [math]::Round($_.Value / $span / $n * 100) } } |
  Where-Object { $_.pct -ge 10 } | Sort-Object pct -Descending | Select-Object -First 3 | ForEach-Object {
    $desc = try { "$($one[$_.name].Description)".Trim() } catch { '' }
    [pscustomobject]@{ name = $_.name; title = $desc; pct = $_.pct }
  })
'@@JSON@@'
[pscustomobject]$r | ConvertTo-Json -Compress -Depth 4
"#;

pub fn doctor_scan() -> Result<serde_json::Value, String> {
    let t = std::time::Instant::now();
    let ps_run = std::thread::spawn(|| ps::powershell(DOCTOR_PS));
    let screens = displays();
    let sched = gpu_scheduling();
    let power = power_status();
    let laptop = pc_traits()["laptop"] == true;
    let o = ps_run.join().map_err(|_| "The scan stopped unexpectedly".to_string())?;
    let facts = ps::json_after_marker(&o.text)
        .filter(|v| v.is_object())
        .ok_or_else(|| format!("Could not scan this PC. {}", o.text.lines().next().unwrap_or("")))?;
    let findings = doctor_findings(&facts, &screens, sched, power.as_ref(), laptop);
    Ok(serde_json::json!({ "findings": findings, "ms": t.elapsed().as_millis() as u64 }))
}

fn finding(id: &str, status: &str, title: String, text: String, fix: Option<serde_json::Value>) -> serde_json::Value {
    serde_json::json!({ "id": id, "status": status, "title": title, "text": text, "fix": fix })
}

fn fix_tweak(id: &str, label: &str) -> Option<serde_json::Value> {
    Some(serde_json::json!({ "kind": "tweak", "id": id, "label": label }))
}
fn fix_open(target: &str, label: &str) -> Option<serde_json::Value> {
    Some(serde_json::json!({ "kind": "open", "target": target, "label": label }))
}
fn fix_view(view: &str, label: &str) -> Option<serde_json::Value> {
    Some(serde_json::json!({ "kind": "view", "view": view, "label": label }))
}
fn fix_reboot() -> Option<serde_json::Value> {
    Some(serde_json::json!({ "kind": "reboot", "label": "Restart" }))
}

/// Same wording as the Drivers page: "12 days", "4 months", "1.5 years".
fn age(days: u64) -> String {
    if days < 31 {
        format!("{days} day{}", if days == 1 { "" } else { "s" })
    } else if days < 365 {
        format!("{} months", (days as f64 / 30.0).round() as u64)
    } else {
        format!("{:.1} years", days as f64 / 365.0)
    }
}

fn doctor_findings(f: &serde_json::Value, screens: &[Display], sched: Option<(bool, bool)>, power: Option<&PowerStatus>, laptop: bool) -> Vec<serde_json::Value> {
    use serde_json::Value;
    let num = |k: &str| f[k].as_f64();
    let mut out = vec![];

    // 1. Refresh rate, per monitor.
    let wmi: Vec<(String, String)> = f["monitors"].as_array().map_or(vec![], |a| {
        a.iter().map(|m| (m["code"].as_str().unwrap_or("").to_string(), m["name"].as_str().unwrap_or("").to_string())).collect()
    });
    for (i, d) in screens.iter().enumerate() {
        let id = format!("monitor-{i}");
        let friendly = wmi.iter().find(|(c, n)| !d.code.is_empty() && c.eq_ignore_ascii_case(&d.code) && !n.is_empty()).map(|(_, n)| n.clone());
        let name = friendly.unwrap_or_else(|| {
            if d.name.is_empty() || d.name.contains("Generic") { format!("Display {}", i + 1) } else { d.name.clone() }
        });
        let res = format!("{}x{}", d.width, d.height);
        if d.current <= 1 {
            out.push(finding(&id, "unknown", format!("{name}: refresh rate unknown"), "Windows didn't report the current refresh rate.".into(), None));
        } else if d.max > d.current + 1 {
            let st = if d.current as f64 * 1.2 <= d.max as f64 { "bad" } else { "warn" };
            out.push(finding(&id, st, format!("{name} runs at {} Hz, not {} Hz", d.current, d.max),
                format!("It supports {} Hz at {res}. Pick it under Advanced display, Choose a refresh rate.", d.max),
                fix_open("ms-settings:display-advanced", "Display settings")));
        } else {
            out.push(finding(&id, "ok", format!("{name} runs at {} Hz", d.current), format!("The fastest refresh rate it supports at {res}."), None));
        }
    }

    // 2. RAM speed vs rated (XMP / EXPO), same logic as the BIOS page.
    match (num("memRated").filter(|v| *v > 0.0), num("memConfigured").filter(|v| *v > 0.0)) {
        (Some(rated), Some(cur)) => {
            const JEDEC: [f64; 9] = [1600.0, 2133.0, 2400.0, 2666.0, 2933.0, 3200.0, 4800.0, 5200.0, 5600.0];
            if cur < rated && !laptop {
                out.push(finding("ram", "bad", "RAM runs below its rated speed".into(),
                    format!("It runs at {cur} MT/s but is rated for {rated} MT/s. Turn on XMP or EXPO in BIOS."), fix_view("bios", "BIOS guide")));
            } else if laptop {
                out.push(finding("ram", "ok", format!("RAM runs at {cur} MT/s"), "Laptops set memory speed themselves, so there's nothing to change.".into(), None));
            } else if JEDEC.contains(&cur) {
                out.push(finding("ram", "info", format!("RAM runs at a standard {cur} MT/s"),
                    "If your RAM kit is rated faster, turn on XMP or EXPO in BIOS.".into(), fix_view("bios", "BIOS guide")));
            } else {
                out.push(finding("ram", "ok", "RAM runs at full speed".into(), format!("{cur} MT/s, above standard speeds. XMP or EXPO looks on."), None));
            }
        }
        _ => out.push(finding("ram", "unknown", "Couldn't read RAM speed".into(), "Windows didn't report memory speeds.".into(), None)),
    }

    // 3. Power plan (and Windows 11's power mode slider).
    let guid = f["planGuid"].as_str().unwrap_or("");
    let plan = f["planName"].as_str().unwrap_or("Current");
    let kind = f["planKind"].as_i64().or(match guid {
        "a1841308-3541-4fab-bc81-f71556f20b4a" => Some(0),
        "8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c" | "e9a42b02-d5df-448d-aa00-03f14749eb61" => Some(1),
        "381b4222-f694-41f0-9685-ff5bb260df2e" => Some(2),
        _ => None,
    });
    if guid.is_empty() {
        out.push(finding("power", "unknown", "Couldn't read the power plan".into(), "powercfg didn't answer.".into(), None));
    } else if kind == Some(0) {
        out.push(finding("power", "bad", "Power saver plan is on".into(), "It caps CPU speed to save energy. Switch to a performance plan.".into(), fix_tweak("power_ultimate", "Switch plan")));
    } else if f["overlay"] == "961cc777-2547-4f9d-8174-7d86181b8a7a" {
        out.push(finding("power", "bad", "Power mode is Best power efficiency".into(), "Windows holds the CPU back in this mode. Set Power mode to Best performance.".into(), fix_open("ms-settings:powersleep", "Power settings")));
    } else if kind == Some(2) {
        out.push(finding("power", "warn", format!("{plan} power plan is on"), "It parks CPU cores and drops clocks between frames, which adds small stutters.".into(), fix_tweak("power_ultimate", "Switch plan")));
    } else {
        out.push(finding("power", "ok", format!("{plan} power plan is on"), "Your CPU can run at full speed.".into(), None));
    }

    // 4. Game Mode (missing value = Windows default, on).
    if f["gameMode"] == 0 {
        out.push(finding("game-mode", "warn", "Game Mode is off".into(), "Windows gives games less priority and may install drivers while you play.".into(), fix_tweak("fse_game_mode", "Turn on")));
    } else {
        out.push(finding("game-mode", "ok", "Game Mode is on".into(), "Windows puts the game first while you play.".into(), None));
    }

    // 5. Hardware-accelerated GPU scheduling.
    let set = f["hagsReg"] == 2;
    match sched {
        Some((false, _)) => out.push(finding("hags", "ok", "GPU scheduling not offered here".into(), "Your GPU or driver doesn't support hardware-accelerated GPU scheduling. Nothing to do.".into(), None)),
        Some((true, true)) => out.push(finding("hags", "ok", "Hardware GPU scheduling is on".into(), "The GPU manages its own memory queue for lower latency.".into(), None)),
        Some((true, false)) if set => out.push(finding("hags", "warn", "GPU scheduling turns on after a restart".into(), "It's switched on, but Windows needs a restart to use it.".into(), fix_reboot())),
        Some((true, false)) => out.push(finding("hags", "warn", "Hardware GPU scheduling is off".into(), "Your GPU supports it. It lowers latency and DLSS Frame Generation needs it.".into(), fix_tweak("gpu_hags", "Turn on"))),
        None if set => out.push(finding("hags", "ok", "Hardware GPU scheduling is on".into(), "The GPU manages its own memory queue for lower latency.".into(), None)),
        None => out.push(finding("hags", "unknown", "Couldn't check GPU scheduling".into(), "The graphics driver didn't answer.".into(), None)),
    }

    // 6. System drive space.
    let drive = f["drive"].as_str().unwrap_or("C:");
    match (num("diskFree"), num("diskSize").filter(|v| *v > 0.0)) {
        (Some(free), Some(size)) => {
            let pct = free / size;
            let st = if free < 10.0 || pct < 0.05 { "bad" } else if free < 20.0 || pct < 0.10 { "warn" } else { "ok" };
            if st == "ok" {
                out.push(finding("disk", "ok", format!("{drive} has room to spare"), format!("{free} GB free of {size} GB."), None));
            } else {
                out.push(finding("disk", st, format!("{drive} is almost full"),
                    format!("Only {free} GB free of {size} GB. Windows and games stutter when the system drive runs low."), fix_view("cleaner", "Open Cleaner")));
            }
        }
        _ => out.push(finding("disk", "unknown", format!("Couldn't read free space on {drive}"), "Windows didn't report the drive size.".into(), None)),
    }

    // 7. Graphics driver age (Drivers page flags GPU drivers older than 3 months).
    let gpus: Vec<&Value> = f["gpus"].as_array().map_or(vec![], |a| a.iter().collect());
    let discrete: Vec<&Value> = gpus.iter().copied().filter(|g| {
        let n = g["name"].as_str().unwrap_or("");
        n.contains("NVIDIA") || n.contains("Radeon RX") || n.contains("Radeon Pro") || n.contains("Arc")
    }).collect();
    let pool = if discrete.is_empty() { &gpus } else { &discrete };
    match pool.iter().filter(|g| g["days"].is_u64()).max_by_key(|g| g["days"].as_u64()) {
        Some(g) => {
            let days = g["days"].as_u64().unwrap_or(0);
            let name = g["name"].as_str().unwrap_or("Graphics card");
            let st = if days > 365 { "bad" } else if days > 90 { "warn" } else { "ok" };
            if st == "ok" {
                out.push(finding("gpu-driver", "ok", "Graphics driver is recent".into(), format!("{name}, released {} ago.", age(days)), None));
            } else {
                out.push(finding("gpu-driver", st, format!("Graphics driver is {} old", age(days)),
                    format!("{name}. Newer drivers fix stutter and add per-game fixes."), fix_view("drivers", "Open Drivers")));
            }
        }
        None => out.push(finding("gpu-driver", "unknown", "Couldn't read the graphics driver".into(), "No graphics driver date was found.".into(), None)),
    }

    // 8. Pending restart.
    let why: Vec<&str> = f["reboot"].as_array().map_or(vec![], |a| a.iter().filter_map(|v| v.as_str()).collect());
    if why.is_empty() {
        out.push(finding("reboot", "ok", "No restart pending".into(), "Windows isn't waiting to finish an update.".into(), None));
    } else if why.iter().any(|w| *w != "files") {
        out.push(finding("reboot", "warn", "Windows is waiting to restart".into(), "Updates are half installed and can keep working in the background until you restart.".into(), fix_reboot()));
    } else {
        out.push(finding("reboot", "warn", "A restart is pending".into(), "An install or update is waiting for a restart to finish.".into(), fix_reboot()));
    }

    // 9. Battery (only on PCs that have one).
    if let Some(p) = power.filter(|p| p.battery_flag != 128 && p.battery_flag != 255) {
        if p.ac == 0 {
            out.push(finding("battery", "bad", "Running on battery".into(), "Laptops cut CPU and GPU power on battery. Plug in to play.".into(), None));
        } else if p.saver == 1 {
            out.push(finding("battery", "bad", "Battery saver is on".into(), "It slows the CPU and background work. Turn it off while you play.".into(), fix_open("ms-settings:batterysaver", "Battery settings")));
        } else {
            out.push(finding("battery", "ok", "Plugged in".into(), "Full power is available.".into(), None));
        }
    }

    // 10. VBS / Memory Integrity: information only.
    match (f["vbs"].as_i64(), f["hvci"].as_bool()) {
        (Some(2), Some(true)) => out.push(finding("vbs", "info", "Memory Integrity is on".into(),
            "It guards Windows against bad drivers and can cost some FPS. Lagless leaves security choices to you.".into(), None)),
        (Some(2), _) => out.push(finding("vbs", "info", "Virtualization-based security is on".into(),
            "It isolates parts of Windows and can cost some FPS. Lagless leaves security choices to you.".into(), None)),
        (Some(_), _) => out.push(finding("vbs", "ok", "Memory Integrity is off".into(), "No virtualization overhead on this PC.".into(), None)),
        _ => out.push(finding("vbs", "unknown", "Couldn't check Memory Integrity".into(), "Windows didn't report its security features.".into(), None)),
    }

    // 11. Background apps using the CPU right now.
    match f["hogs"].as_array() {
        Some(h) if !h.is_empty() => {
            let label = |x: &Value| {
                let t = x["title"].as_str().unwrap_or("");
                if t.is_empty() { x["name"].as_str().unwrap_or("?").to_string() } else { t.to_string() }
            };
            let top = h.iter().filter_map(|x| x["pct"].as_u64()).max().unwrap_or(0);
            let st = if top >= 25 { "bad" } else { "warn" };
            let list = h.iter().map(|x| format!("{} {}%", label(x), x["pct"].as_u64().unwrap_or(0))).collect::<Vec<_>>().join(", ");
            let title = if h.len() == 1 { format!("{} is using {}% CPU", label(&h[0]), top) } else { format!("{} apps are busy in the background", h.len()) };
            out.push(finding("cpu", st, title, format!("{list}. Close what you don't need before you play."), fix_open("taskmgr.exe", "Task Manager")));
        }
        Some(_) => out.push(finding("cpu", "ok", "No app is hogging the CPU".into(), "Nothing used more than 10% CPU during the scan.".into(), None)),
        None => out.push(finding("cpu", "unknown", "Couldn't measure CPU use".into(), "Windows didn't report process times.".into(), None)),
    }
    out
}

#[cfg(test)]
mod doctor_tests {
    use super::*;

    #[test]
    fn struct_sizes_match_win32() {
        assert_eq!(std::mem::size_of::<DevMode>(), 220);
        assert_eq!(std::mem::size_of::<DisplayDevice>(), 840);
        assert_eq!(std::mem::size_of::<PowerStatus>(), 12);
        assert_eq!(std::mem::size_of::<KmtAdapterInfo>(), 20);
    }

    #[test]
    fn findings_flag_known_problems() {
        let facts = serde_json::json!({
            "memRated": 6000, "memConfigured": 4800, "planGuid": "381b4222-f694-41f0-9685-ff5bb260df2e", "planName": "Balanced", "planKind": 2,
            "gameMode": 0, "hagsReg": 1, "drive": "C:", "diskFree": 12.5, "diskSize": 200.0,
            "gpus": [{ "name": "Intel(R) UHD Graphics", "days": 900 }, { "name": "NVIDIA GeForce RTX 4070", "days": 200 }],
            "reboot": ["updates"], "vbs": 2, "hvci": true, "monitors": [{ "code": "AUS27F1", "name": "ROG XG27" }],
            "hogs": [{ "name": "chrome", "title": "Google Chrome", "pct": 31 }]
        });
        let screens = [Display { code: "AUS27F1".into(), name: "Generic PnP Monitor".into(), width: 2560, height: 1440, current: 60, max: 165 }];
        let power = PowerStatus { ac: 0, battery_flag: 1, ..Default::default() };
        let v = doctor_findings(&facts, &screens, Some((true, false)), Some(&power), false);
        let st = |id: &str| v.iter().find(|x| x["id"] == id).map(|x| x["status"].as_str().unwrap().to_string()).unwrap_or_default();
        assert_eq!(st("monitor-0"), "bad");
        assert!(v[0]["title"].as_str().unwrap().starts_with("ROG XG27 runs at 60 Hz"));
        assert_eq!(st("ram"), "bad");
        assert_eq!(st("power"), "warn");
        assert_eq!(st("game-mode"), "warn");
        assert_eq!(st("hags"), "warn");
        assert_eq!(st("disk"), "warn");
        assert_eq!(st("gpu-driver"), "warn", "the discrete GPU's driver is the one judged");
        assert_eq!(st("reboot"), "warn");
        assert_eq!(st("battery"), "bad");
        assert_eq!(st("vbs"), "info");
        assert_eq!(st("cpu"), "bad");
        let fix = |id: &str| v.iter().find(|x| x["id"] == id).unwrap()["fix"].clone();
        assert_eq!(fix("game-mode")["id"], "fse_game_mode");
        assert_eq!(fix("hags")["id"], "gpu_hags");
        assert_eq!(fix("power")["id"], "power_ultimate");
        for x in &v {
            if x["fix"]["kind"] == "open" {
                assert!(target_allowed(x["fix"]["target"].as_str().unwrap()), "{x}");
            }
            let t = format!("{}{}", x["title"], x["text"]);
            assert!(!t.contains('\u{2014}'), "no em dashes in UI text: {t}");
        }
    }

    #[test]
    fn findings_all_clear() {
        let facts = serde_json::json!({
            "memRated": 4800, "memConfigured": 6000, "planGuid": "8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c", "planName": "High performance", "planKind": 1,
            "gameMode": null, "hagsReg": 2, "drive": "C:", "diskFree": 400.0, "diskSize": 1000.0,
            "gpus": [{ "name": "AMD Radeon RX 7800 XT", "days": 20 }], "reboot": [], "vbs": 0, "hvci": false, "monitors": [], "hogs": []
        });
        let screens = [Display { code: String::new(), name: String::new(), width: 1920, height: 1080, current: 144, max: 144 }];
        let power = PowerStatus { battery_flag: 128, ..Default::default() };
        let v = doctor_findings(&facts, &screens, Some((true, true)), Some(&power), false);
        assert!(v.iter().all(|x| x["status"] == "ok"), "{v:#?}");
        assert!(!v.iter().any(|x| x["id"] == "battery"), "no battery row on a desktop");
        assert_eq!(v[0]["title"], "Display 1 runs at 144 Hz");
    }

    #[test]
    fn doctor_scan_reads() {
        let t = std::time::Instant::now();
        let v = doctor_scan().expect("scan");
        let ms = t.elapsed().as_millis();
        let f = v["findings"].as_array().expect("findings");
        assert!(f.len() >= 9, "{v}");
        for x in f {
            assert!(["ok", "warn", "bad", "info", "unknown"].contains(&x["status"].as_str().unwrap()), "{x}");
        }
        eprintln!("{ms} ms\n{}", serde_json::to_string_pretty(&v).unwrap());
        assert!(ms < 6000, "scan took {ms} ms");
    }
}
