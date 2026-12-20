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
    const EXACT: [&str; 5] = ["sysdm.cpl", "powercfg.cpl", "devmgmt.msc", "services.msc", "rstrui.exe"];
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
