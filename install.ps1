# Lagless installer
#
# Install or update:
#   irm https://raw.githubusercontent.com/galaxytrooper/Lagless/main/install.ps1 | iex
# Uninstall:
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/galaxytrooper/Lagless/main/install.ps1))) -Uninstall
#
# Downloads the latest Lagless.exe from GitHub Releases, verifies its SHA-256 against the
# release, installs it for the current user (no admin needed) and adds Start menu and
# desktop shortcuts. Everything runs inside one script block, so your PowerShell session's
# settings are left as they were.

& {
  param([switch]$Uninstall)

  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $repo = 'galaxytrooper/Lagless'
  $dir = Join-Path $env:LOCALAPPDATA 'Programs\Lagless'
  $exe = Join-Path $dir 'Lagless.exe'
  $startLnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Lagless.lnk'
  $deskLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Lagless.lnk'

  function Say($msg, $color = 'Gray') { Write-Host "  $msg" -ForegroundColor $color }

  # Closes running Lagless windows and reports whether the installed exe is free to replace.
  # A copy we can't close (e.g. running as administrator) only matters if it locks that file.
  function Stop-Lagless {
    foreach ($p in @(Get-Process -Name Lagless -ErrorAction SilentlyContinue)) {
      try { $p.Kill(); [void]$p.WaitForExit(5000) } catch {}
    }
    if (-not (Test-Path $exe)) { return $true }
    for ($i = 0; $i -lt 10; $i++) {
      try { [IO.File]::Open($exe, 'Open', 'ReadWrite', 'None').Close(); return $true } catch { Start-Sleep -Milliseconds 300 }
    }
    return $false
  }

  Write-Host ''
  Write-Host '  Lagless' -ForegroundColor Cyan -NoNewline; Write-Host ' installer' -ForegroundColor DarkGray
  Write-Host ''

  try {
    if ($Uninstall) {
      if (-not (Stop-Lagless)) { Say 'Lagless is still open (probably as administrator). Close it, then run this again.' Yellow; return }
      Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
      Remove-Item $startLnk, $deskLnk -Force -ErrorAction SilentlyContinue
      if (Test-Path $exe) { Say "Couldn't remove $dir. Close Lagless and try again." Yellow; return }
      Say 'Lagless was removed. Your tweak backups stay in %LOCALAPPDATA%\Lagless.' Green
      return
    }

    if ([Environment]::OSVersion.Version.Major -lt 10) { throw 'Lagless needs Windows 10 or 11.' }
    # Old .NET defaults may lack TLS 1.2. Add it only then, and put the setting back afterwards
    # (it is process-wide, so it would otherwise outlive this script in your session).
    $tlsBefore = [Net.ServicePointManager]::SecurityProtocol
    if ([int]$tlsBefore -ne 0 -and -not ($tlsBefore -band [Net.SecurityProtocolType]::Tls12)) {
      [Net.ServicePointManager]::SecurityProtocol = $tlsBefore -bor [Net.SecurityProtocolType]::Tls12
    }

    Say 'Finding the latest release...'
    $rel = Invoke-RestMethod "https://api.github.com/repos/$repo/releases/latest" -Headers @{ 'User-Agent' = 'Lagless-Installer' }
    $asset = $rel.assets | Where-Object { $_.name -eq 'Lagless.exe' } | Select-Object -First 1
    if (-not $asset) { throw "The latest release ($($rel.tag_name)) has no Lagless.exe." }

    # Expected SHA-256: GitHub's own digest for the asset, else the release's SHA256SUMS.txt.
    $want = $null
    if ("$($asset.digest)" -match '^sha256:([0-9a-fA-F]{64})$') { $want = $Matches[1] }
    else {
      $sums = $rel.assets | Where-Object { $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1
      if ($sums) {
        $line = ((Invoke-RestMethod $sums.browser_download_url -Headers @{ 'User-Agent' = 'Lagless-Installer' }) -split "`n") | Where-Object { $_ -match 'Lagless\.exe' } | Select-Object -First 1
        if ($line -match '([0-9a-fA-F]{64})') { $want = $Matches[1] }
      }
    }
    if (-not $want) { throw 'The release has no checksum to verify the download against, so nothing was installed.' }

    New-Item -ItemType Directory -Force $dir | Out-Null
    $tmp = Join-Path $env:TEMP "Lagless-$([guid]::NewGuid().ToString('N')).exe"
    try {
      Say "Downloading Lagless $($rel.tag_name)..."
      Invoke-WebRequest $asset.browser_download_url -OutFile $tmp -UseBasicParsing -Headers @{ 'User-Agent' = 'Lagless-Installer' }
      if ((Get-FileHash $tmp -Algorithm SHA256).Hash -ne $want.ToUpperInvariant()) {
        throw 'Download check failed (SHA-256 mismatch), so nothing was installed.'
      }
      Say 'Download verified (SHA-256).' DarkGray

      if (-not (Stop-Lagless)) { throw 'Lagless is still open (probably as administrator). Close it, then run this again.' }
      Move-Item $tmp $exe -Force
    } finally {
      if (Test-Path $tmp) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
      if ($null -ne $tlsBefore) { [Net.ServicePointManager]::SecurityProtocol = $tlsBefore }
    }
    Unblock-File $exe -ErrorAction SilentlyContinue

    $sh = New-Object -ComObject WScript.Shell
    foreach ($l in @($startLnk, $deskLnk)) {
      $s = $sh.CreateShortcut($l)
      $s.TargetPath = $exe; $s.WorkingDirectory = $dir; $s.IconLocation = "$exe,0"
      $s.Description = 'Lagless: Windows tweaks for maximum FPS'
      $s.Save()
    }

    Say "Installed to $dir" Green
    Say 'Shortcuts added to the Start menu and desktop.' DarkGray
    Write-Host ''
    try { Start-Process $exe } catch { Say "Installed, but Windows didn't let it start: $($_.Exception.Message)" Yellow }
  } catch {
    Say "Install failed: $($_.Exception.Message)" Red
    Write-Host ''
  }
} @args
