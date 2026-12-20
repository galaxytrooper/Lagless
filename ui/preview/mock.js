// Browser-only stand-in for the Rust backend, used to preview the UI without Tauri.
// It never touches the system: every "apply" only flips an in-memory flag.
const here = (f) => new URL(f, import.meta.url);
const catalog = await (await fetch(here('./catalog.json'))).json();
let status = {};
try { status = await (await fetch(here('./status.json'))).json(); } catch {}
const applied = new Set();
const history = [];
const startup = [
  { source: 'hkcu', scope: 'user', name: 'Discord', command: '"C:\\Users\\you\\AppData\\Local\\Discord\\Update.exe" --processStart Discord.exe', description: 'Discord', publisher: 'Discord Inc.', enabled: true },
  { source: 'hkcu', scope: 'user', name: 'Steam', command: '"C:\\Program Files (x86)\\Steam\\steam.exe" -silent', description: 'Steam', publisher: 'Valve Corporation', enabled: true },
  { source: 'hkcu', scope: 'user', name: 'EpicGamesLauncher', command: '"C:\\Program Files\\Epic Games\\Launcher\\Portal\\Binaries\\Win64\\EpicGamesLauncher.exe" -silent', description: 'Epic Games Launcher', publisher: 'Epic Games, Inc.', enabled: false },
  { source: 'hklm', scope: 'machine', name: 'SecurityHealth', command: '%windir%\\system32\\SecurityHealthSystray.exe', description: 'Windows Security notification icon', publisher: 'Microsoft Corporation', enabled: true },
  { source: 'fcu', scope: 'user', name: 'Spotify.lnk', command: '"C:\\Users\\you\\AppData\\Roaming\\Spotify\\Spotify.exe" --autostart', description: 'Spotify', publisher: 'Spotify Ltd', enabled: true },
];
const auth = { polls: 0, checks: 0, starred: false, signedOut: false };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function invoke(cmd, args = {}) {
  switch (cmd) {
    case 'boot': return { admin: new URLSearchParams(location.search).has('admin'), version: '2.0.0', catalog };
    case 'get_status': {
      await sleep(args.scripts ? 900 : 60);
      const out = {};
      for (const t of catalog.tweaks) {
        if (t.kind !== 'toggle' || (args.ids && !args.ids.includes(t.id))) continue;
        out[t.id] = status[t.id] ?? 'off';
      }
      return out;
    }
    case 'apply_tweak':
    case 'revert_tweak': {
      const t = catalog.tweaks.find((x) => x.id === args.id);
      await sleep(700);
      const revert = cmd === 'revert_tweak';
      if (t.kind === 'toggle') { status[t.id] = revert ? 'off' : 'applied'; revert ? applied.delete(t.id) : applied.add(t.id); }
      const op = t.kind === 'toggle' ? (revert ? 'revert' : 'apply') : 'run';
      history.unshift({ t: Date.now() / 1000, id: t.id, name: t.name, op, ok: true, msg: 'Preview only, nothing changed' });
      return { ok: true, message: `${revert ? 'Reverted' : t.kind === 'toggle' ? 'Applied' : 'Ran'} “${t.name}” (preview)`, output: t.kind === 'action' ? 'Preview mode: nothing was run.' : '', errors: [], reboot: t.reboot && !revert };
    }
    case 'applied_by_app': return [...applied];
    case 'history': return history;
    case 'clear_history': history.length = 0; return null;
    case 'system_info':
      await sleep(500);
      return { os: 'Windows 11 Pro', version: '25H2', build: '26300.1', cpu: 'AMD Ryzen 7 7800X3D 8-Core Processor', cores: 8, threads: 16, gpu: ['NVIDIA GeForce RTX 4080 SUPER'], ram: 31.9, board: 'ASUSTeK ROG STRIX B650E-F', uptime: 183000, diskFree: 219.4, diskSize: 931.5, plan: 'Balanced', computer: 'PREVIEW-PC', memSticks: 2, memType: 'DDR5', memSpeed: 6000, cpuVendor: 'AuthenticAMD' };
    case 'bios_info':
      await sleep(500);
      return { vendor: 'American Megatrends Inc.', version: '3024', date: '2025-06-11', firmware: 'UEFI', secureBoot: null, tpm: null, virtualization: true, hypervisor: true, vbs: 2, memType: 'DDR5', memRated: 4800, memConfigured: 4800, memSticks: 2, memTotal: 32, cpu: 'AMD Ryzen 7 7800X3D 8-Core Processor', maxClock: 4201 };
    case 'restore_point': await sleep(800); return 'Restore point created (preview)';
    case 'startup_list': await sleep(600); return startup.map((e) => ({ ...e }));
    case 'startup_set': { await sleep(400); const e = startup.find((x) => x.source === args.source && x.name === args.name); if (e.scope === 'machine') throw new Error('This entry is for all users. Restart Lagless as administrator to change it.'); e.enabled = args.enabled; return null; }
    // ?gate in the URL shows the GitHub access screen; ?gate=nostar starts at the star step.
    case 'auth_status': {
      await sleep(700);
      const g = new URLSearchParams(location.search).get('gate');
      if (g === null && !auth.signedOut) return { state: 'ok', login: 'preview-user', avatar: '', repo: 'galaxytrooper/Lagless' };
      if (g === 'nostar' || auth.polls > 1) { auth.checks++; return { state: auth.checks > 1 || auth.polls > 1 ? 'ok' : 'nostar', login: 'preview-user', avatar: '', repo: 'galaxytrooper/Lagless' }; }
      return { state: 'signedout', repo: 'galaxytrooper/Lagless' };
    }
    case 'auth_start': await sleep(500); auth.polls = 0; return { user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', interval: 2, expires_in: 900 };
    case 'auth_poll': await sleep(300); auth.polls++; auth.starred = auth.polls > 3; return auth.polls < 2 ? { state: 'pending' } : { state: 'nostar', login: 'preview-user', avatar: '', repo: 'galaxytrooper/Lagless' };
    case 'auth_sign_out': auth.signedOut = true; auth.polls = 0; return null;
    case 'open_target': return null;
    case 'drivers_info':
      await sleep(900);
      return { board: 'ASUSTeK COMPUTER INC.', drivers: [
        { kind: 'gpu', name: 'NVIDIA GeForce RTX 4080 SUPER', version: '32.0.15.6094', date: '2025-06-18', provider: 'NVIDIA' },
        { kind: 'chipset', name: 'AMD Chipset (Ryzen)', version: '6.10.17.152', date: '2025-01-09', provider: 'Advanced Micro Devices, Inc.' },
        { kind: 'network', name: 'Realtek Gaming 2.5GbE Family Controller', version: '10.68.815.2023', date: '2026-08-15', provider: 'Realtek' },
        { kind: 'audio', name: 'Realtek USB Audio', version: '6.4.0.2380', date: '2026-02-02', provider: 'Realtek Semiconductor Corp.' },
      ] };
    default: throw new Error(`Preview mode: ${cmd} is not available`);
  }
}
