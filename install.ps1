# Lagless installer
#   irm https://raw.githubusercontent.com/galaxytrooper/Lagless/main/install.ps1 | iex
# Downloads the latest Lagless.exe from GitHub Releases, verifies its SHA-256 against the
# release, installs it for the current user and adds Start menu and desktop shortcuts.
# Uninstall: run the same command with -Uninstall, or delete %LOCALAPPDATA%\Programs\Lagless.

param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repo = 'galaxytrooper/Lagless'
$dir = Join-Path $env:LOCALAPPDATA 'Programs\Lagless'
$exe = Join-Path $dir 'Lagless.exe'
$startLnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Lagless.lnk'
$deskLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Lagless.lnk'

function Say($msg, $color = 'Gray') { Write-Host "  $msg" -ForegroundColor $color }

Write-Host ''
Write-Host '  Lagless' -ForegroundColor Cyan -NoNewline; Write-Host ' installer' -ForegroundColor DarkGray
Write-Host ''

if ($Uninstall) {
  Get-Process Lagless -ErrorAction SilentlyContinue | Stop-Process -Force
  Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $startLnk, $deskLnk -Force -ErrorAction SilentlyContinue
  Say 'Lagless was removed. Your tweak backups stay in %LOCALAPPDATA%\Lagless.' Green
  return
}

if ([Environment]::OSVersion.Version.Major -lt 10) { throw 'Lagless needs Windows 10 or 11.' }
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

Say 'Finding the latest release...'
$rel = Invoke-RestMethod "https://api.github.com/repos/$repo/releases/latest" -Headers @{ 'User-Agent' = 'Lagless-Installer' }
$asset = $rel.assets | Where-Object { $_.name -eq 'Lagless.exe' } | Select-Object -First 1
if (-not $asset) { throw "The latest release ($($rel.tag_name)) has no Lagless.exe." }

New-Item -ItemType Directory -Force $dir | Out-Null
$tmp = Join-Path $env:TEMP "Lagless-$([guid]::NewGuid().ToString('N')).exe"
Say "Downloading Lagless $($rel.tag_name)..."
Invoke-WebRequest $asset.browser_download_url -OutFile $tmp -UseBasicParsing

# Verify against the SHA-256 GitHub records for the release asset (or the SHA256SUMS.txt asset).
$want = $null
if ($asset.digest -match '^sha256:([0-9a-fA-F]{64})$') { $want = $Matches[1] }
else {
  $sums = $rel.assets | Where-Object { $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1
  if ($sums) {
    $line = (Invoke-RestMethod $sums.browser_download_url) -split "`n" | Where-Object { $_ -match 'Lagless\.exe' } | Select-Object -First 1
    if ($line -match '([0-9a-fA-F]{64})') { $want = $Matches[1] }
  }
}
$got = (Get-FileHash $tmp -Algorithm SHA256).Hash
if ($want -and $got -ne $want.ToUpper()) { Remove-Item $tmp -Force; throw 'Download check failed (SHA-256 mismatch). Nothing was installed.' }
if ($want) { Say 'Download verified (SHA-256).' DarkGray }

Get-Process Lagless -ErrorAction SilentlyContinue | Stop-Process -Force
Move-Item $tmp $exe -Force
Unblock-File $exe -ErrorAction SilentlyContinue

$sh = New-Object -ComObject WScript.Shell
foreach ($l in @($startLnk, $deskLnk)) {
  $s = $sh.CreateShortcut($l); $s.TargetPath = $exe; $s.WorkingDirectory = $dir; $s.IconLocation = "$exe,0"; $s.Description = 'Lagless: Windows tweaks for maximum FPS'; $s.Save()
}

Say "Installed to $dir" Green
Say 'Shortcuts added to the Start menu and desktop.' DarkGray
Write-Host ''
Start-Process $exe
