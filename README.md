<p align="center">
  <img src="docs/banner.png" alt="Lagless: make Windows faster for gaming" width="100%">
</p>

<p align="center">
  <a href="https://github.com/galaxytrooper/Lagless/releases/latest/download/Lagless.exe"><img src="https://img.shields.io/badge/Download-Lagless.exe-1db4f5?style=for-the-badge&logo=windows11&logoColor=white" alt="Download Lagless.exe" height="44"></a>
  &nbsp;
  <a href="https://github.com/galaxytrooper/Lagless/releases/latest"><img src="https://img.shields.io/github/v/release/galaxytrooper/Lagless?style=for-the-badge&label=latest&color=7c3aed" alt="Latest release" height="44"></a>
  &nbsp;
  <a href="https://github.com/galaxytrooper/Lagless/stargazers"><img src="https://img.shields.io/github/stars/galaxytrooper/Lagless?style=for-the-badge&color=f97316" alt="Stars" height="44"></a>
</p>

<p align="center"><b>Lagless</b> is a free Windows 10/11 app that tunes your PC for gaming.<br>
Two-click FPS Boost, driver checks, startup cleanup, debloat and 300+ tweaks. Every change can be undone.</p>

---

## Install

**Option 1: PowerShell (recommended).** Open PowerShell and paste:

```powershell
irm https://raw.githubusercontent.com/galaxytrooper/Lagless/main/install.ps1 | iex
```

It downloads the latest `Lagless.exe` from [Releases](https://github.com/galaxytrooper/Lagless/releases/latest), checks its SHA-256, installs it to `%LOCALAPPDATA%\Programs\Lagless` and adds Start menu and desktop shortcuts. No admin rights needed to install.

**Option 2: Download.** Grab [`Lagless.exe`](https://github.com/galaxytrooper/Lagless/releases/latest/download/Lagless.exe) and run it. It's a single file; nothing to unpack.

> [!NOTE]
> **Star this repo to unlock Lagless.** On first launch you sign in with GitHub (one button, no password typed into the app) and Lagless checks that your account has starred [galaxytrooper/Lagless](https://github.com/galaxytrooper/Lagless). It only reads your public profile and can't post, star or change anything for you.

> [!TIP]
> Most tweaks change system-wide settings, so click **Restart as administrator** inside the app.

## Screenshots

<p align="center"><img src="docs/screenshots/overview.png" alt="Overview with 3D hardware cards" width="100%"></p>

| FPS Boost | Drivers |
|---|---|
| ![FPS Boost](docs/screenshots/fps-boost.png) | ![Drivers](docs/screenshots/drivers.png) |
| **Sign in with GitHub** | **Startup apps** |
| ![Sign in](docs/screenshots/sign-in.png) | ![Startup apps](docs/screenshots/startup.png) |
| **Starfield theme** | **Sunset theme** |
| ![Starfield theme](docs/screenshots/theme-starfield.png) | ![Sunset theme](docs/screenshots/theme-sunset.png) |

## What it does

### FPS Boost, two modes

| Mode | What you get | What you give up |
|---|---|---|
| 🟢 **Essential** (recommended) | Game priority and scheduling, Game Mode, no background recording, raw mouse input, all CPU cores awake, no CPU/PCIe/USB/network power saving, MSI interrupts, exclusive fullscreen, low-latency networking, less background load | A bit more idle power and heat; Windows Update stops pushing GPU drivers |
| 🔴 **Performance** | Everything in Essential, plus no animations, transparency or visual effects, and Game Bar, Xbox services, notifications, search indexing, SysMain and printing turned off | Features you'll notice. Lagless saves a restore point first |

Neither mode touches security settings (Spectre/Meltdown mitigations, Memory Integrity, the hypervisor, Windows Update). Those stay as separate switches you turn on yourself.

### Everything else

- **Drivers:** finds your graphics, chipset (Intel or Ryzen), network and audio drivers, shows their age and links to the official NVIDIA, AMD, Intel or motherboard download page. Old drivers get a red badge in the sidebar.
- **Startup apps:** turn off what launches at sign-in. It's the same switch as Task Manager's, so nothing gets deleted.
- **300+ tweaks in 22 categories:** CPU, GPU, power, memory, storage, BCD, keyboard & mouse, USB, BIOS guide, Fullscreen & Game, DirectX, animations, network, network reset, CTT debloat, Microsoft app removal, services, telemetry, Explorer, updates and cleaner.
- **Quick tools:** game prep (closes background apps), free standby RAM, quick clean and one-click restore point.
- **Themes:** Aurora, Ocean, Violet, Sunset, Emerald, Rose and an animated Starfield. The ring wallpaper spins into the new colours when you switch.

## Is it safe?

- **Every change is backed up first.** Registry values, service startup types, boot settings, power settings and network adapter settings are saved before Lagless touches them. Turning a switch off puts back exactly what was there.
- **Status comes from Windows itself.** A switch shows "on" because the setting really is on, even if another tool set it.
- **"What it changes"** on every tweak shows the exact registry keys and commands it runs.
- **Restore points:** Lagless offers one before your first change, and always before Performance mode.
- **Activity log** of every apply, revert and run.

Backups live in `%LOCALAPPDATA%\Lagless`. Removing the app keeps them.

## FAQ

**Windows says "Windows protected your PC".** The exe isn't code-signed yet. Click **More info → Run anyway**, or use the PowerShell installer, which checks the file's SHA-256 against the release.

**Why sign in with GitHub?** Starring the repo is the price of admission, and it helps the project get seen. The sign-in uses GitHub's device code flow: you approve in your own browser and Lagless never sees your password. The access token has no permissions beyond public data and is stored encrypted with Windows (DPAPI) for your account only.

**How do I uninstall?**

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/galaxytrooper/Lagless/main/install.ps1))) -Uninstall
```

Turn off any tweaks you want reverted (or use **Revert everything** on the Overview page) before uninstalling.

## Build from source

Requirements: Rust (MSVC toolchain), Visual Studio 2022 Build Tools with C++, and WebView2 (built into Windows 11).

```powershell
cd src-tauri
cargo test --release    # catalog checks, registry round-trip, DPAPI, GitHub device-flow check
cargo build --release   # output: C:\tfbuild\release\lagless.exe
```

The build output goes to `C:\tfbuild` (see `src-tauri/.cargo/config.toml`) because the MSVC linker fails on very long folder paths.

To preview the UI in a browser without building, serve the `ui` folder (for example `python -m http.server -d ui 5178`) and open `http://localhost:5178/?admin`. A mock backend in `ui/preview` stands in for Rust; add `&gate` to see the sign-in screen.

### Layout

```
src-tauri/
  catalog/*.toml       every tweak as data (registry / service / BCD / Appx actions + PowerShell)
  catalog/levels.toml  the two FPS Boost modes
  src/catalog.rs       loads and validates the catalog
  src/engine.rs        apply / revert / status, with backups
  src/auth.rs          GitHub device-flow sign-in + star check (curl.exe + DPAPI)
  src/system.rs        system, BIOS, drivers, startup apps, restore point, reboot
  src/reg.rs, ps.rs    registry access and the hidden PowerShell runner
ui/                    HTML/CSS/JS front end (no framework)
  hw.js                3D hardware renders     themes.js   themes + starfield
  gate.js              sign-in screen          preview/    browser mock backend
install.ps1            the one-line installer
```

To add a tweak, append a `[[tweak]]` block to a catalog file; `cargo test` validates it.
