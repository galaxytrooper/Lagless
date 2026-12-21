# Lagless helper functions, prepended to every script the app runs.
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$TF = $env:TF_STATE

# ---------- Cleaning ----------
function TF-Clear([string[]]$Paths) {
  $freed = [int64]0
  foreach ($p in $Paths) {
    foreach ($item in @(Get-ChildItem -Path $p -Force -ErrorAction SilentlyContinue)) {
      $size = if ($item.PSIsContainer) {
        [int64](Get-ChildItem -LiteralPath $item.FullName -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
      } else { [int64]$item.Length }
      Remove-Item -LiteralPath $item.FullName -Recurse -Force -ErrorAction SilentlyContinue
      if (-not (Test-Path -LiteralPath $item.FullName)) { $freed += $size }
    }
  }
  return $freed
}
function TF-Freed([int64]$Bytes) { 'Freed {0:N1} MB' -f ($Bytes / 1MB) }

# ---------- Power plan settings (backed up per setting) ----------
function TF-PwrGet($Sub, $Set) {
  $o = (powercfg /qh SCHEME_CURRENT $Sub $Set 2>$null) -join "`n"
  $m = [regex]::Matches($o, '0x[0-9a-fA-F]{8}')
  if ($m.Count -lt 2) { return $null }
  return @([Convert]::ToInt64($m[$m.Count - 2].Value, 16), [Convert]::ToInt64($m[$m.Count - 1].Value, 16))
}
function TF-PwrActive {
  $m = [regex]::Match(((powercfg /getactivescheme) -join ' '), '[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}')
  if ($m.Success) { $m.Value } else { $null }
}
# The backup remembers which plan it came from, so a revert writes the old values back into
# that plan even if another plan (e.g. Lagless Ultimate) is active by then.
function TF-PwrSet($Sub, $Set, $Value) {
  $f = Join-Path $TF "pwr_$Set.json"
  if (-not (Test-Path $f)) {
    $c = TF-PwrGet $Sub $Set
    if ($c) { [pscustomobject]@{ scheme = (TF-PwrActive); ac = $c[0]; dc = $c[1] } | ConvertTo-Json -Compress | Set-Content $f }
  }
  powercfg /setacvalueindex SCHEME_CURRENT $Sub $Set $Value | Out-Null
  powercfg /setdcvalueindex SCHEME_CURRENT $Sub $Set $Value | Out-Null
  powercfg /setactive SCHEME_CURRENT | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "powercfg could not change setting $Set" }
}
function TF-PwrRestore($Sub, $Set, $Fallback) {
  $f = Join-Path $TF "pwr_$Set.json"
  $ac = $Fallback; $dc = $Fallback; $scheme = 'SCHEME_CURRENT'
  if (Test-Path $f) {
    $c = Get-Content $f -Raw | ConvertFrom-Json
    if ($c -is [array]) { $ac = $c[0]; $dc = $c[1] }   # older backups: [ac, dc]
    else { $ac = $c.ac; $dc = $c.dc; if ($c.scheme) { $scheme = $c.scheme } }
  }
  # If the original plan was deleted, fall back to the active plan.
  if ($scheme -ne 'SCHEME_CURRENT' -and -not ((powercfg /list) -match $scheme)) { $scheme = 'SCHEME_CURRENT' }
  powercfg /setacvalueindex $scheme $Sub $Set $ac | Out-Null
  powercfg /setdcvalueindex $scheme $Sub $Set $dc | Out-Null
  if ($scheme -eq 'SCHEME_CURRENT' -or $scheme -eq (TF-PwrActive)) { powercfg /setactive SCHEME_CURRENT | Out-Null }
  if (Test-Path $f) { Remove-Item $f -Force }
}
function TF-PwrIs($Sub, $Set, $Value) {
  $c = TF-PwrGet $Sub $Set
  if ($null -eq $c) { return 'na' }
  return ($c[0] -eq $Value)
}

# ---------- MSI (message signaled interrupts) per device class ----------
function TF-PciDevices($Class) {
  @(Get-PnpDevice -Class $Class -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -like 'PCI\*' })
}
function TF-MsiKey($Dev) {
  "HKLM:\SYSTEM\CurrentControlSet\Enum\$($Dev.InstanceId)\Device Parameters\Interrupt Management\MessageSignaledInterruptProperties"
}
function TF-MsiOn($Class) {
  $f = Join-Path $TF "msi_$Class.json"; $list = @()
  foreach ($d in (TF-PciDevices $Class)) {
    $k = TF-MsiKey $d
    $old = (Get-ItemProperty -Path $k -Name MSISupported -ErrorAction SilentlyContinue).MSISupported
    $list += [pscustomobject]@{ k = $k; v = $old }
    if (-not (Test-Path $k)) { New-Item -Path $k -Force | Out-Null }
    Set-ItemProperty -Path $k -Name MSISupported -Value 1 -Type DWord -ErrorAction Stop
    "MSI enabled: $($d.FriendlyName)"
  }
  if ($list.Count -eq 0) { throw "No PCI devices of class $Class found" }
  if (-not (Test-Path $f)) { ConvertTo-Json @($list) -Compress | Set-Content $f }
}
function TF-MsiOff($Class) {
  $f = Join-Path $TF "msi_$Class.json"
  if (-not (Test-Path $f)) { return 'Nothing to restore' }
  # No @() here: Windows PowerShell 5.1's ConvertFrom-Json emits a JSON array as one Object[],
  # and @() would wrap it so the loop ran once with $e set to the whole array.
  $failed = 0
  foreach ($e in (Get-Content $f -Raw | ConvertFrom-Json)) {
    try {
      if ($null -eq $e.v) { Remove-ItemProperty -Path $e.k -Name MSISupported -ErrorAction SilentlyContinue }
      else { Set-ItemProperty -Path $e.k -Name MSISupported -Value $e.v -Type DWord -ErrorAction Stop }
    } catch { $failed++; Write-Warning "Could not restore $($e.k): $($_.Exception.Message)" }
  }
  # Keep the backup if anything failed, so the next revert can try again.
  if ($failed) { throw "Could not restore MSI mode on $failed device(s)" }
  Remove-Item $f -Force
}
function TF-MsiIs($Class) {
  $devs = TF-PciDevices $Class
  if ($devs.Count -eq 0) { return 'na' }
  foreach ($d in $devs) {
    if ((Get-ItemProperty -Path (TF-MsiKey $d) -Name MSISupported -ErrorAction SilentlyContinue).MSISupported -ne 1) { return $false }
  }
  return $true
}

# ---------- GPU driver class keys ----------
function TF-GpuKeys($Vendor) {
  Get-ChildItem 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue |
    Where-Object { $_.PSChildName -match '^\d{4}$' } |
    Where-Object { $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue; ("$($p.ProviderName) $($p.DriverDesc)") -match $Vendor }
}
function TF-GpuSet($Vendor, $Name, $Value) {
  $keys = @(TF-GpuKeys $Vendor)
  if ($keys.Count -eq 0) { throw "No $Vendor GPU driver found" }
  foreach ($k in $keys) { Set-ItemProperty -Path $k.PSPath -Name $Name -Value $Value -Type DWord -ErrorAction Stop }
  "Updated $($keys.Count) driver key(s)"
}
function TF-GpuDel($Vendor, $Name) {
  foreach ($k in @(TF-GpuKeys $Vendor)) { Remove-ItemProperty -Path $k.PSPath -Name $Name -ErrorAction SilentlyContinue }
}
function TF-GpuIs($Vendor, $Name, $Value) {
  $keys = @(TF-GpuKeys $Vendor)
  if ($keys.Count -eq 0) { return 'na' }
  foreach ($k in $keys) { if ((Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue).$Name -ne $Value) { return $false } }
  return $true
}

# ---------- Scheduled tasks ----------
function TF-TasksSet([string[]]$Tasks, [bool]$Enable) {
  foreach ($t in $Tasks) {
    $path = '\' + (Split-Path $t -Parent) + '\'; $name = Split-Path $t -Leaf
    $task = Get-ScheduledTask -TaskPath $path -TaskName $name -ErrorAction SilentlyContinue
    if ($task) { if ($Enable) { $task | Enable-ScheduledTask | Out-Null } else { $task | Disable-ScheduledTask | Out-Null } }
  }
}
function TF-TasksOff([string[]]$Tasks) {
  $found = $false
  foreach ($t in $Tasks) {
    $path = '\' + (Split-Path $t -Parent) + '\'; $name = Split-Path $t -Leaf
    $task = Get-ScheduledTask -TaskPath $path -TaskName $name -ErrorAction SilentlyContinue
    if ($task) { $found = $true; if ($task.State -ne 'Disabled') { return $false } }
  }
  if (-not $found) { return 'na' }
  return $true
}

# ---------- Network adapters ----------
function TF-NicProp($Keyword, $Value) {
  $n = 0
  foreach ($p in @(Get-NetAdapterAdvancedProperty -Name * -RegistryKeyword $Keyword -ErrorAction SilentlyContinue)) {
    $f = Join-Path $TF ("nic_" + ($Keyword -replace '[^A-Za-z0-9]', '') + "_" + ($p.Name -replace '[^A-Za-z0-9]', '') + ".txt")
    if (-not (Test-Path $f)) { Set-Content $f ([string]($p.RegistryValue | Select-Object -First 1)) }
    Set-NetAdapterAdvancedProperty -Name $p.Name -RegistryKeyword $Keyword -RegistryValue $Value -NoRestart -ErrorAction SilentlyContinue
    $n++
  }
  if ($n -eq 0) { throw "No adapter supports $Keyword" }
  "Updated $n adapter(s); the change applies after the adapter restarts or Windows reboots"
}
function TF-NicRestore($Keyword) {
  foreach ($p in @(Get-NetAdapterAdvancedProperty -Name * -RegistryKeyword $Keyword -ErrorAction SilentlyContinue)) {
    $f = Join-Path $TF ("nic_" + ($Keyword -replace '[^A-Za-z0-9]', '') + "_" + ($p.Name -replace '[^A-Za-z0-9]', '') + ".txt")
    if (Test-Path $f) {
      Set-NetAdapterAdvancedProperty -Name $p.Name -RegistryKeyword $Keyword -RegistryValue (Get-Content $f -Raw).Trim() -NoRestart -ErrorAction SilentlyContinue
      Remove-Item $f -Force
    }
  }
}
function TF-NicIs($Keyword, $Value) {
  $props = @(Get-NetAdapterAdvancedProperty -Name * -RegistryKeyword $Keyword -ErrorAction SilentlyContinue)
  if ($props.Count -eq 0) { return 'na' }
  foreach ($p in $props) { if ([string]($p.RegistryValue | Select-Object -First 1) -ne [string]$Value) { return $false } }
  return $true
}
