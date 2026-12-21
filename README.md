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
Two-click FPS Boost, driver checks, startup cleanup, debloat and 300+ tweaks and tools. Tweak switches turn back off, most removed apps can be reinstalled, and cleaners are one-way.</p>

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
| **Startup apps** | **CPU tweaks** |
| ![Startup apps](docs/screenshots/startup.png) | ![CPU tweaks](docs/screenshots/cpu.png) |
| **Starfield theme** | **Sunset theme** |
| ![Starfield theme](docs/screenshots/theme-starfield.png) | ![Sunset theme](docs/screenshots/theme-sunset.png) |

## What it does

- **FPS Boost:** two modes, applied in two clicks.
  - 🔵 **Essential** (recommended): game priority, Game Mode, raw mouse input, no CPU/USB/network power saving, low-latency networking. Only small trade-offs, all listed before you apply.
  - 🟣 **Performance:** everything in Essential, plus no animations or effects, and Game Bar, Xbox services, search indexing and printing turned off. A restore point is saved first.
- **Lag Doctor:** one scan finds what really costs you FPS, like a monitor stuck at 60 Hz or RAM below its rated speed.
- **Per-game profiles:** finds your Steam and Epic games and lets you give each one high CPU priority, the fast GPU or no fullscreen optimizations.
- **Software & Apps:** tick the preinstalled apps and optional Windows features you don't want (Copilot, Xbox, Teams, Bing apps and more) and remove them in one go. Most can be reinstalled from the same page.
- **350+ tweaks** in 23 categories, including registry, privacy, AI and Copilot, debloat, network and security. Tweaks that don't fit your hardware are greyed out.
- **Drivers, startup apps and quick tools:** spot old drivers, turn off startup apps, free RAM and clean junk.
- **Profiles and updates:** export your setup and import it on another PC. Lagless tells you when a Windows update resets your tweaks, and when a new version is out.

Neither FPS Boost mode lowers security. Spectre/Meltdown mitigations, Memory Integrity and security updates are left alone.

## Is it safe?

- Every change is backed up first, and turning a switch off puts back exactly what was there.
- **What it changes** on each tweak shows the exact registry keys and commands.
- One-way actions (cleaners, app removal) are labelled. The Activity page can undo a whole session.

Backups live in `%LOCALAPPDATA%\Lagless`.

## FAQ

**Windows says "Windows protected your PC".** The exe isn't code-signed yet. Click **More info → Run anyway**, or use the PowerShell installer, which checks the file's SHA-256.

**Why sign in with GitHub?** Starring the repo unlocks the app and helps the project get seen. You approve in your own browser, so Lagless never sees your password or gets write access.

**How do I uninstall?** Turn off the tweaks you want reverted, then run:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/galaxytrooper/Lagless/main/install.ps1))) -Uninstall
```

## Build from source

Needs Rust (MSVC) and Visual Studio 2022 Build Tools with C++.

```powershell
cd src-tauri
cargo test --release
cargo build --release   # output: C:\tfbuild\release\lagless.exe
```

Tweaks are data in `src-tauri/catalog/*.toml`; add a `[[tweak]]` block and `cargo test` validates it. To preview the UI without building, serve the `ui` folder (`python -m http.server -d ui 5178`) and open `http://localhost:5178/?admin`.