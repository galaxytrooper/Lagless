// Browser-only stand-in for the Rust backend, used to preview the UI without Tauri.
// It never touches the system: every "apply" only flips an in-memory flag.
const here = (f) => new URL(f, import.meta.url);
const catalog = await (await fetch(here('./catalog.json'))).json();
let status = {};
try { status = await (await fetch(here('./status.json'))).json(); } catch {}
// Preview history: three earlier sessions plus older entries from before sessions (s = 0).
// Three tweaks Lagless applied read 'off' now, so the Windows Update drift banner shows.
// ?nodrift hides it; ?outside shows the "turned off outside Lagless" wording.
const SESSION = Math.floor(Date.now() / 1000) - 60;
const tName = (id) => catalog.tweaks.find((t) => t.id === id)?.name ?? id;
const history = [];
const seed = (s, t, list) => list.forEach(([id, op, ok = true, msg = ''], i) => history.push({ t: t - i * 40, id, name: id.startsWith('startup') ? 'Startup: Discord' : tName(id), op, ok, msg, s }));
{
  const now = Math.floor(Date.now() / 1000), H = 3600;
  seed(now - 2 * H, now - 2 * H + 600, [['clean_temp', 'run', true, 'Freed 1.2 GB'], ['anim_taskbar', 'revert'], ['kbm_mouse_accel_off', 'apply'], ['anim_minmax', 'apply'], ['fse_game_mode', 'apply'], ['fse_game_dvr_off', 'apply'], ['cpu_priority_separation', 'apply']]);
  seed(now - 26 * H, now - 26 * H + 900, [['startup_off', 'revert'], ['net_delivery_opt_p2p', 'apply', false, 'Access is denied. Restart Lagless as administrator.'], ['anim_taskbar', 'apply'], ['tel_advertising_id', 'apply'], ['tel_activity_history', 'apply'], ['usb_selective_suspend_off', 'apply'], ['kbm_sticky_keys', 'apply']]);
  seed(0, now - 4 * 24 * H, [['tel_feedback', 'revert'], ['tel_feedback', 'apply']]);
  seed(0, now - 4 * 24 * H - 3 * H, [['net_rss_on', 'apply'], ['dx_windowed_opt', 'apply']]);
}
const drifted = new URLSearchParams(location.search).has('nodrift') ? [] : ['kbm_sticky_keys', 'usb_selective_suspend_off', 'tel_activity_history'];
const applied = new Set(['cpu_priority_separation', 'fse_game_dvr_off', 'fse_game_mode', 'anim_minmax', 'kbm_mouse_accel_off', 'tel_advertising_id', 'dx_windowed_opt', 'net_rss_on', 'kbm_sticky_keys', 'usb_selective_suspend_off', 'tel_activity_history']);
for (const id of applied) status[id] = drifted.includes(id) ? 'off' : 'applied';
let driftDismissed = [];
const startup = [
  { source: 'hkcu', scope: 'user', name: 'Discord', command: '"C:\\Users\\you\\AppData\\Local\\Discord\\Update.exe" --processStart Discord.exe', description: 'Discord', publisher: 'Discord Inc.', enabled: true },
  { source: 'hkcu', scope: 'user', name: 'Steam', command: '"C:\\Program Files (x86)\\Steam\\steam.exe" -silent', description: 'Steam', publisher: 'Valve Corporation', enabled: true },
  { source: 'hkcu', scope: 'user', name: 'EpicGamesLauncher', command: '"C:\\Program Files\\Epic Games\\Launcher\\Portal\\Binaries\\Win64\\EpicGamesLauncher.exe" -silent', description: 'Epic Games Launcher', publisher: 'Epic Games, Inc.', enabled: false },
  { source: 'hklm', scope: 'machine', name: 'SecurityHealth', command: '%windir%\\system32\\SecurityHealthSystray.exe', description: 'Windows Security notification icon', publisher: 'Microsoft Corporation', enabled: true },
  { source: 'fcu', scope: 'user', name: 'Spotify.lnk', command: '"C:\\Users\\you\\AppData\\Roaming\\Spotify\\Spotify.exe" --autostart', description: 'Spotify', publisher: 'Spotify Ltd', enabled: true },
];
// Games page: Steam and Epic games with a few switches already on, one game whose exe wasn't found
// and one added by hand. ?nogames shows the empty state; ?manygames adds enough for the search box.
const gameState = (cpu = false, gpu = false, fso = false) => ({ cpu, gpu, fso });
const STEAM = 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\';
let games = [
  { id: 'steam:730', name: 'Counter-Strike 2', source: 'steam', dir: `${STEAM}Counter-Strike Global Offensive`, exe: `${STEAM}Counter-Strike Global Offensive\\game\\bin\\win64\\cs2.exe`, found: true, custom: false, state: gameState(true, true, false) },
  { id: 'steam:1091500', name: 'Cyberpunk 2077', source: 'steam', dir: `${STEAM}Cyberpunk 2077`, exe: `${STEAM}Cyberpunk 2077\\bin\\x64\\Cyberpunk2077.exe`, found: true, custom: false, state: gameState(false, true, false) },
  { id: 'steam:1086940', name: 'Baldur’s Gate 3', source: 'steam', dir: `${STEAM}Baldurs Gate 3`, exe: `${STEAM}Baldurs Gate 3\\bin\\bg3_dx11.exe`, found: true, custom: true, state: gameState() },
  { id: 'steam:1145350', name: 'Hades II', source: 'steam', dir: `${STEAM}Hades II`, exe: null, found: false, custom: false, state: gameState() },
  { id: 'epic:Fortnite', name: 'Fortnite', source: 'epic', dir: 'C:\\Program Files\\Epic Games\\Fortnite', exe: 'C:\\Program Files\\Epic Games\\Fortnite\\FortniteGame\\Binaries\\Win64\\FortniteClient-Win64-Shipping.exe', found: true, custom: false, state: gameState(false, false, true) },
  { id: 'epic:Sugar', name: 'Rocket League', source: 'epic', dir: 'C:\\Program Files\\Epic Games\\rocketleague', exe: 'C:\\Program Files\\Epic Games\\rocketleague\\Binaries\\Win64\\RocketLeague.exe', found: true, custom: false, state: gameState() },
  { id: 'added:6f1c2a9e0b7d4c11', name: 'VALORANT', source: 'added', dir: 'C:\\Riot Games\\VALORANT\\live\\ShooterGame\\Binaries\\Win64', exe: 'C:\\Riot Games\\VALORANT\\live\\ShooterGame\\Binaries\\Win64\\VALORANT-Win64-Shipping.exe', found: true, custom: false, state: gameState(true, false, false) },
];
{
  const q = new URLSearchParams(location.search);
  if (q.has('nogames')) games = [];
  if (q.has('manygames')) {
    for (const n of ['Apex Legends', 'Dota 2', 'ELDEN RING', 'Helldivers 2', 'Marvel Rivals', 'Overwatch 2', 'Rust', 'The Finals']) {
      const dir = `${STEAM}${n}`;
      games.push({ id: `steam:${n.length * 7919}`, name: n, source: 'steam', dir, exe: `${dir}\\${n.replace(/\W/g, '')}.exe`, found: true, custom: false, state: gameState() });
    }
  }
}
const gameCopy = (g) => ({ ...g, state: { ...g.state } });
// Software & Apps: a typical PC with some Microsoft apps already gone, a few extras and features on,
// two apps (Copilot, Bing Search) that "Windows put back" after the user removed them (?noappsback
// hides that banner). Without ?admin, extras the registry doesn't list read as unknown. Removing Edge
// Game Assist fails and Solitaire has no direct download, so installing it opens the Store.
const APP_ON = new Set(['paint', 'notepad', 'snipping_tool', 'calculator', 'photos', 'camera', 'media_player', 'terminal', 'clock', 'sticky_notes',
  'xbox_app', 'xbox_gamebar', 'xbox_identity', 'xbox_tcui', 'xbox_speech', 'edge_game_assist', 'onedrive', 'outlook_new', 'teams', 'todo',
  'office_hub', 'phone_link', 'mail_calendar', 'copilot', 'widgets', 'bing_search', 'news', 'weather', 'get_help', 'tips', 'feedback_hub',
  'quick_assist', 'clipchamp', 'spotify', 'math_recognizer', 'wmp_legacy', 'notepad_legacy', 'openssh_client', 'steps_recorder', 'vbscript',
  'powershell_ise', 'netfx3', 'vm_platform', 'xps_writer']);
const APP_ABSENT = new Set(['recall', 'hello_face', 'wordpad', 'paint_legacy', 'quick_assist_legacy']);
const APP_UNKNOWN_NOADMIN = new Set(['ie_mode', 'fax_scan', 'wireless_display']);
const appState = {};
for (const a of catalog.apps ?? []) appState[a.id] = { installed: APP_ON.has(a.id) && !APP_ABSENT.has(a.id), available: !APP_ABSENT.has(a.id), pending: false };
appState.vm_platform.pending = true;
let appsRemoved = new URLSearchParams(location.search).has('noappsback') ? [] : ['copilot', 'bing_search', 'solitaire'];
function appsStatusMock() {
  const admin = new URLSearchParams(location.search).has('admin');
  const items = {};
  for (const a of catalog.apps ?? []) {
    const s = appState[a.id], needsAdmin = a.kind === 'capability' || a.kind === 'feature';
    items[a.id] = { installed: !admin && APP_UNKNOWN_NOADMIN.has(a.id) ? null : s.installed, available: s.available, provisioned: admin ? s.installed && a.kind === 'appx' : null, pending: s.pending, needs_admin: needsAdmin };
  }
  return { admin, ms: 1840, ok: true, error: '', winget: true, sources: { appx: admin ? 'all users' : 'this user', capabilities: admin ? 'dism' : 'registry', features: admin ? 'dism' : 'cim' }, items, removed: [...appsRemoved] };
}
const auth = { polls: 0, checks: 0, starred: false, signedOut: false };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function invoke(cmd, args = {}) {
  switch (cmd) {
    case 'boot': return { admin: new URLSearchParams(location.search).has('admin'), version: '2.1.1', session: SESSION, catalog };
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
      history.unshift({ t: Date.now() / 1000, id: t.id, name: t.name, op, ok: true, msg: 'Preview only, nothing changed', s: SESSION });
      return { ok: true, message: `${revert ? 'Reverted' : t.kind === 'toggle' ? 'Applied' : 'Ran'} “${t.name}” (preview)`, output: t.kind === 'action' ? 'Preview mode: nothing was run.' : '', errors: [], reboot: t.reboot && !revert };
    }
    case 'applied_by_app': return [...applied];
    case 'history': return history;
    case 'clear_history': history.length = 0; return null;
    case 'drift_state': return { build: '26100.4652', buildChanged: !new URLSearchParams(location.search).has('outside'), dismissed: [...driftDismissed] };
    case 'dismiss_drift': driftDismissed = [...args.ids]; return null;
    case 'system_info':
      await sleep(500);
      return { os: 'Windows 11 Pro', version: '25H2', build: '26300.1', cpu: 'AMD Ryzen 7 7800X3D 8-Core Processor', cores: 8, threads: 16, gpu: ['NVIDIA GeForce RTX 4080 SUPER'], ram: 31.9, board: 'ASUSTeK ROG STRIX B650E-F', uptime: 183000, diskFree: 219.4, diskSize: 931.5, plan: 'Balanced', computer: 'PREVIEW-PC', memSticks: 2, memType: 'DDR5', memSpeed: 6000, cpuVendor: 'AuthenticAMD' };
    // Preview PC: RTX 4080 SUPER desktop, Ryzen, Windows Pro, Wi-Fi and Bluetooth, no touchpad.
    // ?traits=laptop,touchpad,-wifi turns traits on (or off with a leading -) to preview other PCs.
    case 'pc_traits': {
      await sleep(300);
      const t = { nvidia: true, 'amd-gpu': false, 'hybrid-gpu': false, 'amd-cpu': true, laptop: false, touchpad: false, 'pro-edition': true, wifi: true, bluetooth: true };
      for (const k of (new URLSearchParams(location.search).get('traits') ?? '').split(',').filter(Boolean)) {
        if (k.startsWith('-')) t[k.slice(1)] = false; else t[k] = true;
      }
      return t;
    }
    case 'bios_info':
      await sleep(500);
      return { vendor: 'American Megatrends Inc.', version: '3024', date: '2025-06-11', firmware: 'UEFI', secureBoot: null, tpm: null, virtualization: true, hypervisor: true, vbs: 2, memType: 'DDR5', memRated: 4800, memConfigured: 4800, memSticks: 2, memTotal: 32, cpu: 'AMD Ryzen 7 7800X3D 8-Core Processor', maxClock: 4201 };
    case 'restore_point': await sleep(800); return 'Restore point created (preview)';
    case 'startup_list': await sleep(600); return startup.map((e) => ({ ...e }));
    case 'games_list': await sleep(400); return games.map(gameCopy).sort((a, b) => a.name.localeCompare(b.name));
    case 'game_set': {
      await sleep(450);
      if (args.switch === 'cpu' && !new URLSearchParams(location.search).has('admin')) throw new Error('High CPU priority needs administrator rights. Restart Lagless as administrator.');
      const g = games.find((x) => x.exe === args.exe);
      const st = g?.state ?? gameState();
      st[args.switch] = !!args.on;
      const label = { cpu: 'High CPU priority', gpu: 'High-performance GPU', fso: 'Fullscreen optimizations off' }[args.switch];
      history.unshift({ t: Date.now() / 1000, id: `game:${args.switch}`, name: `${label}: ${args.name}`, op: args.on ? 'apply' : 'revert', ok: true, msg: args.exe, s: SESSION });
      return { ...st };
    }
    case 'game_add': {
      await sleep(500);
      if (games.some((g) => g.id === 'added:0a11ce5e0fa11ce5')) throw new Error('osu! is already in your games.');
      const g = { id: 'added:0a11ce5e0fa11ce5', name: 'osu!', source: 'added', dir: 'C:\\Users\\you\\AppData\\Local\\osu!', exe: 'C:\\Users\\you\\AppData\\Local\\osu!\\osu!.exe', found: true, custom: false, state: gameState() };
      games.push(g);
      return gameCopy(g);
    }
    case 'game_remove': await sleep(200); games = games.filter((g) => g.id !== args.id); return null;
    case 'game_pick_exe': {
      await sleep(500);
      const g = games.find((x) => x.id === args.id);
      g.exe = `${g.dir}\\${g.name.replace(/\W/g, '')}_DX12.exe`;
      g.found = true;
      if (g.source !== 'added') g.custom = true;
      g.state = gameState();
      return gameCopy(g);
    }
    case 'game_reset_exe': {
      await sleep(300);
      const g = games.find((x) => x.id === args.id);
      g.custom = false;
      g.exe = g.id === 'steam:1086940' ? `${g.dir}\\bin\\bg3.exe` : g.exe;
      g.state = gameState();
      return gameCopy(g);
    }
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
    // Lag Doctor: a desktop with a 165 Hz monitor left at 60 Hz, XMP off and a restart pending.
    // The power plan fix reads the preview's tweak status, so a rescan after Fix clears it.
    case 'doctor_scan': {
      await sleep(2200);
      const on = (id) => (status[id] ?? 'off') === 'applied';
      const f = (id, st, title, text, fix = null) => ({ id, status: st, title, text, fix });
      const days = Math.round((Date.now() - Date.parse('2025-06-18')) / 86400000);
      return { ms: 2184, findings: [
        f('monitor-0', 'bad', 'ROG XG27AQ runs at 60 Hz, not 165 Hz', 'It supports 165 Hz at 2560x1440. Pick it under Advanced display, Choose a refresh rate.', { kind: 'open', target: 'ms-settings:display-advanced', label: 'Display settings' }),
        f('ram', 'bad', 'RAM runs below its rated speed', 'It runs at 4800 MT/s but is rated for 6000 MT/s. Turn on XMP or EXPO in BIOS.', { kind: 'view', view: 'bios', label: 'BIOS guide' }),
        on('power_ultimate')
          ? f('power', 'ok', 'Lagless Ultimate power plan is on', 'Your CPU can run at full speed.')
          : f('power', 'warn', 'Balanced power plan is on', 'It parks CPU cores and drops clocks between frames, which adds small stutters.', { kind: 'tweak', id: 'power_ultimate', label: 'Switch plan' }),
        f('game-mode', 'ok', 'Game Mode is on', 'Windows puts the game first while you play.'),
        f('hags', 'ok', 'Hardware GPU scheduling is on', 'The GPU manages its own memory queue for lower latency.'),
        f('disk', 'ok', 'C: has room to spare', '219.4 GB free of 931.5 GB.'),
        f('gpu-driver', days > 365 ? 'bad' : days > 90 ? 'warn' : 'ok', `Graphics driver is ${days > 365 ? `${(days / 365).toFixed(1)} years` : `${Math.round(days / 30)} months`} old`, 'NVIDIA GeForce RTX 4080 SUPER. Newer drivers fix stutter and add per-game fixes.', { kind: 'view', view: 'drivers', label: 'Open Drivers' }),
        f('reboot', 'warn', 'Windows is waiting to restart', 'Updates are half installed and can keep working in the background until you restart.', { kind: 'reboot', label: 'Restart' }),
        f('vbs', 'info', 'Memory Integrity is on', 'It guards Windows against bad drivers and can cost some FPS. Lagless leaves security choices to you.'),
        f('cpu', 'ok', 'No app is hogging the CPU', 'Nothing used more than 10% CPU during the scan.'),
      ] };
    }
    // Profiles: export pretends to save; import returns a sample profile from "another PC" with a
    // mix of new, already-on, other-hardware (touchpad) and unknown tweaks.
    case 'export_profile': {
      await sleep(600);
      const name = String(args.name || 'Lagless profile').replace(/[^\w\s().,+-]/g, ' ').replace(/\s+/g, ' ').trim() || 'Lagless profile';
      return `C:\\Users\\you\\Documents\\Lagless\\${name}.lagless`;
    }
    case 'import_profile': {
      await sleep(400);
      const ids = ['fse_game_mode', 'kbm_mouse_accel_off', 'gpu_hags', 'power_ultimate', 'net_nagle_off', 'kbm_touchpad_no_palm_delay', 'tel_advertising_id', 'bcd_platform_tick']
        .filter((id) => catalog.tweaks.some((t) => t.id === id && t.kind === 'toggle'));
      return { file: 'Friend’s gaming PC.lagless', version: '2.1.1', created: Math.floor(Date.now() / 1000) - 3 * 86400, ids, unknown: ['future_tweak_xyz'],
        startup: [{ source: 'hkcu', name: 'Discord', enabled: false }, { source: 'hkcu', name: 'Steam', enabled: true }, { source: 'fcu', name: 'Spotify.lnk', enabled: false }], theme: 'ocean' };
    }
    // ?update in the URL makes a newer release show up; add &portable for a downloaded (not installed) copy.
    case 'check_update': {
      await sleep(500);
      const q = new URLSearchParams(location.search), newer = q.has('update');
      return { current: '2.0.1', latest: newer ? '2.2.0' : '2.0.1', newer, name: newer ? 'Lagless 2.2.0' : 'Lagless 2.0.1',
        installed: !q.has('portable'), url: 'https://github.com/galaxytrooper/Lagless/releases/latest',
        notes: newer ? '## Lagless 2.2.0\n\nA sample release for the preview.\n\n### New\n- **Profiles:** export your tweaks and load them on another PC.\n- **Updates:** Lagless tells you when a new version is out.\n\n```powershell\nirm https://example.invalid | iex\n```\n<script>alert(1)</script> stays plain text.' : '' };
    }
    case 'run_update': await sleep(300); throw new Error('Preview mode: the installer only runs in the app');
    case 'apps_status': await sleep(args.refresh ? 900 : 1400); return appsStatusMock();
    case 'apps_forget': appsRemoved = appsRemoved.filter((x) => !args.ids.includes(x)); return null;
    case 'apps_uninstall':
    case 'apps_install': {
      const install = cmd === 'apps_install';
      const out = [];
      for (const id of args.ids) {
        await sleep(700);
        const a = catalog.apps.find((x) => x.id === id);
        if (!a) throw new Error(`Unknown app '${id}'`);
        const r = { id, name: a.name, ok: true, message: '', restart: false, store_opened: false };
        if (!install && id === 'edge_game_assist') { r.ok = false; r.message = 'Deployment failed with HRESULT 0x80073CFA: removal failed. (preview)'; }
        else if (install && a.noreinstall) { r.ok = false; r.message = `Can’t reinstall ${a.name}. ${a.gone}`; }
        else if (install && a.kind === 'appx' && !a.store) { r.store_opened = true; r.message = `${a.name} has no direct download. Opened its Microsoft Store page; install it there.`; }
        else {
          appState[id].installed = install;
          r.restart = a.kind === 'feature' && a.restart;
          appState[id].pending = r.restart;
          r.message = `${install ? 'Installed' : 'Removed'} ${a.name} (preview)`;
          if (install) appsRemoved = appsRemoved.filter((x) => x !== id); else if (!appsRemoved.includes(id)) appsRemoved.push(id);
        }
        if (r.store_opened) appsRemoved = appsRemoved.filter((x) => x !== id);
        history.unshift({ t: Date.now() / 1000, id: `app:${id}`, name: `${install ? 'Installed' : 'Removed'} ${a.name}`, op: 'run', ok: r.ok, msg: r.ok ? 'Preview only, nothing changed' : r.message, s: SESSION });
        out.push(r);
      }
      return out;
    }
    default: throw new Error(`Preview mode: ${cmd} is not available`);
  }
}
