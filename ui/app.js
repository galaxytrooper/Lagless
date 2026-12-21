import { ICONS } from './icons.js';
import { gpuRender, cpuRender, boardRender, ramRender, gpuVendor, cpuVendor, shortCpu, shortGpu, shortBoard } from './hw.js';
import { initTheme, applyTheme, themeMenuHtml, setCalm, THEMES, currentTheme } from './themes.js';
import { createGate } from './gate.js';

// ---------------------------------------------------------------- backend bridge
// Inside the app, Tauri provides invoke(). In a plain browser (UI preview), a mock stands in.
const invoke = window.__TAURI__?.core?.invoke ?? (await import('./preview/mock.js')).invoke;
const appWin = window.__TAURI__?.window?.getCurrentWindow?.() ?? null;

// ---------------------------------------------------------------- state
const S = {
  admin: false,
  version: '',
  catalog: null,
  tweaks: new Map(),
  cats: new Map(),
  catGroup: new Map(),
  byCat: new Map(),
  status: {},
  busy: new Map(), // id -> 'apply' | 'revert' | 'run'
  lastRun: {},
  view: 'dashboard',
  filter: 'all',
  expanded: new Set(),
  sys: null,
  traits: {}, // hardware for tweak `needs`: name -> true | false | null (unknown)
  bios: null,
  reboot: false,
  rebootDismissed: false,
  scriptsLoaded: false,
  boostSel: null,
  startup: null,
  drivers: null,
  doctor: null, // last Lag Doctor scan: { findings, ms }
  doctorBusy: false,
  user: null,
  startupBusy: new Set(),
  session: 0, // this run's session id (history entries carry it as `s`)
  applied: null, // Set of tweak ids Lagless applied and has not reverted
  drift: [], // tweaks Lagless applied that read 'off' at launch (Windows Update or another app reset them)
  driftChanged: false, // Windows build changed since the last launch
  driftDismissed: new Set(),
  hist: [], // Activity sessions, newest first
  undoBusy: false,
  update: null, // newer release on GitHub: { latest, name, notes }
  updateLater: false, // banner hidden for this run
  profileBusy: false,
  games: null, // Games page: [{ id, name, source, dir, exe, found, custom, state: { cpu, gpu, fso } }]
  gamesLoading: false,
  gamesBusy: false, // a file picker or remove is open
  gameBusy: new Map(), // `${game id}|${switch}` -> turning on (true) or off (false)
  gameQuery: '',
  appList: [], // Software & Apps entries from the catalog
  appById: new Map(),
  apps: null, // their status: { admin, items: { id: { installed, available, provisioned, pending, needs_admin } }, removed, ... }
  appsLoading: false,
  appsReload: false, // a forced reload waits for the read in flight
  appsBusy: false, // an uninstall/install run is going
  appSel: new Set(), // picked ids
  appRun: new Map(), // id -> 'install' | 'uninstall' while it runs
  appLast: {}, // id -> last result from this session
  appQuery: '',
  appView: (() => { try { return localStorage.getItem('lagless-apps-view') === 'list' ? 'list' : 'grid'; } catch { return 'grid'; } })(),
  appsShowGone: false,
};

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const icon = (name, cls = '') => `<span class="i ${cls}" aria-hidden="true">${ICONS[name] ?? ICONS['settings-2']}</span>`;
const RISK = { safe: 'Safe', moderate: 'Moderate', advanced: 'Advanced' };
const LEVEL_ICON = ['gauge', 'flame'];
const reduced = () => document.documentElement.classList.contains('calm');

function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((el) => {
    el.innerHTML = ICONS[el.dataset.icon] ?? '';
    el.setAttribute('aria-hidden', 'true');
  });
}

const tw = (id) => S.tweaks.get(id);
const isToggle = (t) => t.kind === 'toggle';
const catTweaks = (catId) => S.byCat.get(catId) ?? [];

// Hardware-specific tweaks (catalog `needs`). One this PC lacks is greyed out with a badge, can't be
// turned on, and is left out of bulk applies and progress counts. Unknown hardware counts as present.
const NEEDS = {
  nvidia: ['monitor', 'Needs an NVIDIA GPU'],
  'amd-gpu': ['monitor', 'Needs an AMD GPU'],
  'hybrid-gpu': ['monitor', 'Needs two GPUs'],
  'amd-cpu': ['cpu', 'Needs an AMD Ryzen CPU'],
  laptop: ['laptop', 'Laptops only'],
  touchpad: ['mouse', 'Needs a touchpad'],
  'pro-edition': ['app-window', 'Needs Windows Pro'],
  wifi: ['wifi', 'Needs Wi-Fi'],
  bluetooth: ['bluetooth', 'Needs Bluetooth'],
};
const missingNeed = (t) => (t.needs ?? []).find((n) => S.traits[n] === false) ?? null;
const fits = (t) => !missingNeed(t);
// Counts toward progress and bulk applies: present on this PC and made for its hardware.
const counted = (id) => S.status[id] !== 'na' && fits(tw(id));
function needBadge(t) {
  const n = missingNeed(t);
  if (!n) return '';
  const [ic, label] = NEEDS[n] ?? ['cpu', 'Not for this PC'];
  return `<span class="badge need">${icon(ic)}${label}</span>`;
}

function catCounts(catId) {
  const toggles = catTweaks(catId).filter((t) => isToggle(t) && counted(t.id));
  const on = toggles.filter((t) => S.status[t.id] === 'applied').length;
  return { on, total: toggles.length };
}

// ---------------------------------------------------------------- FPS levels
const LV = () => S.catalog.levels;

function levelStats() {
  const out = LV().map((l, i) => {
    const own = l.ids.filter(counted);
    const on = own.filter((id) => S.status[id] === 'applied').length;
    return { l, n: i + 1, own, on, total: own.length, full: on === own.length };
  });
  let reached = 0;
  for (const s of out) { if (s.full) reached++; else break; }
  const next = out[reached];
  const frac = next && next.total ? next.on / next.total : 0;
  const allOn = out.reduce((a, s) => a + s.on, 0);
  const allTotal = out.reduce((a, s) => a + s.total, 0);
  return { out, reached, value: Math.min(out.length, reached + frac), allOn, allTotal };
}

// ---------------------------------------------------------------- motion helpers
function countUp(el, to, suffix = '') {
  if (!el) return;
  const from = Number(el.dataset.v ?? 0);
  el.dataset.v = to;
  if (reduced() || from === to) { el.innerHTML = `${to}${suffix}`; return; }
  const t0 = performance.now(), dur = 700;
  const step = (now) => {
    const p = Math.min(1, (now - t0) / dur);
    const e = 1 - Math.pow(1 - p, 3);
    el.innerHTML = `${Math.round(from + (to - from) * e)}${suffix}`;
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// Cursor spotlight on .fx surfaces.
let fxRaf = 0, fxEv = null;
document.addEventListener('pointermove', (e) => {
  fxEv = e;
  if (fxRaf) return;
  fxRaf = requestAnimationFrame(() => {
    fxRaf = 0;
    const el = fxEv.target.closest?.('.fx');
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${fxEv.clientX - r.left}px`);
    el.style.setProperty('--my', `${fxEv.clientY - r.top}px`);
  });
}, { passive: true });

// ---------------------------------------------------------------- toasts
function toast(kind, title, body = '', ms) {
  const box = $('#toasts');
  while (box.children.length >= 4) box.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  const ic = kind === 'ok' ? 'check' : kind === 'warn' ? 'triangle-alert' : kind === 'err' ? 'x' : 'info';
  const life = ms ?? (kind === 'err' ? 10000 : kind === 'warn' ? 8000 : 4500);
  el.innerHTML = `${icon(ic)}<div class="toast-body"><strong>${esc(title)}</strong>${body ? `<small>${esc(body)}</small>` : ''}</div>
    <button class="toast-close" aria-label="Dismiss">${icon('x')}</button>${life ? `<span class="toast-bar" style="animation-duration:${life}ms"></span>` : ''}`;
  const close = () => { el.classList.add('out'); setTimeout(() => el.remove(), 180); };
  el.querySelector('.toast-close').addEventListener('click', close);
  box.appendChild(el);
  if (life) {
    const t = setTimeout(close, life);
    el.addEventListener('mouseenter', () => clearTimeout(t), { once: true });
  }
  return { el, close };
}

function progressToast(title, total) {
  const { el, close } = toast('info', title, '', 0);
  const body = el.querySelector('.toast-body');
  body.insertAdjacentHTML('beforeend', `<small data-p-text>Starting…</small><div class="meter"><span data-p-bar style="width:0%"></span></div>`);
  return {
    step(done, name) {
      el.querySelector('[data-p-text]').textContent = `${done} of ${total}${name ? ` · ${name}` : ''}`;
      el.querySelector('[data-p-bar]').style.width = `${(done / total) * 100}%`;
    },
    close,
  };
}

// ---------------------------------------------------------------- dialog
function dialog({ tone = 'warn', title, html, ok = 'Continue', alt = null, cancel = 'Cancel', danger = false }) {
  const d = $('#dialog');
  d.className = `dialog ${tone === 'danger' ? 'danger' : ''}`;
  const ic = $('#dialog-icon');
  ic.className = `dialog-icon ${tone === 'warn' ? '' : tone}`;
  const icName = { warn: 'triangle-alert', ok: 'check', info: 'info', danger: 'flame' }[tone] ?? 'info';
  ic.innerHTML = icon(icName, 'i-lg');
  $('#dialog-title').textContent = title;
  $('#dialog-text').innerHTML = html;
  const okBtn = $('#dialog-ok');
  // Enter in a text field confirms (the form's first button is Cancel, which would win otherwise).
  $('#dialog-text').querySelectorAll('input[type="text"]').forEach((f) => f.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); okBtn.click(); }
  }));
  okBtn.textContent = ok;
  okBtn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
  $('#dialog-cancel').textContent = cancel;
  const altBtn = $('#dialog-alt');
  altBtn.hidden = !alt;
  altBtn.textContent = alt ?? '';
  d.returnValue = 'cancel';
  d.showModal();
  okBtn.focus();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue || 'cancel'), { once: true }));
}

// ---------------------------------------------------------------- window controls (built-in title bar)
async function syncMaximized() {
  if (!appWin) return;
  try {
    const max = await appWin.isMaximized();
    const b = $('#win-max');
    b.innerHTML = icon(max ? 'copy' : 'square');
    b.setAttribute('aria-label', max ? 'Restore down' : 'Maximize');
    b.title = max ? 'Restore down' : 'Maximize';
  } catch {}
}
$('#win-min').addEventListener('click', () => appWin?.minimize());
$('#win-max').addEventListener('click', () => appWin?.toggleMaximize());
$('#win-close').addEventListener('click', () => appWin?.close());
appWin?.onResized?.(() => syncMaximized());

// ---------------------------------------------------------------- navigation
const VIEW_META = {
  dashboard: { name: 'Overview', icon: 'layout-dashboard' },
  boost: { name: 'FPS Boost', icon: 'gauge' },
  drivers: { name: 'Drivers', icon: 'download' },
  activity: { name: 'Activity', icon: 'history' },
};

function renderNav() {
  const item = (id, name, ic, count = '', color = '') =>
    `<button class="nav-item" data-nav="${id}" ${color ? `style="--c:${color}"` : ''} ${S.view === id ? 'aria-current="page"' : ''}>
      ${icon(ic)}<span class="label">${esc(name)}</span><span class="count" data-count="${id}">${count}</span></button>`;
  let html = `<div class="nav-indicator" id="nav-ind"></div><div class="nav-group">${item('dashboard', 'Overview', 'layout-dashboard')}${item('boost', 'FPS Boost', 'gauge')}${item('drivers', 'Drivers', 'download')}${item('activity', 'Activity', 'history')}</div>`;
  for (const g of S.catalog.groups) {
    html += `<div class="nav-group"><div class="nav-group-title">${esc(g.name)}</div>`;
    for (const cid of g.categories) {
      const c = S.cats.get(cid);
      html += item(cid, c.name, c.icon, '', GROUP_COLOR[g.id] ?? '');
    }
    html += `</div>`;
  }
  $('#nav').innerHTML = html;
  updateCounts();
  requestAnimationFrame(moveIndicator);
}

// Liquid highlight: on a view change the leading edge races to the new item and the trailing edge
// follows ~120ms later, so the pill stretches across both, then settles to the item's size.
// Positions are in nav content space (scrolls with the list). First placement, resize, re-render
// of the same view and Reduce motion all jump straight to the end state.
let navAnim = null, navTo = '';
function navEdges(ind) {
  // Read the live (possibly mid-animation) edges so an interrupted move continues from where it is.
  const cs = getComputedStyle(ind);
  const y = cs.transform && cs.transform !== 'none' ? new DOMMatrixReadOnly(cs.transform).m42 : 0;
  return [y, y + parseFloat(cs.height)];
}
function moveIndicator() {
  const ind = $('#nav-ind');
  const cur = document.querySelector(`.nav-item[data-nav="${S.view}"]`);
  if (!ind || !cur || !cur.offsetHeight) return; // hidden nav: wait for a later call
  const nav = $('#nav');
  const top = cur.getBoundingClientRect().top - nav.getBoundingClientRect().top + nav.scrollTop;
  const h = cur.offsetHeight, to = `${top}|${h}`;
  const moved = ind.dataset.view && ind.dataset.view !== S.view;
  if (!moved && navAnim && navTo === to) return; // same target already in flight (double click)
  const from = moved && !reduced() ? navEdges(ind) : null;
  navAnim?.cancel(); navAnim = null;
  ind.dataset.view = S.view; navTo = to;
  ind.style.transform = `translateY(${top}px)`;
  ind.style.height = `${h}px`;
  ind.style.opacity = '1';
  if (!from) return;
  const [a0, b0] = from, a1 = top, b1 = top + h;
  const dist = Math.abs(a1 - a0);
  if (dist < 1 && Math.abs(b1 - b0) < 1) return;
  const dir = a1 > a0 ? 1 : -1; // 1 = moving down: bottom edge leads
  const lead = 170 + Math.min(110, dist * 0.3), lag = 120, trail = 280 + Math.min(140, dist * 0.35);
  const total = lag + trail, over = Math.min(8, dist * 0.12);
  const ease = (p) => 1 - Math.pow(1 - p, 3);
  // Each edge eases out, with a small capped overshoot in the travel direction that dies out by p=1.
  const edge = (t, delay, dur, x0, x1) => {
    const p = Math.min(1, Math.max(0, (t - delay) / dur));
    return x0 + (x1 - x0) * ease(p) + dir * over * Math.sin(Math.PI * p) * p * p;
  };
  // Sample both edge curves into linear keyframes (~60fps) so each edge keeps its own timing.
  const n = Math.ceil(total / 16), frames = [];
  for (let i = 0; i <= n; i++) {
    const t = (total * i) / n;
    let a = dir > 0 ? edge(t, lag, trail, a0, a1) : edge(t, 0, lead, a0, a1);
    let b = dir > 0 ? edge(t, 0, lead, b0, b1) : edge(t, lag, trail, b0, b1);
    if (b - a < 6) { if (dir > 0) a = b - 6; else b = a + 6; } // never pinch shut
    frames.push({ transform: `translateY(${a.toFixed(2)}px)`, height: `${(b - a).toFixed(2)}px` });
  }
  const anim = ind.animate(frames, { duration: total, easing: 'linear' });
  navAnim = anim;
  anim.onfinish = () => { if (navAnim === anim) navAnim = null; };
  // Glow pulse on the accent bar as the pill lands (restart the CSS animation).
  ind.style.setProperty('--arrive', `${Math.round(total - 150)}ms`);
  ind.classList.remove('arrive');
  void ind.offsetWidth;
  ind.classList.add('arrive');
}

function updateCounts() {
  const ls = S.catalog ? levelStats() : null;
  document.querySelectorAll('[data-count]').forEach((el) => {
    const id = el.dataset.count;
    if (id === 'drivers') return;
    if (id === 'boost') {
      el.innerHTML = ls?.reached ? `<span class="hot">LV ${ls.reached}</span>` : '';
      return;
    }
    const c = S.cats.get(id);
    if (!c || c.view) return;
    const { on, total } = catCounts(id);
    el.textContent = total ? `${on}/${total}` : '';
  });
  const p = $('#cat-progress');
  if (p && S.cats.has(S.view)) {
    const { on, total } = catCounts(S.view);
    p.textContent = total ? `${on} of ${total} active` : '';
  }
  renderTitleStatus();
  if (S.view === 'dashboard') renderDashStats();
  if (S.view === 'boost') renderBoostStats();
}

function renderCrumb() {
  const c = S.cats.get(S.view);
  let h;
  if (c) {
    const g = S.catGroup.get(c.id);
    h = `${g ? `${esc(g)} ${icon('chevron-right')}` : ''}<b>${esc(c.name)}</b>`;
  } else {
    h = `<b>${esc(VIEW_META[S.view]?.name ?? '')}</b>`;
  }
  $('#crumb').innerHTML = h;
  $('#crumb').querySelectorAll('*').forEach((el) => el.setAttribute('data-tauri-drag-region', ''));
}

function setView(id, { focusRow } = {}) {
  if (!(VIEW_META[id] || S.cats.has(id))) id = 'dashboard';
  if (S.view !== id) S.filter = 'all';
  S.view = id;
  history.replaceState(null, '', `#${id}`);
  document.querySelectorAll('.nav-item').forEach((b) => {
    if (b.dataset.nav === id) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  moveIndicator();
  renderCrumb();
  renderView();
  $('#main').scrollTop = 0;
  if (focusRow) {
    const row = document.getElementById(`row-${focusRow}`);
    if (row) {
      row.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
      row.classList.remove('flash');
      void row.offsetWidth;
      row.classList.add('flash');
      row.querySelector('[data-act]')?.focus({ preventScroll: true });
    }
  }
}

let enterTimer = 0;
function renderView({ animate = true } = {}) {
  const v = $('#view');
  const c = S.cats.get(S.view);
  if (S.view === 'dashboard') v.innerHTML = dashboardHtml();
  else if (S.view === 'boost') v.innerHTML = boostHtml();
  else if (S.view === 'drivers') v.innerHTML = driversHtml();
  else if (S.view === 'activity') { v.innerHTML = activityShell(); loadHistory(); }
  else if (c.view === 'bios') v.innerHTML = biosHtml(c);
  else if (c.view === 'startup') v.innerHTML = startupHtml(c);
  else if (c.view === 'doctor') v.innerHTML = doctorHtml(c);
  else if (c.view === 'games') v.innerHTML = gamesHtml(c);
  else if (c.view === 'apps') v.innerHTML = appsHtml(c);
  else v.innerHTML = categoryHtml(c);

  if (animate && !reduced()) {
    [...v.children].forEach((el, i) => el.style.setProperty('--i', Math.min(i, 8)));
    v.querySelectorAll('.grid, .list, .levels').forEach((g) => [...g.children].forEach((el, j) => el.style.setProperty('--j', Math.min(j, 14))));
    v.classList.remove('entering');
    void v.offsetWidth;
    v.classList.add('entering');
    clearTimeout(enterTimer);
    enterTimer = setTimeout(() => v.classList.remove('entering'), 1100);
  }

  if (S.view === 'dashboard') { loadSystemInfo(); renderDashStats(); }
  if (S.view === 'boost') renderBoostStats();
  if (c?.view === 'bios') loadBios();
  if (c?.view === 'startup') loadStartup();
  if (c?.view === 'games') loadGames();
  if (c?.view === 'apps') { renderAppsChrome(); loadApps(); }
}

// ---------------------------------------------------------------- banners & status
function renderBanners() {
  let html = '';
  if (!S.admin) {
    html += `<div class="banner">${icon('triangle-alert')}<p><strong>Not running as administrator.</strong> System-wide tweaks (services, power, BCD, HKLM) need admin rights. Per-user tweaks still work.</p>
      <button class="btn btn-primary btn-sm" data-act="elevate"><span class="lbl">${icon('shield-check')}Restart as administrator</span></button></div>`;
  }
  if (S.reboot && !S.rebootDismissed) {
    html += `<div class="banner reboot">${icon('power')}<p>Some changes take effect after a restart.</p>
      <button class="btn btn-ghost btn-sm" data-act="reboot-later">Later</button>
      <button class="btn btn-secondary btn-sm" data-act="reboot-now"><span class="lbl">${icon('rotate-ccw')}Restart now</span></button></div>`;
  }
  const drift = driftNow();
  if (drift.some((id) => !S.driftDismissed.has(id))) {
    const n = drift.length;
    const title = S.driftChanged ? `Windows Update reset ${n} of your tweaks` : `${n} of your tweaks ${n > 1 ? 'were' : 'was'} turned off outside Lagless`;
    html += `<div class="banner drift">${icon('refresh-cw-off')}<div class="grow"><p><strong>${title}.</strong> ${S.driftChanged ? 'Updates often put Windows defaults back.' : 'Windows or another app changed them back.'}
      <button class="link-btn" data-act="drift-list" aria-expanded="false" aria-controls="drift-list">Show which</button></p>
      <ul class="drift-list" id="drift-list" hidden>${drift.map((id) => `<li>${esc(tw(id).name)}</li>`).join('')}</ul></div>
      <button class="btn btn-ghost btn-sm" data-act="drift-dismiss">Dismiss</button>
      <button class="btn btn-secondary btn-sm" data-act="drift-reapply"><span class="lbl">${icon('rotate-ccw')}Re-apply</span></button></div>`;
  }
  const back = appsBack();
  if (back.length) {
    const n = back.length;
    html += `<div class="banner drift apps-back">${icon('package-plus')}<div class="grow"><p><strong>Windows put back ${plural(n, 'app')} you removed.</strong> Windows updates sometimes reinstall apps.
      <button class="link-btn" data-act="appsback-list" aria-expanded="false" aria-controls="appsback-list">Show which</button></p>
      <ul class="drift-list" id="appsback-list" hidden>${back.map((a) => `<li>${esc(a.name)}</li>`).join('')}</ul></div>
      <button class="btn btn-ghost btn-sm" data-act="appsback-keep">Keep them</button>
      <button class="btn btn-secondary btn-sm" data-act="appsback-remove"><span class="lbl">${icon('trash-2')}Remove again</span></button></div>`;
  }
  if (S.update && !S.updateLater) {
    html += `<div class="banner update">${icon('circle-arrow-up')}<p><strong>Lagless ${esc(S.update.latest)} is out.</strong> You have ${esc(S.version)}.</p>
      <button class="btn btn-ghost btn-sm" data-act="update-later">Later</button>
      <button class="btn btn-ghost btn-sm" data-act="update-notes">What’s new</button>
      <button class="btn btn-primary btn-sm" data-act="update-run"><span class="lbl">${icon('download')}Update</span></button></div>`;
  }
  $('#banners').innerHTML = html;
  syncBannersH();
  const u = S.user;
  $('#user-chip').innerHTML = `${u?.login ? `<div class="user-chip">${u.avatar ? `<img src="${esc(u.avatar)}" alt="" width="26" height="26">` : ''}<span class="grow"><strong>@${esc(u.login)}</strong><small>Starred ${icon('star')}</small></span>
      <button class="tb-btn" data-act="sign-out" title="Sign out" aria-label="Sign out">${icon('log-out')}</button></div>` : ''}`;
  $('#admin-pill').innerHTML = `<div class="admin-pill ${S.admin ? 'ok' : ''}"><span class="dot"></span>${S.admin ? 'Administrator' : 'Standard user (limited)'}</div>`;
}

// Drift: tweaks Lagless applied that now read 'off'. Found once after the full status load; only
// ones still off (and still counted as applied) stay in the banner. 'na' and unknown are never drift,
// and neither is a tweak made for hardware this PC doesn't have (its switch can't turn it on either).
const driftNow = () => S.drift.filter((id) => S.applied?.has(id) && S.status[id] === 'off' && fits(tw(id)));

async function checkDrift() {
  try {
    const [ids, d] = await Promise.all([invoke('applied_by_app'), invoke('drift_state')]);
    S.applied = new Set(ids);
    S.driftChanged = !!d.buildChanged;
    S.driftDismissed = new Set(d.dismissed ?? []);
  } catch { return; }
  S.drift = [...S.applied].filter((id) => S.tweaks.has(id) && isToggle(tw(id)) && S.status[id] === 'off');
  // Forget dismissals for tweaks that are back on, so they warn again if they get reset later.
  const keep = [...S.driftDismissed].filter((id) => S.drift.includes(id));
  if (keep.length !== S.driftDismissed.size) {
    S.driftDismissed = new Set(keep);
    invoke('dismiss_drift', { ids: keep }).catch(() => {});
  }
  if (S.drift.length) renderBanners();
}

function dismissDrift() {
  S.driftDismissed = new Set(driftNow());
  invoke('dismiss_drift', { ids: [...S.driftDismissed] }).catch(() => {});
  renderBanners();
  $('#main').focus({ preventScroll: true });
}

async function reapplyDrift() {
  const ids = driftNow();
  if (!ids.length) return renderBanners();
  if (!(await maybeRestorePoint())) return;
  await batch(ids, 'apply', 'Re-apply');
  renderBanners();
  ($('[data-act="drift-reapply"]') ?? $('#main')).focus({ preventScroll: true });
}

let pillWonUntil = 0; // set by celebratePill(): the check draws itself once, right after a boost lands
// While a level applies, every tweak refreshes the counts. Holding the pill keeps it from flipping to
// the new level early and then replaying as .won; it changes once, in releasePill().
let pillHold = false;
function renderTitleStatus() {
  const box = $('#tb-status');
  if (!box || !S.catalog || pillHold) return;
  const { reached } = levelStats();
  const lv = LV()[reached - 1];
  const won = !!lv && performance.now() < pillWonUntil;
  // Counts refresh this often; rebuilding only on change keeps the "won" animation from restarting.
  const key = `${reached}|${won}`;
  if (box.firstElementChild?.dataset.k === key) return;
  box.innerHTML = `<span class="tb-pill lvl ${lv ? `tone-${lv.tone}` : ''} ${won ? 'won' : ''}" data-k="${key}" data-tauri-drag-region>${lv ? icon('check', 'ck') : '<span class="dot" data-tauri-drag-region></span>'}<span class="t" data-tauri-drag-region>${lv ? `Boost · ${esc(lv.name)}` : 'Not boosted'}</span></span>`;
}
function celebratePill() { pillWonUntil = performance.now() + 1400; renderTitleStatus(); }
function releasePill(won) { pillHold = false; if (won) celebratePill(); else renderTitleStatus(); }

// ---------------------------------------------------------------- rows
function badges(t) {
  let b = needBadge(t) + `<span class="badge ${t.risk}">${RISK[t.risk]}</span>`;
  if (t.reboot) b += `<span class="badge">${icon('power')}Restart</span>`;
  if (t.recommended) b += `<span class="badge info">${icon('check')}Recommended</span>`;
  return b;
}

function stateOf(t) {
  const busy = S.busy.get(t.id);
  if (busy) return { busy };
  return { st: S.status[t.id] ?? (S.scriptsLoaded ? 'unknown' : 'pending') };
}

function ctrlHtml(t) {
  if (t.kind === 'action') {
    const running = S.busy.get(t.id) === 'run';
    return `<button class="btn btn-secondary btn-sm" data-act="run" ${running ? 'disabled' : ''} aria-label="Run ${esc(t.name)}">
      <span class="lbl" ${running ? 'aria-hidden="true"' : ''}>${icon('play')}Run</span>
      <span class="lbl" ${running ? '' : 'aria-hidden="true"'}><span class="spinner"></span>Running…</span></button>`;
  }
  const { busy, st } = stateOf(t);
  let checked = 'false', label = 'Off', lcls = '', dis = false, extra = '';
  if (busy) { checked = busy === 'apply' ? 'true' : 'false'; label = busy === 'apply' ? 'Applying…' : 'Reverting…'; dis = true; extra = 'busy'; }
  else if (st === 'applied') { checked = 'true'; label = 'On'; lcls = 'on'; }
  else if (st === 'partial') { checked = 'mixed'; label = 'Partly on'; lcls = 'partial'; }
  else if (!fits(t)) { label = 'Not for this PC'; dis = true; } // still on? the branches above keep it switchable off
  else if (st === 'na') { label = 'Not on this PC'; dis = true; }
  else if (st === 'unknown') { label = S.admin ? 'Unknown' : 'Needs admin to check'; }
  else if (st === 'pending') { label = 'Checking…'; dis = true; extra = 'pending'; }
  return `<button class="switch ${extra}" role="switch" aria-checked="${checked}" data-act="toggle" ${dis ? 'disabled' : ''} aria-label="${esc(t.name)}"></button>
    <span class="state-label ${lcls}">${label}</span>`;
}

function detailsHtml(t) {
  let h = '<div class="details">';
  if (t.details.length) h += `<h4>Changes</h4><ul>${t.details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>`;
  if (t.script) h += `<h4>${t.kind === 'action' ? 'Runs' : 'Apply script'} (PowerShell)</h4><pre>${esc(t.script)}</pre>`;
  if (t.undo) h += `<h4>Revert script</h4><pre>${esc(t.undo)}</pre>`;
  if (isToggle(t) && t.details.length) h += `<p class="row-note">Original values are backed up before the first change and restored when you turn this off.</p>`;
  return h + '</div>';
}

function rowHtml(t, { showCat = false } = {}) {
  const { st } = stateOf(t);
  const cls = st === 'applied' ? 'is-on' : st === 'na' || !fits(t) ? 'is-na' : '';
  const open = S.expanded.has(t.id);
  const last = S.lastRun[t.id];
  let note = '';
  if (last) {
    const txt = (last.errors?.length ? last.errors.join('\n') : last.output) || '';
    note = `<span class="row-note ${last.ok ? (last.errors?.length ? '' : 'ok') : 'err'}">${esc(last.message)}</span>`;
    if (txt && t.kind === 'action') note += `</div><pre class="row-out">${esc(txt)}</pre><div>`;
  }
  const cat = showCat ? `<span class="badge">${icon(S.cats.get(t.cat).icon)}${esc(S.cats.get(t.cat).name)}</span>` : '';
  return `<article class="row fx ${cls}" id="row-${t.id}" data-id="${t.id}" ${showCat ? 'data-showcat="1"' : ''}>
    <div class="row-main">
      <div class="row-title"><h3>${esc(t.name)}</h3>${cat}${badges(t)}</div>
      <p class="row-desc">${esc(t.desc)}</p>
      <div class="row-meta"><button class="linkish" data-act="details" aria-expanded="${open}">${icon('chevron-right')}What it changes</button>${note}</div>
      ${open ? detailsHtml(t) : ''}
    </div>
    <div class="row-ctrl">${ctrlHtml(t)}</div>
  </article>`;
}

// Updates a row in place (keeps the element, so entrance animations and hover state survive).
function updateRow(id) {
  const el = document.getElementById(`row-${id}`);
  if (!el) return;
  const focused = el.contains(document.activeElement) ? document.activeElement.dataset.act : null;
  const tmp = document.createElement('div');
  tmp.innerHTML = rowHtml(tw(id), { showCat: el.dataset.showcat === '1' });
  const fresh = tmp.firstElementChild;
  el.className = fresh.className;
  el.innerHTML = fresh.innerHTML;
  if (focused) el.querySelector(`[data-act="${focused}"]`)?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------- category view
function categoryHtml(c) {
  const all = catTweaks(c.id);
  const toggles = all.filter(isToggle);
  const actions = all.filter((t) => t.kind === 'action');
  const shown = toggles.filter((t) => {
    const st = S.status[t.id];
    if (S.filter === 'on') return st === 'applied' || st === 'partial';
    if (S.filter === 'off') return st !== 'applied' && st !== 'partial' && st !== 'na' && fits(t);
    return true;
  });
  const recLeft = toggles.filter((t) => t.recommended && counted(t.id) && S.status[t.id] !== 'applied').length;
  const { on, total } = catCounts(c.id);
  let h = `<header class="page-head"><div class="page-icon">${icon(c.icon)}</div>
    <div class="grow"><h1>${esc(c.name)}</h1><p>${esc(c.blurb)}</p></div></header>`;
  if (toggles.length) {
    const segBtn = (v, label) => `<button data-act="filter" data-v="${v}" aria-pressed="${S.filter === v}">${label}</button>`;
    h += `<div class="toolbar">
      <div class="seg" role="group" aria-label="Filter tweaks">${segBtn('all', 'All')}${segBtn('on', 'Active')}${segBtn('off', 'Inactive')}</div>
      <span class="progress-text" id="cat-progress">${total ? `${on} of ${total} active` : ''}</span>
      <span class="spacer"></span>
      ${recLeft ? `<button class="btn btn-secondary btn-sm" data-act="apply-rec"><span class="lbl">${icon('list-checks')}Apply recommended (${recLeft})</span></button>` : ''}
      <button class="btn btn-ghost btn-sm" data-act="revert-cat"><span class="lbl">${icon('undo-2')}Revert category</span></button>
    </div>`;
    h += shown.length
      ? `<div class="list">${shown.map((t) => rowHtml(t)).join('')}</div>`
      : `<div class="empty">${icon('sliders-horizontal')}<p>No ${S.filter === 'on' ? 'active' : 'inactive'} tweaks here.</p></div>`;
  }
  if (actions.length) {
    h += `<div class="section-title"><h2>${toggles.length ? 'Actions' : 'Run'}</h2><p>One-off tasks. Nothing to revert.</p></div>
      <div class="list">${actions.map((t) => rowHtml(t)).join('')}</div>`;
  }
  return h;
}

// ---------------------------------------------------------------- operations
async function confirmRisk(t) {
  if (t.risk !== 'advanced' && !t.warn) return true;
  const verb = t.kind === 'action' ? 'Run' : 'Apply';
  const r = await dialog({
    title: `${verb} “${t.name}”?`,
    html: `<p>${esc(t.warn ?? 'This is an advanced tweak. Only apply it if you understand the trade-off.')}</p>${isToggle(t) ? '<p>You can turn it off again at any time.</p>' : ''}`,
    ok: `${verb} anyway`,
    danger: t.risk === 'advanced',
  });
  return r === 'ok';
}

async function maybeRestorePoint() {
  try { if (sessionStorage.getItem('tf-rp')) return true; } catch {}
  const r = await dialog({
    tone: 'info',
    title: 'Create a restore point first?',
    html: `<p>A system restore point lets you roll back the whole system if something goes wrong. Lagless also backs up every value it changes, so each tweak can be reverted on its own.</p><p>This is asked once per session.</p>`,
    ok: 'Create restore point',
    alt: 'Skip',
  });
  if (r === 'cancel') return false;
  if (r === 'alt') { try { sessionStorage.setItem('tf-rp', 'skip'); } catch {} return true; }
  return createRestorePoint();
}

async function createRestorePoint() {
  const t = toast('info', 'Creating restore point…', 'This can take up to a minute.', 0);
  try {
    const msg = await invoke('restore_point');
    try { sessionStorage.setItem('tf-rp', 'done'); } catch {}
    t.close();
    toast('ok', msg);
    return true;
  } catch (e) {
    t.close();
    toast('err', 'Restore point failed', String(e));
    return false;
  }
}

async function runOp(id, kind, { quiet = false } = {}) {
  const t = tw(id);
  const cmd = kind === 'revert' ? 'revert_tweak' : 'apply_tweak';
  S.busy.set(id, kind);
  updateRow(id);
  let res;
  try {
    res = await invoke(cmd, { id });
  } catch (e) {
    res = { ok: false, message: `Could not ${kind} “${t.name}”`, output: '', errors: [String(e)], reboot: false };
  }
  if (isToggle(t)) {
    try { Object.assign(S.status, await invoke('get_status', { scripts: true, ids: [id] })); } catch {}
  }
  S.busy.delete(id);
  S.lastRun[id] = res;
  if (res.ok && isToggle(t) && S.applied) kind === 'revert' ? S.applied.delete(id) : S.applied.add(id);
  if (S.drift.includes(id)) renderBanners(); // re-applied or reverted: the drift banner shrinks or goes
  if (res.reboot) { S.reboot = true; S.rebootDismissed = false; renderBanners(); }
  updateRow(id);
  updateCounts();
  if (!quiet) {
    const kindT = !res.ok ? 'err' : res.errors?.length ? 'warn' : 'ok';
    toast(kindT, res.message, res.errors?.length ? res.errors.join('\n') : t.kind === 'action' ? res.output : '');
  }
  return res;
}

async function toggleTweak(id) {
  const t = tw(id);
  if (S.busy.has(id)) return;
  const st = S.status[id];
  if (st === 'applied') return runOp(id, 'revert');
  if (!fits(t)) return st === 'partial' ? runOp(id, 'revert') : undefined; // can only be switched off
  if (!(await confirmRisk(t))) return;
  if (!(await maybeRestorePoint())) return;
  return runOp(id, 'apply');
}

async function runAction(id) {
  const t = tw(id);
  if (S.busy.has(id)) return;
  if (!(await confirmRisk(t))) return;
  return runOp(id, 'run');
}

async function batch(ids, kind, title, onStep) {
  const results = [];
  const pt = ids.length > 1 ? progressToast(`${title}…`, ids.length) : null;
  for (const [i, id] of ids.entries()) {
    pt?.step(i, tw(id).name);
    onStep?.(i, ids.length);
    results.push([id, await runOp(id, kind, { quiet: true })]);
  }
  onStep?.(ids.length, ids.length);
  pt?.close();
  const failed = results.filter(([, r]) => !r.ok);
  const warned = results.filter(([, r]) => r.ok && r.errors?.length);
  const okN = results.length - failed.length;
  const body = [...failed.map(([id, r]) => `✕ ${tw(id).name}: ${r.errors?.[0] ?? ''}`), ...warned.map(([id]) => `! ${tw(id).name}: applied with warnings`)].join('\n');
  toast(failed.length ? (okN ? 'warn' : 'err') : 'ok', `${title}: ${okN} of ${results.length} done`, body);
  if (S.view === 'activity') loadHistory();
  return { okN, failed };
}

function listHtml(ids) {
  return `<ul>${ids.map((id) => `<li>${esc(tw(id).name)} <span style="color:var(--faint)">· ${RISK[tw(id).risk]}</span></li>`).join('')}</ul>`;
}

async function applyIds(ids, title) {
  const skipped = ids.filter((id) => tw(id).risk === 'advanced');
  const unfit = ids.filter((id) => !fits(tw(id)) && S.status[id] !== 'applied');
  const todo = ids.filter((id) => tw(id).risk !== 'advanced' && counted(id) && S.status[id] !== 'applied');
  if (!todo.length) { toast('ok', 'Nothing to do', 'Everything in this set is already active.'); return; }
  const reboot = todo.some((id) => tw(id).reboot);
  const r = await dialog({
    tone: 'info',
    title: `Apply ${title}?`,
    html: `<p>${todo.length} tweak${todo.length > 1 ? 's' : ''} will be applied.${reboot ? ' Some need a restart.' : ''}${skipped.length ? ` ${skipped.length} advanced tweak${skipped.length > 1 ? 's are' : ' is'} skipped; apply those one by one.` : ''}${unfit.length ? ` ${unfit.length} made for other hardware ${unfit.length > 1 ? 'are' : 'is'} skipped.` : ''}</p>${listHtml(todo)}`,
    ok: `Apply ${todo.length}`,
  });
  if (r !== 'ok') return;
  if (!(await maybeRestorePoint())) return;
  await batch(todo, 'apply', title);
}

async function revertIds(ids, title) {
  const todo = ids.filter((id) => isToggle(tw(id)) && ['applied', 'partial'].includes(S.status[id]));
  if (!todo.length) { toast('ok', 'Nothing to revert', 'None of these tweaks are active.'); return; }
  const r = await dialog({
    title: `Revert ${title}?`,
    html: `<p>${todo.length} tweak${todo.length > 1 ? 's' : ''} will be turned off and their original values restored.</p>${listHtml(todo)}`,
    ok: `Revert ${todo.length}`,
  });
  if (r !== 'ok') return;
  // Undo in reverse order, so tweaks that build on each other unwind cleanly.
  await batch(todo.slice().reverse(), 'revert', 'Revert');
}

// ---------------------------------------------------------------- FPS Boost
const loseList = (items, tone) => `<ul class="lose">${items.map((x) => `<li class="tone-${tone}">${icon('minus')}<span>${esc(x)}</span></li>`).join('')}</ul>`;

async function applyLevel(n) {
  const levels = LV();
  const lv = levels[n - 1];
  const upto = levels.slice(0, n);
  const todo = upto.flatMap((l) => l.ids).filter((id) => counted(id) && S.status[id] !== 'applied');
  if (!todo.length) { toast('ok', `${lv.name} is already active`, 'Every tweak in this level is on.'); return; }
  const reboot = todo.some((id) => tw(id).reboot);
  const adminNote = S.admin ? '' : `<div class="callout">${icon('shield-alert')}<span>You're not running as administrator, so most of these will fail. Use “Restart as administrator” first.</span></div>`;

  if (n === levels.length && n > 1) {
    const r = await dialog({
      tone: 'info',
      title: `${lv.name} mode`,
      html: `<p>${todo.length} tweak${todo.length > 1 ? 's' : ''} will be applied: everything in Essential, plus a few everyday features switched off for the most FPS:</p>
        ${loseList(lv.lose, lv.tone)}
        ${upto.slice(0, -1).some((l) => l.ids.some((id) => todo.includes(id))) ? `<div class="lose-title">Also from Essential</div>${loseList(upto.slice(0, -1).flatMap((l) => l.lose), levels[0].tone)}` : ''}
        <div class="callout calm">${icon('history')}<span>A restore point is saved first, so you can undo everything in one step. You can also turn single tweaks back on here at any time.</span></div>${adminNote}`,
      ok: 'Create restore point & apply',
    });
    if (r !== 'ok') return;
    if (!(await createRestorePoint())) {
      const again = await dialog({
        tone: 'info',
        title: "Couldn't create a restore point",
        html: `<p>Windows didn't allow one right now (System Protection may be turned off). You can still apply ${lv.name}: every tweak keeps its own backup and can be turned off here.</p>`,
        ok: 'Apply anyway',
      });
      if (again !== 'ok') return;
    }
  } else {
    const lose = upto.flatMap((l) => l.lose.map((x) => [x, l.tone]));
    const r = await dialog({
      tone: 'info',
      title: `Apply ${lv.name}?`,
      html: `<p>${todo.length} tweak${todo.length > 1 ? 's' : ''} will be applied.${lv.ids.length ? '' : ''}${reboot ? ' Some take effect after a restart.' : ''}</p>
        ${lose.length ? `<div class="lose-title">${n === 1 ? 'Small trade-offs' : 'You give up'}</div><ul class="lose">${lose.map(([x, tone]) => `<li class="tone-${tone}">${icon('minus')}<span>${esc(x)}</span></li>`).join('')}</ul>` : ''}${adminNote}`,
      ok: `Apply ${todo.length}`,
    });
    if (r !== 'ok') return;
    if (!(await maybeRestorePoint())) return;
  }
  const fx = boostRing(lv.tone);
  pillHold = true;
  try { await batch(todo, 'apply', lv.name, fx.step); } catch (e) { fx.end(false); releasePill(false); throw e; }
  const ok = levelStats().reached >= n;
  if (ok) fx.end(true, () => releasePill(true));
  else { fx.end(false); releasePill(false); }
}

// "Boost moment": while a level applies, the background ring fills up in the level's colour.
// The overlay is a child of #ring, so it shares the ring's band mask, tilt and theme spin for free.
// CSS-only: --boost-p moves once per tweak and CSS glides it there; no JS runs per frame.
function boostRing(tone) {
  const ring = $('#ring');
  ring?.querySelector('.ring-boost')?.remove();
  if (!ring || reduced()) return { step() {}, end(ok, onWin) { if (ok) onWin?.(); } };
  const el = document.createElement('span');
  el.className = `ring-boost tone-${tone}`;
  ring.appendChild(el);
  const fade = () => { el.classList.add('out'); setTimeout(() => el.remove(), 600); };
  return {
    step(done, total) { el.style.setProperty('--boost-p', String(total ? done / total : 1)); },
    end(ok, onWin) {
      if (!ok) return fade(); // failed or partial: no flash, just leave quietly
      el.style.setProperty('--boost-p', '1');
      // Let the arc close, then flash the ring and land the pill together.
      setTimeout(() => { el.classList.add('flash'); onWin?.(); setTimeout(fade, 700); }, 450);
    },
  };
}

async function stepDown(n) {
  const ids = LV().slice(n - 1).flatMap((l) => l.ids);
  await revertIds(ids, n === 1 ? 'every FPS Boost tweak' : `${LV()[n - 1].name} mode`);
}

function trackHtml(st) {
  const sel = S.boostSel;
  return `<div class="track" id="track">
    <span class="track-fill" id="track-fill"></span>
    ${st.out.map((s) => `<button class="node tone-${s.l.tone} ${s.n <= st.reached ? 'reached' : s.on ? 'partial' : ''}" data-act="boost-sel" data-n="${s.n}" aria-pressed="${sel === s.n}">
      <span class="dot">${icon(LEVEL_ICON[s.n - 1])}</span><span>${esc(s.l.name)}</span></button>`).join('')}
  </div>`;
}

function levelCardHtml(s, st) {
  const l = s.l;
  const reached = s.n <= st.reached;
  const pct = s.total ? (s.on / s.total) * 100 : 0;
  // Trade-offs are listed in the confirmation dialog, not on the card.
  const lose = '';
  const action = reached
    ? `<button class="btn btn-ghost btn-sm" data-act="boost-down" data-n="${s.n}"><span class="lbl">${icon('undo-2')}Step down</span></button>`
    : `<button class="btn btn-tone btn-sm" data-act="boost-apply" data-n="${s.n}"><span class="lbl">${icon(s.n > 1 ? 'flame' : 'rocket')}Apply ${esc(l.name)}</span></button>`;
  return `<article class="level fx tone-${l.tone} ${reached ? 'reached' : ''}" data-act="boost-sel" data-n="${s.n}" aria-selected="${S.boostSel === s.n}">
    <div class="level-top"><span class="level-num">${s.n === 1 ? 'Recommended' : 'Maximum'}</span><span class="level-ic">${icon(LEVEL_ICON[s.n - 1])}</span></div>
    <h3>${esc(l.name)}</h3>
    <p class="tagline">${esc(l.tagline)}</p>
    <p class="blurb">${esc(l.blurb)}</p>
    ${lose}
    <div><div class="meter"><span data-lv-meter="${s.n}" style="width:${pct}%"></span></div></div>
    <div class="level-foot"><span class="progress-text" data-lv-count="${s.n}">${s.on} of ${s.total} on</span>${action}</div>
  </article>`;
}

function boostDetailsHtml() {
  const n = S.boostSel;
  const l = LV()[n - 1];
  const ids = l.ids.filter((id) => S.tweaks.has(id));
  return `<div class="section-title"><h2>${esc(l.name)}${n > 1 ? ' adds' : ' includes'} ${ids.length} tweaks</h2><p>Turn any of them on or off by hand. Each one is backed up and reversible.</p></div>
    <div class="list">${ids.map((id) => rowHtml(tw(id), { showCat: true })).join('')}</div>`;
}

function boostHtml() {
  const st = levelStats();
  if (!S.boostSel) S.boostSel = Math.min(LV().length, st.reached + 1);
  return `<header class="page-head"><div class="page-icon">${icon('gauge')}</div>
      <div class="grow"><h1><span class="grad-text">FPS Boost</span></h1><p>Two modes. <strong>Essential</strong> is the strong, recommended default for maximum FPS. <strong>Performance</strong> adds everything else and turns off features you will notice.</p></div></header>
    ${trackHtml(st)}
    <div class="levels" id="levels">${st.out.map((s) => levelCardHtml(s, st)).join('')}</div>
    <div id="boost-details">${boostDetailsHtml()}</div>
    <div class="footnote">${icon('info')}<span>FPS Boost never includes Advanced tweaks or anything that lowers security (Spectre/Meltdown mitigations, Memory Integrity, the hypervisor, turning Windows Update off). Those stay in their categories, one switch at a time.</span></div>`;
}

function renderBoostStats() {
  if (S.view !== 'boost') return;
  const st = levelStats();
  const fill = $('#track-fill');
  if (fill) {
    const p = Math.max(0.001, Math.min(1, (st.value - 1) / Math.max(1, LV().length - 1)));
    fill.style.setProperty('--p', st.value >= 1 ? p : 0.001);
  }
  // Refresh cards only when their state changed (keeps hover/focus intact).
  for (const s of st.out) {
    const m = document.querySelector(`[data-lv-meter="${s.n}"]`);
    if (m) m.style.width = `${s.total ? (s.on / s.total) * 100 : 0}%`;
    const c = document.querySelector(`[data-lv-count="${s.n}"]`);
    if (c) c.textContent = `${s.on} of ${s.total} on`;
    const card = document.querySelector(`.level[data-n="${s.n}"]`);
    const reached = s.n <= st.reached;
    if (card && card.classList.contains('reached') !== reached) {
      const tmp = document.createElement('div');
      tmp.innerHTML = levelCardHtml(s, st);
      card.className = tmp.firstElementChild.className;
      card.innerHTML = tmp.firstElementChild.innerHTML;
    }
  }
  const track = $('#track');
  if (track) {
    st.out.forEach((s) => {
      const node = track.querySelector(`.node[data-n="${s.n}"]`);
      node?.classList.toggle('reached', s.n <= st.reached);
      node?.classList.toggle('partial', s.n > st.reached && s.on > 0);
    });
  }
}

function selectLevel(n) {
  S.boostSel = n;
  document.querySelectorAll('.level[data-n]').forEach((c) => c.setAttribute('aria-selected', String(Number(c.dataset.n) === n)));
  document.querySelectorAll('.node[data-n]').forEach((c) => c.setAttribute('aria-pressed', String(Number(c.dataset.n) === n)));
  const box = $('#boost-details');
  if (box) {
    box.innerHTML = boostDetailsHtml();
    if (!reduced()) {
      box.querySelectorAll('.list > *').forEach((el, j) => el.style.setProperty('--j', Math.min(j, 14)));
      box.classList.remove('entering-sub'); void box.offsetWidth; box.classList.add('entering-sub');
      setTimeout(() => box.classList.remove('entering-sub'), 900);
    }
  }
}

// ---------------------------------------------------------------- dashboard
function fmtUptime(s) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

// Colour per preset / tool so they don't all look the same.
const PRESET_COLOR = { recommended: '#22c55e', gaming: '#a855f7', privacy: '#ef4444', ctt: '#f97316' };

function hwCard(label, title, sub, render) {
  return `<div class="card hw-card fx">${render}<div class="hw-meta"><div class="spec-label">${label}</div>
    <div class="hw-title" title="${esc(title)}">${esc(title)}</div><div class="spec-sub">${sub}</div></div></div>`;
}

function hardwareHtml() {
  const s = S.sys;
  if (!s) {
    const sk = (l) => `<div class="card hw-card"><div class="hw3d"><div class="skeleton" style="width:70%;height:60px;margin:auto"></div></div><div class="hw-meta"><div class="spec-label">${l}</div><div class="skeleton" style="width:80%;margin-top:6px"></div></div></div>`;
    return [sk('Processor'), sk('Graphics'), sk('Motherboard'), sk('Memory')].join('');
  }
  const gpu = (s.gpu ?? [])[0] ?? 'Unknown';
  const gv = gpuVendor(gpu), cv = cpuVendor(s.cpu, s.cpuVendor);
  const sticks = Math.max(1, Number(s.memSticks) || 0);
  return [
    hwCard('Processor', shortCpu(s.cpu), `${cv === 'amd' ? 'AMD Ryzen' : cv === 'intel' ? 'Intel' : 'CPU'} · ${s.cores} cores / ${s.threads} threads`, cpuRender(s.cpu, s.cpuVendor)),
    hwCard('Graphics', shortGpu(gpu), { nvidia: 'NVIDIA', amd: 'AMD Radeon', intel: 'Intel Arc', generic: 'GPU' }[gv], gpuRender(gpu)),
    hwCard('Motherboard', shortBoard(s.board || 'Unknown'), 'Mainboard', boardRender()),
    hwCard('Memory', `${Math.round(s.ram)} GB ${s.memType || ''}`.trim(), `${s.memSticks ? `${sticks} stick${sticks > 1 ? 's' : ''}` : 'RAM'}${s.memSpeed ? ` · ${s.memSpeed} MT/s` : ''}`, ramRender(sticks, s.memType)),
  ].join('');
}

function stripHtml() {
  const s = S.sys;
  if (!s) return '';
  const used = s.diskSize ? 1 - s.diskFree / s.diskSize : 0;
  const item = (ic, t) => `<span class="strip-item">${icon(ic)}${t}</span>`;
  return item('app-window', `${esc(s.os)} ${esc(s.version ?? '')}`) + item('zap', esc(s.plan)) + item('clock', `Up ${fmtUptime(s.uptime)}`) +
    item('hard-drive', `${s.diskFree} GB free<span class="mini-meter ${used > 0.9 ? 'warn' : ''}"><span style="width:${(used * 100).toFixed(0)}%"></span></span>`);
}

// Semicircle gauge: one segment per FPS level (green, red) and a needle.
function gaugeSvg() {
  const cx = 150, cy = 150, r = 118;
  const pt = (deg) => [cx + r * Math.cos((deg * Math.PI) / 180), cy - r * Math.sin((deg * Math.PI) / 180)];
  const n = LV().length, span = 180 / n;
  const segs = LV().map((l, i) => {
    const c = `var(--t-${l.tone})`;
    const [x0, y0] = pt(180 - i * span - 2), [x1, y1] = pt(180 - (i + 1) * span + 2);
    return `<path class="seg-arc" data-seg="${i + 1}" style="stroke:${c};color:${c}" d="M${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)}"/>`;
  }).join('');
  const ticks = Array.from({ length: 13 }, (_, i) => {
    const a = (180 - i * 15) * Math.PI / 180, l = i % 6 ? 101 : 105;
    return `<line x1="${(cx + 95 * Math.cos(a)).toFixed(1)}" y1="${(cy - 95 * Math.sin(a)).toFixed(1)}" x2="${(cx + l * Math.cos(a)).toFixed(1)}" y2="${(cy - l * Math.sin(a)).toFixed(1)}" stroke="rgba(255,255,255,${i % 6 ? 0.22 : 0.5})" stroke-width="2" stroke-linecap="round"/>`;
  }).join('');
  return `<svg viewBox="0 0 300 165" role="img" aria-label="FPS Boost gauge">
    ${segs}${ticks}
    <g class="needle" id="needle" style="transform:rotate(-90deg)">
      <line x1="150" y1="150" x2="150" y2="62" stroke="#f1f5f9" stroke-width="3.5" stroke-linecap="round"/>
      <circle cx="150" cy="62" r="3" fill="#f1f5f9"/>
    </g>
    <circle cx="150" cy="150" r="10" fill="#14181f" stroke="#f1f5f9" stroke-width="3"/>
  </svg>`;
}

function dashboardHtml() {
  const presets = S.catalog.presets.map((p) => `
    <div class="card preset fx tint" style="--c:${PRESET_COLOR[p.id] ?? 'var(--accent)'}" data-preset="${p.id}">
      <div class="preset-head"><div class="page-icon">${icon(p.icon)}</div><h3>${esc(p.name)}</h3></div>
      <div class="meter"><span data-preset-meter="${p.id}" style="width:0%"></span></div>
      <div class="preset-foot"><span class="progress-text" data-preset-count="${p.id}"></span>
        <button class="btn btn-secondary btn-sm" data-act="preset" data-preset-id="${p.id}"><span class="lbl">Apply</span></button></div>
    </div>`).join('');
  const tool = (act, ic, color, title, sub, extra = '') => `<button class="tool fx tint" style="--c:${color}" data-act="${act}" ${extra}>${icon(ic, 'i-lg')}<span><strong>${title}</strong><span class="sub">${sub}</span></span></button>`;
  return `
    <section class="card hero fx" id="hero">
      <div>
        <div class="hero-kicker">FPS Boost</div>
        <h1 id="hero-title">Checking your PC…</h1>
        <p id="hero-sub">Reading which tweaks are already active.</p>
        <div class="hero-actions">
          <button class="btn btn-primary" data-nav-to="boost"><span class="lbl">${icon('gauge')}Open FPS Boost</span></button>
          <button class="btn btn-secondary" data-nav-to="drivers"><span class="lbl">${icon('download')}Drivers<span class="notif" data-driver-badge hidden></span></span></button>
          <button class="btn btn-secondary" data-nav-to="doctor"><span class="lbl">${icon('stethoscope')}Lag Doctor</span></button>
        </div>
      </div>
      <div class="gauge">${gaugeSvg()}<div class="gauge-read"><span id="gauge-label">Not boosted</span></div></div>
    </section>
    <div class="section-title"><h2>Your PC</h2><p class="strip" id="strip">${stripHtml()}</p></div>
    <div class="grid grid-4" id="specs">${hardwareHtml()}</div>
    <div class="section-title"><h2>Presets</h2><p>Curated sets by goal. Advanced tweaks are never included.</p><span class="spacer"></span>
      <button class="btn btn-ghost btn-sm" data-act="revert-all"><span class="lbl">${icon('undo-2')}Revert everything</span></button></div>
    <div class="grid grid-4">${presets}</div>
    <div class="section-title"><h2>Quick tools</h2></div>
    <div class="grid grid-4">
      ${tool('quick', 'swords', '#a855f7', 'Game prep', 'Close background apps', 'data-id="fse_game_prep"')}
      ${tool('quick', 'memory-stick', '#22d3ee', 'Free standby RAM', 'Empty the standby list', 'data-id="mem_free_standby"')}
      ${tool('quick', 'trash-2', '#f59e0b', 'Quick clean', 'Temp files and caches', 'data-id="clean_quick"')}
      ${tool('restore-point', 'history', '#22c55e', 'Restore point', 'Snapshot first')}
    </div>`;
}

async function renderDashStats() {
  if (S.view !== 'dashboard') return;
  for (const p of S.catalog.presets) {
    const members = p.members.filter(counted);
    const on = members.filter((id) => S.status[id] === 'applied').length;
    const m = document.querySelector(`[data-preset-meter="${p.id}"]`);
    const c = document.querySelector(`[data-preset-count="${p.id}"]`);
    if (m) m.style.width = `${members.length ? (on / members.length) * 100 : 0}%`;
    if (c) c.textContent = `${on} of ${members.length} on`;
  }
  const st = levelStats();
  const lv = LV()[st.reached - 1];
  const hero = $('#hero');
  if (hero) {
    hero.className = `card hero fx ${lv ? `tone-${lv.tone}` : ''}`;
    $('#hero-title').innerHTML = lv
      ? `<span class="hero-level">${esc(lv.name)}</span> mode is on`
      : S.scriptsLoaded ? 'Not boosted yet' : 'Checking your PC…';
    $('#hero-sub').textContent = lv
      ? `${lv.tagline} ${st.allOn} of ${st.allTotal} boost tweaks are on.`
      : S.scriptsLoaded ? `Turn on Essential for maximum FPS. ${st.allOn} of ${st.allTotal} boost tweaks are already on.` : 'Reading which tweaks are already active.';
    const needle = $('#needle');
    if (needle) requestAnimationFrame(() => { needle.style.transform = `rotate(${-90 + (st.value / LV().length) * 180}deg)`; });
    document.querySelectorAll('.seg-arc').forEach((sgm) => sgm.classList.toggle('lit', Number(sgm.dataset.seg) <= st.reached));
    const gl = $('#gauge-label');
    if (gl) gl.textContent = lv ? lv.name : `${Math.round((st.allOn / Math.max(1, st.allTotal)) * 100)}% boosted`;
  }
  renderDriverBadges();
}

async function loadSystemInfo() {
  if (S.sys) return;
  try {
    S.sys = await invoke('system_info');
    const el = $('#specs');
    if (el) el.innerHTML = hardwareHtml();
    const strip = $('#strip');
    if (strip) strip.innerHTML = stripHtml();
  } catch (e) {
    const el = $('#specs');
    if (el) el.innerHTML = `<div class="card" style="grid-column:1/-1;color:var(--muted)">Could not read system information. ${esc(e)}</div>`;
  }
}

// ---------------------------------------------------------------- Startup apps
function hueOf(s) { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; }

function startupRowHtml(e, i) {
  const busy = S.startupBusy.has(i);
  const label = (e.description && e.description.toLowerCase() !== e.name.toLowerCase()) ? e.description : '';
  const sub = [label, e.publisher].filter(Boolean).join(' · ') || (e.scope === 'machine' ? 'All users' : 'This user');
  return `<article class="row srow fx ${e.enabled ? '' : 'off'}" data-si="${i}">
    <div class="app-tile" style="--h:${hueOf(e.name)}">${esc((e.name.match(/[A-Za-z0-9]/) ?? ['?'])[0].toUpperCase())}</div>
    <div class="row-main" style="min-width:0">
      <div class="row-title"><h3>${esc(e.name)}</h3>${e.scope === 'machine' ? `<span class="badge">${icon('shield')}All users</span>` : ''}${e.source.startsWith('f') ? '<span class="badge">Startup folder</span>' : ''}</div>
      <p class="row-desc">${esc(sub)}</p>
      <div class="cmd" title="${esc(e.command)}">${esc(e.command)}</div>
    </div>
    <div class="row-ctrl">
      <button class="switch ${busy ? 'busy' : ''}" role="switch" aria-checked="${e.enabled}" data-act="startup-toggle" ${busy ? 'disabled' : ''} aria-label="Start ${esc(e.name)} with Windows"></button>
      <span class="state-label ${e.enabled ? 'on' : ''}">${busy ? 'Saving…' : e.enabled ? 'Starts with Windows' : 'Disabled'}</span>
    </div>
  </article>`;
}

function startupListHtml() {
  if (!S.startup) return `<div class="list">${[1, 2, 3, 4].map(() => `<div class="row"><div><div class="skeleton" style="width:40%"></div><div class="skeleton" style="width:70%;margin-top:10px;height:10px"></div></div><div></div></div>`).join('')}</div>`;
  if (!S.startup.length) return `<div class="empty">${icon('rocket')}<p>Nothing starts automatically when you sign in.</p></div>`;
  const on = S.startup.filter((e) => e.enabled).length;
  return `<div class="toolbar"><span class="progress-text">${on} of ${S.startup.length} start with Windows</span></div>
    <div class="list">${S.startup.map(startupRowHtml).join('')}</div>`;
}

function startupHtml(c) {
  return `<header class="page-head"><div class="page-icon">${icon(c.icon)}</div>
      <div class="grow"><h1>${esc(c.name)}</h1><p>${esc(c.blurb)}</p></div>
      <button class="btn btn-ghost btn-sm" data-act="startup-refresh"><span class="lbl">${icon('rotate-ccw')}Refresh</span></button></header>
    <div id="startup-box">${startupListHtml()}</div>
    <div class="footnote">${icon('info')}<span>Disabling an app here only stops it from launching at sign-in. You can still open it yourself, and turn it back on at any time. “All users” entries need administrator rights.</span></div>`;
}

async function loadStartup(force = false) {
  if (S.startup && !force) return;
  if (force) { S.startup = null; const b = $('#startup-box'); if (b) b.innerHTML = startupListHtml(); }
  try {
    S.startup = await invoke('startup_list');
  } catch (e) {
    S.startup = [];
    toast('err', 'Could not read startup apps', String(e));
  }
  const box = $('#startup-box');
  if (box) {
    box.innerHTML = startupListHtml();
    if (!reduced()) {
      box.querySelectorAll('.list > *').forEach((el, j) => el.style.setProperty('--j', Math.min(j, 14)));
      box.classList.remove('entering-sub'); void box.offsetWidth; box.classList.add('entering-sub');
      setTimeout(() => box.classList.remove('entering-sub'), 900);
    }
  }
}

async function toggleStartup(i) {
  const e = S.startup?.[i];
  if (!e || S.startupBusy.has(i)) return;
  const row = document.querySelector(`.srow[data-si="${i}"]`);
  const redraw = () => { const r = document.querySelector(`.srow[data-si="${i}"]`); if (r) { const t = document.createElement('div'); t.innerHTML = startupRowHtml(S.startup[i], i); r.className = t.firstElementChild.className; r.innerHTML = t.firstElementChild.innerHTML; } };
  S.startupBusy.add(i);
  redraw();
  try {
    await invoke('startup_set', { source: e.source, name: e.name, enabled: !e.enabled });
    e.enabled = !e.enabled;
    toast('ok', `${e.name} ${e.enabled ? 'will start with Windows' : 'no longer starts with Windows'}`);
  } catch (err) {
    toast('err', `Could not change ${e.name}`, String(err));
  }
  S.startupBusy.delete(i);
  redraw();
  row && document.querySelector(`.srow[data-si="${i}"] .switch`)?.focus({ preventScroll: true });
  const pt = document.querySelector('#startup-box .progress-text');
  if (pt) pt.textContent = `${S.startup.filter((x) => x.enabled).length} of ${S.startup.length} start with Windows`;
}

// ---------------------------------------------------------------- Games
// Per-game switches for Steam, Epic and hand-added games. Each one reads its live state from the
// registry; Lagless backs up what it replaces and puts it back when the switch goes off. Changes
// show in Activity with the game's name.
const GAME_SW = [
  ['cpu', 'cpu', 'High CPU priority', 'Runs ahead of background apps'],
  ['gpu', 'monitor', 'High-performance GPU', 'Always uses your fastest GPU'],
  ['fso', 'maximize', 'No fullscreen optimizations', 'Real fullscreen, less input lag'],
];
const GAME_SRC = { steam: 'Steam', epic: 'Epic', added: 'Added' };
const gameOf = (id) => S.games?.find((g) => g.id === id);
const gameOns = (g) => GAME_SW.map(([k]) => k).filter((k) => g.state?.[k]);
const swLabel = (k) => GAME_SW.find(([x]) => x === k)?.[2] ?? k;
const exeFile = (p) => String(p ?? '').split('\\').pop();

function gameSwitchHtml(g, [k, ic, label, hint]) {
  const busy = S.gameBusy.has(`${g.id}|${k}`);
  const checked = busy ? S.gameBusy.get(`${g.id}|${k}`) : !!g.state?.[k];
  const needAdmin = k === 'cpu' && !S.admin;
  // A missing exe can still be switched off, never on.
  const dis = busy || !g.exe || needAdmin || (!g.found && !checked);
  const text = busy ? (checked ? 'Turning on…' : 'Turning off…') : needAdmin ? 'Needs admin' : checked ? 'On' : 'Off';
  const tip = k === 'cpu' && g.exe ? ` title="Applies to every program named ${esc(exeFile(g.exe))}"` : '';
  return `<div class="gsw ${checked ? 'on' : ''}"${tip}>
    <span class="gsw-ic">${icon(ic)}</span>
    <span class="gsw-text"><strong>${label}</strong><small>${hint}</small></span>
    <span class="gsw-ctrl"><button class="switch ${busy ? 'busy' : ''}" role="switch" aria-checked="${checked}" data-act="game-toggle" data-sw="${k}" ${dis ? 'disabled' : ''} aria-label="${label} for ${esc(g.name)}"></button>
      <span class="state-label ${checked && !busy ? 'on' : ''}">${text}</span></span>
  </div>`;
}

function gameRowHtml(g) {
  const on = gameOns(g).length;
  const hide = S.gameQuery && !g.name.toLowerCase().includes(S.gameQuery.trim().toLowerCase());
  const warn = !g.exe ? '<span class="badge moderate">No .exe found</span>' : !g.found ? '<span class="badge moderate">.exe is missing</span>' : '';
  return `<article class="row game fx ${on ? 'is-on' : ''}" data-gid="${esc(g.id)}" data-name="${esc(g.name.toLowerCase())}" ${hide ? 'hidden' : ''}>
    <div class="game-head">
      <div class="app-tile" style="--h:${hueOf(g.name)}">${esc((g.name.match(/[A-Za-z0-9]/) ?? ['?'])[0].toUpperCase())}</div>
      <div class="row-main" style="min-width:0">
        <div class="row-title"><h3>${esc(g.name)}</h3><span class="badge src-${esc(g.source)}">${GAME_SRC[g.source] ?? 'Added'}</span>${on ? `<span class="badge info">${on} on</span>` : ''}${warn}</div>
        <div class="cmd" title="${esc(g.exe ?? '')}">${g.exe ? esc(g.exe) : 'Lagless couldn’t tell which .exe starts this game. Pick it yourself.'}</div>
      </div>
      <div class="game-acts">
        <button class="btn btn-ghost btn-sm" data-act="game-exe" aria-label="${g.exe ? 'Change' : 'Pick'} the .exe for ${esc(g.name)}"><span class="lbl">${icon('folder-open')}${g.exe ? 'Change .exe' : 'Pick .exe'}</span></button>
        ${g.custom ? `<button class="btn btn-ghost btn-sm" data-act="game-exe-reset" aria-label="Use the .exe Lagless found for ${esc(g.name)}"><span class="lbl">${icon('rotate-ccw')}Use found .exe</span></button>` : ''}
        ${g.source === 'added' ? `<button class="btn btn-ghost btn-sm" data-act="game-remove" aria-label="Remove ${esc(g.name)}"><span class="lbl">${icon('trash-2')}Remove</span></button>` : ''}
      </div>
    </div>
    <div class="game-sw">${GAME_SW.map((sw) => gameSwitchHtml(g, sw)).join('')}</div>
  </article>`;
}

function gamesCountText() {
  const n = S.games?.length ?? 0, tuned = (S.games ?? []).filter((g) => gameOns(g).length).length;
  return `${plural(n, 'game')}${tuned ? ` · ${tuned} tuned` : ''}`;
}

function gamesListHtml() {
  const list = S.games;
  // The search box only shows above 8 games; without it a leftover query would hide rows for good.
  if (list && list.length <= 8) S.gameQuery = '';
  if (!list) return `<div class="list">${[1, 2, 3].map(() => `<div class="row"><div><div class="skeleton" style="width:40%"></div><div class="skeleton" style="width:70%;margin-top:10px;height:10px"></div></div><div></div></div>`).join('')}</div>`;
  if (!list.length) {
    return `<div class="card"><div class="empty">${icon('swords')}<p>No Steam or Epic games found on this PC.<br>Add any game by picking its .exe.</p>
      <button class="btn btn-secondary btn-sm" data-act="game-add"><span class="lbl">${icon('plus')}Add a game</span></button></div></div>`;
  }
  const search = list.length > 8
    ? `<label class="game-search">${icon('search')}<input type="search" class="field" id="game-q" placeholder="Find a game" aria-label="Find a game" value="${esc(S.gameQuery)}" autocomplete="off" spellcheck="false"></label>` : '';
  const none = S.gameQuery && !list.some((g) => g.name.toLowerCase().includes(S.gameQuery.trim().toLowerCase()));
  return `<div class="toolbar">${search}<span class="progress-text" id="games-count">${gamesCountText()}</span></div>
    <div class="list" id="games-list">${list.map(gameRowHtml).join('')}</div>
    <div class="empty" id="games-none" ${none ? '' : 'hidden'}>${icon('search')}<p>No game matches “<span data-q>${esc(S.gameQuery)}</span>”.</p></div>`;
}

function gamesHtml(c) {
  return `<header class="page-head"><div class="page-icon">${icon(c.icon)}</div>
      <div class="grow"><h1>${esc(c.name)}</h1><p>${esc(c.blurb)}</p></div>
      <button class="btn btn-ghost btn-sm" data-act="games-refresh"><span class="lbl">${icon('rotate-ccw')}Refresh</span></button>
      <button class="btn btn-secondary btn-sm" data-act="game-add"><span class="lbl">${icon('plus')}Add a game</span></button></header>
    <div id="games-box">${gamesListHtml()}</div>
    <div class="footnote">${icon('info')}<span>Lagless finds games from Steam and Epic and guesses the .exe that runs each one. If it picked the wrong one, change it. Changes start working the next time you launch the game. Every switch backs up what it changes and shows in Activity. High CPU priority needs administrator rights and applies to every program with the same file name.</span></div>`;
}

// Redraws the list in place. Keeps keyboard focus on the same control (or the search box).
function renderGames({ animate = false } = {}) {
  renderGamesCount();
  if (S.cats.get(S.view)?.view !== 'games') return;
  const box = $('#games-box');
  if (!box) return;
  const a = document.activeElement;
  const gid = a?.closest?.('[data-gid]')?.dataset.gid, act = a?.dataset?.act, sw = a?.dataset?.sw;
  const inSearch = a?.id === 'game-q', caret = inSearch ? a.selectionStart : 0;
  box.innerHTML = gamesListHtml();
  if (animate && !reduced()) {
    box.querySelectorAll('.list > *').forEach((el, j) => el.style.setProperty('--j', Math.min(j, 14)));
    box.classList.remove('entering-sub'); void box.offsetWidth; box.classList.add('entering-sub');
    setTimeout(() => box.classList.remove('entering-sub'), 900);
  }
  if (inSearch) { const q = $('#game-q'); q?.focus({ preventScroll: true }); q?.setSelectionRange(caret, caret); }
  else if (gid) focusGameCtrl(gid, act, sw);
}

function focusGameCtrl(gid, act, sw) {
  const row = document.querySelector(`.game[data-gid="${CSS.escape(gid)}"]`);
  if (!row) return;
  const sel = act ? `[data-act="${act}"]${sw ? `[data-sw="${sw}"]` : ''}` : '[data-act]';
  (row.querySelector(sel) ?? row.querySelector('[data-act]'))?.focus({ preventScroll: true });
}

function updateGameRow(id) {
  const g = gameOf(id);
  const el = document.querySelector(`.game[data-gid="${CSS.escape(id)}"]`);
  if (!g || !el) return renderGames();
  const a = document.activeElement, mine = el.contains(a);
  const act = a?.dataset?.act, sw = a?.dataset?.sw;
  const tmp = document.createElement('div');
  tmp.innerHTML = gameRowHtml(g);
  const fresh = tmp.firstElementChild;
  el.className = fresh.className;
  el.innerHTML = fresh.innerHTML;
  if (mine) focusGameCtrl(id, act, sw);
  const c = $('#games-count');
  if (c) c.textContent = gamesCountText();
  renderGamesCount();
}

function renderGamesCount() {
  const c = document.querySelector('[data-count="games"]');
  if (!c || !S.games) return;
  const tuned = S.games.filter((g) => gameOns(g).length).length;
  c.textContent = S.games.length ? `${tuned}/${S.games.length}` : '';
}

async function loadGames({ force = false, quiet = false } = {}) {
  if ((S.games && !force) || S.gamesLoading) return;
  S.gamesLoading = true;
  if (force) { S.games = null; renderGames(); }
  try {
    S.games = await invoke('games_list');
  } catch (e) {
    S.games = [];
    if (!quiet) toast('err', 'Could not look for games', String(e));
  }
  S.gamesLoading = false;
  renderGames({ animate: true });
}

function filterGames(q) {
  S.gameQuery = q;
  const w = q.trim().toLowerCase();
  let shown = 0;
  document.querySelectorAll('#games-list .game').forEach((r) => { r.hidden = !!w && !r.dataset.name.includes(w); if (!r.hidden) shown++; });
  const none = $('#games-none');
  if (none) { none.hidden = shown > 0; none.querySelector('[data-q]').textContent = q; }
}

// From Ctrl+K: open the Games page and point at the game.
function openGame(id) {
  S.gameQuery = '';
  setView('games');
  const go = () => {
    const row = document.querySelector(`.game[data-gid="${CSS.escape(id)}"]`);
    if (!row) return false;
    row.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
    row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash');
    (row.querySelector('.switch:not(:disabled)') ?? row.querySelector('[data-act]'))?.focus({ preventScroll: true });
    return true;
  };
  if (!go()) loadGames().then(go);
}

async function toggleGame(id, k) {
  const g = gameOf(id);
  const key = `${id}|${k}`;
  if (!g?.exe || S.gameBusy.has(key)) return;
  const on = !g.state?.[k];
  // The busy switch is disabled, which drops focus; give it back afterwards if nothing else took it.
  const hadFocus = document.activeElement?.closest?.('[data-gid]')?.dataset.gid === id;
  S.gameBusy.set(key, on);
  updateGameRow(id);
  try {
    g.state = await invoke('game_set', { exe: g.exe, name: g.name, switch: k, on });
    toast('ok', `${swLabel(k)} ${on ? 'on' : 'off'} for ${g.name}`, on ? 'Starts working the next time you launch the game.' : 'The original setting is back.');
  } catch (e) {
    toast('err', `Could not change ${g.name}`, String(e));
  }
  S.gameBusy.delete(key);
  updateGameRow(id);
  if (hadFocus && (!document.activeElement || document.activeElement === document.body)) focusGameCtrl(id, 'game-toggle', k);
  if (S.view === 'activity') loadHistory();
}

// Turns switches on/off one by one. Returns the names of the ones that failed.
async function setGameSwitches(exe, name, keys, on, into) {
  const bad = [];
  for (const k of keys) {
    try { const st = await invoke('game_set', { exe, name, switch: k, on }); if (into) into.state = st; } catch (e) { bad.push(`${swLabel(k)}: ${e}`); }
  }
  return bad;
}

// Pick (or go back to) a different exe. Switches that were on move to the new exe, so nothing is
// left behind on the old one.
async function changeGameExe(id, reset = false) {
  const g = gameOf(id);
  if (!g || S.gamesBusy) return;
  const ons = g.exe ? gameOns(g) : [];
  // High CPU priority can only be turned off as admin. Moving it now would leave it on for the old
  // .exe with nothing in Lagless pointing at it any more.
  if (ons.includes('cpu') && !S.admin) {
    toast('warn', `Can’t change the .exe for ${g.name} yet`, 'High CPU priority is on for the current .exe, and only an administrator can turn it off. Restart Lagless as administrator, or turn the other switches off and keep this .exe.');
    return;
  }
  let fresh = null;
  S.gamesBusy = true;
  try {
    fresh = await invoke(reset ? 'game_reset_exe' : 'game_pick_exe', { id });
  } catch (e) {
    toast('err', `Could not change the .exe for ${g.name}`, String(e));
  } finally { S.gamesBusy = false; }
  if (!fresh) return; // cancelled
  const same = (fresh.exe ?? '').toLowerCase() === (g.exe ?? '').toLowerCase();
  const old = { ...g };
  Object.assign(g, fresh);
  if (same || !ons.length) {
    updateGameRow(id);
    if (!same) toast('ok', `${g.name} now uses ${exeFile(g.exe)}`);
    return;
  }
  S.gamesBusy = true;
  const t = toast('info', `Moving ${plural(ons.length, 'switch', 'switches')} to ${exeFile(g.exe)}…`, '', 0);
  const bad = await setGameSwitches(old.exe, old.name, ons, false);
  if (g.found) bad.push(...await setGameSwitches(g.exe, g.name, ons, true, g));
  t.close();
  S.gamesBusy = false;
  updateGameRow(id);
  if (bad.length) toast('warn', `${g.name} now uses ${exeFile(g.exe)}`, `Some switches didn’t move:\n${bad.join('\n')}`);
  // The new .exe isn't there, so the switches were only turned off on the old one.
  else if (!g.found) toast('warn', `${plural(ons.length, 'switch', 'switches')} turned off for ${g.name}`, `${g.exe ? `${exeFile(g.exe)} isn’t there` : 'Lagless found no .exe for it'}, so they couldn’t move. Pick the game’s .exe, then turn them on again.`);
  else toast('ok', `${g.name} now uses ${exeFile(g.exe)}`, `${plural(ons.length, 'switch', 'switches')} moved with it.`);
  if (S.view === 'activity') loadHistory();
}

async function addGame() {
  if (S.gamesBusy) return;
  S.gamesBusy = true;
  let g = null;
  try { g = await invoke('game_add'); } catch (e) { toast('err', 'Could not add the game', String(e)); } finally { S.gamesBusy = false; }
  if (!g) return;
  S.games = [...(S.games ?? []), g].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  S.gameQuery = '';
  renderGames();
  openGame(g.id);
  toast('ok', `${g.name} added`, 'Turn on the switches you want for it.');
}

async function removeGame(id) {
  const g = gameOf(id);
  if (!g || g.source !== 'added' || S.gamesBusy) return;
  const ons = g.exe ? gameOns(g) : [];
  const r = await dialog({
    title: `Remove ${g.name}?`,
    html: ons.length
      ? `<p>Lagless first turns off ${ons.length > 1 ? `the ${ons.length} switches that are on` : 'the switch that is on'} and puts the original settings back, then removes it from the list.</p>`
      : '<p>It is only removed from this list. Nothing on your PC changes.</p>',
    ok: 'Remove',
  });
  if (r !== 'ok') return;
  S.gamesBusy = true;
  try {
    const bad = await setGameSwitches(g.exe, g.name, ons, false, g);
    if (bad.length) { updateGameRow(id); toast('err', `${g.name} was not removed`, `Turn these off first:\n${bad.join('\n')}`); return; }
    await invoke('game_remove', { id });
    S.games = S.games.filter((x) => x.id !== id);
    renderGames();
    $('#view [data-act="game-add"]')?.focus({ preventScroll: true });
    toast('ok', `${g.name} removed`);
  } catch (e) {
    toast('err', `Could not remove ${g.name}`, String(e));
  } finally { S.gamesBusy = false; }
}

// ---------------------------------------------------------------- Software & Apps
// Windows apps, extras (capabilities) and optional features from Lagless's own list. Pick some,
// then uninstall or install them in one go. Status comes from one PowerShell read (cached by the
// backend); every change goes through the backend by id and shows in Activity.
const APP_SECTIONS = [
  ['apps', 'Windows apps', 'Store apps that come with Windows.', (a) => a.kind === 'appx' || a.kind === 'script'],
  ['extras', 'Windows extras', 'Optional parts of Windows, the same list as Settings, Optional features.', (a) => a.kind === 'capability'],
  ['features', 'Optional features', 'Windows features you turn on or off. Most finish after a restart.', (a) => a.kind === 'feature'],
];
const APPS_VIEW_KEY = 'lagless-apps-view';
const appById = (id) => S.appById.get(id);
const appNeedsAdmin = (a) => a.kind === 'capability' || a.kind === 'feature';
const appSt = (a) => S.apps?.items?.[a.id] ?? null;
const appWords = (a) => `${a.name} ${a.desc} ${a.group} ${a.keys ?? ''} ${(a.appx ?? []).join(' ')} ${a.capability ?? ''} ${a.feature ?? ''}`.toLowerCase();

// Hidden: things this PC doesn't have at all (Recall, Hello Face), and retired apps that are gone
// already (nothing to do with them) unless the user asks to see those.
function appShown(a) {
  const st = appSt(a);
  if (st?.available === false && a.hide_absent) return false;
  if (a.noreinstall && st && st.installed !== true && !S.appsShowGone) return false;
  return true;
}
const appMatches = (a, q) => q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => appWords(a).includes(w));
const appsVisible = () => S.appList.filter((a) => appShown(a) && appMatches(a, S.appQuery));

// Why an item can't be picked right now ('' = it can).
function appLock(a) {
  if (S.appRun.has(a.id)) return 'busy';
  if (appNeedsAdmin(a) && !S.admin) return 'admin';
  const st = appSt(a);
  if (st?.available === false) return 'absent';
  if (a.noreinstall && st && st.installed !== true) return 'gone';
  return '';
}
const appCanRemove = (a) => !!S.apps && !appLock(a) && appSt(a)?.installed !== false;
const appCanInstall = (a) => !!S.apps && !appLock(a) && appSt(a)?.installed !== true && !a.noreinstall;
const appSelected = () => S.appList.filter((a) => S.appSel.has(a.id) && !appLock(a));

function appPills(a) {
  const st = appSt(a), run = S.appRun.get(a.id), last = S.appLast[a.id];
  const pill = (cls, ic, text, tip = '') => `<span class="pill ${cls}"${tip ? ` title="${esc(tip)}"` : ''}>${icon(ic)}${esc(text)}</span>`;
  const out = [];
  if (run) out.push(`<span class="pill busy"><span class="spinner" aria-hidden="true"></span>${run === 'install' ? 'Installing…' : 'Removing…'}</span>`);
  else if (!S.apps) out.push('<span class="pill muted"><span class="spinner" aria-hidden="true"></span>Checking…</span>');
  else if (st?.available === false) out.push(pill('muted', 'minus', 'Not on this PC', 'This version of Windows doesn’t include or offer it.'));
  else if (st?.installed === true) out.push(pill('ok', 'check', 'Installed', st.provisioned ? 'Also set up for new user accounts.' : ''));
  else if (st?.installed === false) out.push(pill('muted', 'minus', 'Not installed'));
  else out.push(pill('muted', 'info', 'Status unknown', S.admin ? 'Windows didn’t report this one.' : 'Restart Lagless as administrator to check it.'));
  if (st?.pending) out.push(pill('info', 'power', 'Restart to finish', 'A change to this is waiting for a restart.'));
  else if (a.restart) out.push(pill('info', 'power', 'Restart needed', 'Turning this on or off finishes after a restart.'));
  if (a.warn) out.push(pill('warn', 'triangle-alert', 'Warning', a.warn));
  if (a.noreinstall) out.push(pill('danger', 'flag', 'Can’t reinstall', a.gone));
  if (appNeedsAdmin(a) && !S.admin) out.push(pill('admin', 'shield', 'Needs admin', 'Restart Lagless as administrator to change this.'));
  if (last && !last.ok && !run) out.push(pill('danger', 'x', 'Failed', last.message));
  return out.join('');
}

function appCardHtml(a) {
  const lock = appLock(a), st = appSt(a);
  const sel = S.appSel.has(a.id) && !lock;
  const cls = ['appc', 'fx', sel && 'is-sel', lock && lock !== 'busy' && 'is-locked', st?.installed === true && 'is-in', lock === 'busy' && 'is-busy'].filter(Boolean).join(' ');
  // Screen readers get the warning texts the pills only show on hover.
  const more = [a.warn && `Warning: ${a.warn}`, a.noreinstall && `Can’t reinstall: ${a.gone}`, lock === 'admin' && 'Needs administrator rights.'].filter(Boolean).join(' ');
  return `<label class="${cls}" data-app="${a.id}">
    <input type="checkbox" class="appc-check" ${sel ? 'checked' : ''} ${lock ? 'disabled' : ''} aria-labelledby="appn-${a.id}" aria-describedby="appd-${a.id}">
    <span class="appc-box" aria-hidden="true">${icon('check')}</span>
    <span class="appc-icon" aria-hidden="true">${icon(a.icon)}</span>
    <span class="appc-main"><span class="appc-name" id="appn-${a.id}">${esc(a.name)}</span><span class="appc-desc">${esc(a.desc)}</span>
      <span class="appc-pills">${appPills(a)}</span></span>
    <span class="sr-only" id="appd-${a.id}">${esc(a.desc)} ${esc(more)}</span>
  </label>`;
}

function appsBodyHtml() {
  const q = S.appQuery.trim();
  let h = '', total = 0;
  for (const [key, title, blurb, test] of APP_SECTIONS) {
    const items = S.appList.filter((a) => test(a) && appShown(a) && appMatches(a, q));
    total += items.length;
    if (!items.length) continue;
    const inst = S.apps ? items.filter((a) => appSt(a)?.installed === true).length : null;
    h += `<section class="apps-sec" aria-labelledby="apps-h-${key}"><div class="section-title"><h2 id="apps-h-${key}">${title}</h2><p>${inst != null ? `${inst} of ${items.length} installed · ` : ''}${blurb}</p></div>`;
    if (key === 'apps' && !q) {
      for (const g of [...new Set(items.map((a) => a.group))]) {
        h += `<h3 class="apps-group">${esc(g)}</h3><div class="apps-grid">${items.filter((a) => a.group === g).map(appCardHtml).join('')}</div>`;
      }
    } else {
      h += `<div class="apps-grid">${items.map(appCardHtml).join('')}</div>`;
    }
    h += '</section>';
  }
  if (!total) h = `<div class="empty">${icon('search')}<p>Nothing matches “${esc(q)}”.</p></div>`;
  const gone = S.apps ? S.appList.filter((a) => a.noreinstall && appSt(a) && appSt(a).installed !== true && appMatches(a, q)).length : 0;
  if (gone) {
    h += `<p class="apps-more">${icon('flag')}<span>${S.appsShowGone ? `Showing ${plural(gone, 'retired item')} Microsoft no longer offers. ${gone > 1 ? 'They aren’t' : 'It isn’t'} on this PC.` : `${plural(gone, 'retired item')} Microsoft no longer offers ${gone > 1 ? 'are' : 'is'} hidden because ${gone > 1 ? 'they aren’t' : 'it isn’t'} on this PC.`}
      <button class="link-btn" data-act="apps-gone">${S.appsShowGone ? 'Hide' : 'Show'}</button></span></p>`;
  }
  return h;
}

function appsSelBox(kind, label) {
  return `<label class="chk"><input type="checkbox" data-sel="${kind}"><span>${label}</span></label>`;
}

function appsHtml(c) {
  const viewBtn = (v, ic, label) => `<button data-act="apps-view" data-v="${v}" aria-pressed="${S.appView === v}" aria-label="${label}" title="${label}">${icon(ic)}</button>`;
  return `<header class="page-head apps-head"><div class="page-icon">${icon(c.icon)}</div>
      <div class="grow"><h1>${esc(c.name)}</h1><p>${esc(c.blurb)}</p></div></header>
    <div class="apps-tools" role="region" aria-label="Search and actions">
      <div class="apps-bar">
        <label class="game-search apps-search">${icon('search')}<input type="search" class="field" id="apps-q" placeholder="Search apps and features" aria-label="Search apps and features" value="${esc(S.appQuery)}" autocomplete="off" spellcheck="false"></label>
        <span class="spacer"></span>
        <button class="btn btn-ghost btn-sm" data-act="apps-refresh" aria-label="Refresh status"><span class="lbl">${icon('rotate-ccw')}Refresh</span></button>
        <button class="btn btn-secondary btn-sm" data-act="apps-install" id="apps-install"><span class="lbl">${icon('download')}<span data-l>Install selected</span></span></button>
        <button class="btn btn-danger btn-sm" data-act="apps-uninstall" id="apps-uninstall"><span class="lbl">${icon('trash-2')}<span data-l>Uninstall selected</span></span></button>
      </div>
      <div class="apps-selrow">
        <div class="apps-picks" role="group" aria-label="Quick select">${appsSelBox('all', 'Select all')}${appsSelBox('installed', 'Select installed')}${appsSelBox('missing', 'Select not installed')}</div>
        <span class="progress-text" id="apps-count" aria-live="polite"></span>
        <span class="spacer"></span>
        <div class="seg apps-viewseg" role="group" aria-label="Layout">${viewBtn('grid', 'layout-grid', 'Grid view')}${viewBtn('list', 'list', 'List view')}</div>
      </div>
    </div>
    <div id="apps-box" class="apps-box ${S.appView === 'list' ? 'as-list' : ''}">${appsBodyHtml()}</div>
    <div class="footnote">${icon('info')}<span>Store apps are removed for every user and from the setup for new accounts when Lagless runs as administrator, otherwise just for your account. Reinstalling downloads them from the Microsoft Store. Windows extras and optional features need administrator rights. Everything you change shows in Activity, and if a Windows update puts back an app you removed, Lagless tells you.</span></div>`;
}

// The parts around the grid that follow the selection: quick-select boxes, counts, buttons.
function renderAppsChrome() {
  if (S.cats.get(S.view)?.view !== 'apps') return;
  const vis = appsVisible().filter((a) => !appLock(a));
  const sets = {
    all: vis,
    installed: vis.filter((a) => appSt(a)?.installed === true),
    missing: vis.filter((a) => appSt(a)?.installed === false && !a.noreinstall),
  };
  document.querySelectorAll('#view [data-sel]').forEach((box) => {
    const list = sets[box.dataset.sel] ?? [];
    const n = list.filter((a) => S.appSel.has(a.id)).length;
    box.checked = list.length > 0 && n === list.length;
    box.indeterminate = n > 0 && n < list.length;
    box.disabled = !S.apps || !list.length || S.appsBusy;
  });
  const sel = appSelected();
  const rm = sel.filter(appCanRemove).length, add = sel.filter(appCanInstall).length;
  const c = $('#apps-count');
  if (c) c.textContent = !S.apps ? 'Checking what’s installed…' : sel.length ? `${sel.length} selected` : 'Nothing selected';
  const set = (id, n, label) => {
    const b = document.getElementById(id);
    if (!b) return;
    b.disabled = !n || S.appsBusy || S.appsLoading;
    b.querySelector('[data-l]').textContent = n ? `${label} (${n})` : label;
  };
  set('apps-uninstall', rm, 'Uninstall selected');
  set('apps-install', add, 'Install selected');
  const r = $('#view [data-act="apps-refresh"]');
  if (r) r.disabled = S.appsBusy || S.appsLoading;
}

// Redraws the grid in place, keeping focus on the same card (or the search box).
function renderApps({ animate = false } = {}) {
  if (S.cats.get(S.view)?.view !== 'apps') return;
  const box = $('#apps-box');
  if (!box) return;
  const a = document.activeElement;
  const aid = a?.closest?.('[data-app]')?.dataset.app;
  const inSearch = a?.id === 'apps-q';
  box.className = `apps-box ${S.appView === 'list' ? 'as-list' : ''}`;
  box.innerHTML = appsBodyHtml();
  if (animate && !reduced()) {
    box.querySelectorAll('.apps-grid').forEach((g) => [...g.children].forEach((el, j) => el.style.setProperty('--j', Math.min(j, 14))));
    box.classList.remove('entering-sub'); void box.offsetWidth; box.classList.add('entering-sub');
    setTimeout(() => box.classList.remove('entering-sub'), 900);
  }
  if (!inSearch && aid) focusAppCard(aid);
  renderAppsChrome();
}

function focusAppCard(id) {
  const card = document.querySelector(`.appc[data-app="${CSS.escape(id)}"]`);
  const input = card?.querySelector('input');
  if (input && !input.disabled) input.focus({ preventScroll: true });
}

function updateAppCard(id) {
  const el = document.querySelector(`.appc[data-app="${CSS.escape(id)}"]`);
  const a = appById(id);
  if (!el || !a) return;
  const had = el.contains(document.activeElement);
  const tmp = document.createElement('div');
  tmp.innerHTML = appCardHtml(a);
  const fresh = tmp.firstElementChild;
  el.className = fresh.className;
  el.innerHTML = fresh.innerHTML;
  if (had) el.querySelector('input:not(:disabled)')?.focus({ preventScroll: true });
}

async function loadApps({ force = false, quiet = false } = {}) {
  if (S.apps && !force) return;
  // A forced reload asked for mid-read (after an install or removal) runs once this read is done.
  if (S.appsLoading) { if (force) S.appsReload = true; return; }
  S.appsLoading = true;
  renderAppsChrome();
  try {
    const st = await invoke('apps_status', { refresh: force });
    S.apps = st;
    if (!st.ok && !quiet) toast('warn', 'Could not read every app’s status', st.error || 'Some items show as unknown.');
  } catch (e) {
    if (!quiet) toast('err', 'Could not read installed apps', String(e));
  }
  S.appsLoading = false;
  if (S.appsReload) { S.appsReload = false; return loadApps({ force: true, quiet: true }); }
  // Drop picks that can't be acted on any more.
  for (const id of [...S.appSel]) { const a = appById(id); if (!a || appLock(a)) S.appSel.delete(id); }
  renderApps({ animate: !force });
  renderBanners(); // the "Windows put back" banner needs the status
}

function filterApps(q) {
  S.appQuery = q;
  renderApps();
}

function toggleAppSel(id, on) {
  const a = appById(id);
  if (!a || appLock(a)) return;
  on ? S.appSel.add(id) : S.appSel.delete(id);
  document.querySelector(`.appc[data-app="${CSS.escape(id)}"]`)?.classList.toggle('is-sel', on);
  renderAppsChrome();
}

function quickSelect(kind, on) {
  const vis = appsVisible().filter((a) => !appLock(a));
  const list = kind === 'installed' ? vis.filter((a) => appSt(a)?.installed === true)
    : kind === 'missing' ? vis.filter((a) => appSt(a)?.installed === false && !a.noreinstall) : vis;
  for (const a of list) on ? S.appSel.add(a.id) : S.appSel.delete(a.id);
  renderApps();
}

// From Ctrl+K: open the page with the search filled in and point at the card.
function openApp(id) {
  const a = appById(id);
  if (!a) return;
  S.appQuery = a.name;
  if (a.noreinstall) S.appsShowGone = true;
  setView('apps');
  const go = () => {
    const card = document.querySelector(`.appc[data-app="${CSS.escape(id)}"]`);
    if (!card) return false;
    card.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
    card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash');
    const input = card.querySelector('input');
    (input && !input.disabled ? input : $('#apps-q'))?.focus({ preventScroll: true });
    return true;
  };
  if (!go()) loadApps().then(() => go() || $('#apps-q')?.focus({ preventScroll: true }));
}

const appsBack = () => {
  if (!S.apps?.removed) return [];
  const drift = new Set(driftNow());
  return S.apps.removed.map(appById).filter((a) => a && appSt(a)?.installed === true && !(a.tweak && drift.has(a.tweak)));
};

function confirmListHtml(list, kind) {
  return `<ul class="apps-confirm">${list.map((a) => {
    const notes = [];
    if (kind === 'uninstall' && a.warn) notes.push(`<span class="c-bad">${icon('triangle-alert')}${esc(a.warn)}</span>`);
    if (kind === 'uninstall' && a.noreinstall) notes.push(`<span class="c-bad strong">${icon('flag')}Can’t reinstall: ${esc(a.gone)}</span>`);
    if (kind === 'install' && a.kind === 'appx' && !a.store) notes.push(`<span class="c-note">Opens its Microsoft Store page to install.</span>`);
    return `<li>${icon(a.icon)}<span><b>${esc(a.name)}</b>${notes.join('')}</span></li>`;
  }).join('')}</ul>`;
}

async function appsRun(kind, ids = null) {
  if (S.appsBusy) return;
  const install = kind === 'install';
  const picked = ids ? ids.map(appById).filter(Boolean) : appSelected();
  const todo = picked.filter(install ? appCanInstall : appCanRemove);
  // Retired apps that are still installed count as "already installed", not as "no longer offered".
  const cant = install ? picked.filter((a) => a.noreinstall && appSt(a)?.installed !== true) : [];
  const skipped = picked.length - todo.length - cant.length;
  if (!todo.length) {
    toast('info', install ? 'Nothing to install' : 'Nothing to uninstall', cant.length ? `Microsoft no longer offers ${cant.map((a) => a.name).join(', ')}.` : install ? 'Everything you picked is installed already.' : 'Nothing you picked is installed.');
    return;
  }
  const restart = todo.some((a) => a.restart || a.kind === 'feature');
  const bad = !install && todo.some((a) => a.warn || a.noreinstall);
  const n = todo.length, what = plural(n, 'item');
  let html = install
    ? `<p>${n > 1 ? 'These are' : 'This is'} downloaded from Microsoft and installed${S.admin ? '' : ' for your account'}:</p>`
    : `<p>${n > 1 ? 'These are' : 'This is'} removed ${S.admin ? 'for every user on this PC' : 'for your account'}:</p>`;
  html += confirmListHtml(todo, kind);
  if (cant.length) html += `<p class="c-bad strong">${icon('flag')}Skipped, Microsoft no longer offers ${cant.length > 1 ? 'them' : 'it'}: ${cant.map((a) => esc(a.name)).join(', ')}.</p>`;
  if (restart) html += `<p>${icon('power')}Optional features and some extras finish after a restart.</p>`;
  if (skipped > 0) html += `<p class="c-muted">${plural(skipped, 'other picked item')} ${skipped > 1 ? 'are' : 'is'} ${install ? 'already installed' : 'not installed'} and ${skipped > 1 ? 'are' : 'is'} left as ${skipped > 1 ? 'they are' : 'it is'}.</p>`;
  const r = await dialog({
    tone: install ? 'info' : bad ? 'danger' : 'warn',
    title: install ? `Install ${what}?` : `Uninstall ${what}?`,
    html,
    ok: install ? `Install ${n}` : `Uninstall ${n}`,
    danger: !install,
  });
  if (r !== 'ok') return;
  if (!(await maybeRestorePoint())) return;
  S.appsBusy = true;
  renderAppsChrome();
  const pt = n > 1 ? progressToast(install ? 'Installing…' : 'Uninstalling…', n) : null;
  const results = [];
  for (const [i, a] of todo.entries()) {
    pt?.step(i, a.name);
    S.appRun.set(a.id, kind);
    updateAppCard(a.id);
    let res;
    try {
      res = (await invoke(install ? 'apps_install' : 'apps_uninstall', { ids: [a.id] }))[0];
    } catch (e) {
      res = { id: a.id, name: a.name, ok: false, message: String(e), restart: false, store_opened: false };
    }
    S.appRun.delete(a.id);
    S.appLast[a.id] = res;
    const st = appSt(a);
    if (res.ok && !res.store_opened && st) { st.installed = install; st.pending = !!res.restart; }
    if (res.ok) S.appSel.delete(a.id);
    if (S.apps?.removed) {
      if (res.ok && !install) { if (!S.apps.removed.includes(a.id)) S.apps.removed.push(a.id); }
      else if (res.ok) S.apps.removed = S.apps.removed.filter((x) => x !== a.id);
    }
    updateAppCard(a.id);
    renderAppsChrome();
    results.push(res);
  }
  pt?.step(n);
  pt?.close();
  S.appsBusy = false;

  const failed = results.filter((x) => !x.ok), store = results.filter((x) => x.ok && x.store_opened);
  const done = results.length - failed.length - store.length;
  const lines = [...failed.map((x) => `✕ ${x.name}: ${x.message}`), ...store.map((x) => `↗ ${x.name}: opened in the Microsoft Store`)];
  const verb = install ? 'Installed' : 'Uninstalled';
  toast(failed.length ? (done || store.length ? 'warn' : 'err') : 'ok', `${verb} ${done} of ${results.length}`, lines.join('\n'));
  if (results.some((x) => x.ok && x.restart)) { S.reboot = true; S.rebootDismissed = false; }
  renderBanners();
  // Read the real state back (and the linked tweaks: OneDrive, Windows Sandbox).
  const linked = todo.flatMap((a) => [a.tweak, a.enable_tweak]).filter((id) => id && S.tweaks.has(id));
  if (linked.length) {
    try { Object.assign(S.status, await invoke('get_status', { scripts: true, ids: linked })); S.applied = new Set(await invoke('applied_by_app')); } catch {}
    updateCounts();
  }
  await loadApps({ force: true, quiet: true });
  if (S.view === 'activity') loadHistory();
}

async function keepAppsBack() {
  const ids = appsBack().map((a) => a.id);
  try { await invoke('apps_forget', { ids }); } catch {}
  if (S.apps?.removed) S.apps.removed = S.apps.removed.filter((x) => !ids.includes(x));
  renderBanners();
  $('#main').focus({ preventScroll: true });
}

// ---------------------------------------------------------------- drivers
// Windows can't report the newest version for every device, so age is the signal:
// graphics drivers older than ~3 months, everything else older than a year, get flagged.
const DRIVER_LIMIT = { gpu: 90, chipset: 365, network: 365, audio: 365 };
const KIND = { gpu: ['Graphics', 'monitor'], chipset: ['Chipset', 'cpu'], network: ['Network', 'wifi'], audio: ['Audio', 'sliders-horizontal'] };
const BOARD_SUPPORT = [
  [/asus/i, 'https://www.asus.com/support/download-center/', 'ASUS Download Center'],
  [/micro-star|msi/i, 'https://www.msi.com/support/download', 'MSI Support'],
  [/gigabyte|aorus/i, 'https://www.gigabyte.com/Support', 'Gigabyte Support'],
  [/asrock/i, 'https://www.asrock.com/support/index.asp', 'ASRock Support'],
];

function driverLink(d, board) {
  const n = `${d.name} ${d.provider}`.toLowerCase();
  if (d.kind === 'gpu') {
    if (/nvidia/.test(n)) return ['https://www.nvidia.com/en-us/software/nvidia-app/', 'NVIDIA App'];
    if (/amd|radeon|advanced micro/.test(n)) return ['https://www.amd.com/en/support/download/drivers.html', 'AMD Adrenalin'];
    if (/intel/.test(n)) return ['https://www.intel.com/content/www/us/en/support/detect.html', 'Intel Driver Assistant'];
  }
  if (d.kind === 'chipset' && /amd|advanced micro|ryzen/.test(n)) return ['https://www.amd.com/en/support/download/drivers.html', 'AMD Chipset Drivers'];
  if (/intel/.test(n)) return ['https://www.intel.com/content/www/us/en/support/detect.html', 'Intel Driver Assistant'];
  const b = BOARD_SUPPORT.find(([re]) => re.test(board || ''));
  if (b) return [b[1], b[2]];
  return ['ms-settings:windowsupdate-optionalupdates', 'Windows optional updates'];
}

function driverAge(d) {
  if (!d.date) return null;
  return Math.max(0, Math.round((Date.now() - new Date(`${d.date}T00:00:00`).getTime()) / 86400000));
}
const isStale = (d) => { const a = driverAge(d); return a != null && a > (DRIVER_LIMIT[d.kind] ?? 365); };
const fmtAge = (a) => a == null ? 'unknown age' : a < 31 ? `${a} days old` : a < 365 ? `${Math.round(a / 30)} months old` : `${(a / 365).toFixed(1)} years old`;
const staleCount = () => (S.drivers?.drivers ?? []).filter(isStale).length;

function renderDriverBadges() {
  const n = staleCount();
  document.querySelectorAll('[data-driver-badge]').forEach((el) => { el.hidden = !n; el.textContent = n; });
  const c = document.querySelector('[data-count="drivers"]');
  if (c) c.innerHTML = n ? `<span class="notif" title="${n} driver update${n > 1 ? 's' : ''} suggested">${n}</span>` : S.drivers ? `<span class="ok-dot" title="Drivers look current"></span>` : '';
}

function driverRowHtml(d, i) {
  const [label, ic] = KIND[d.kind] ?? ['Driver', 'cpu'];
  const age = driverAge(d), stale = isStale(d);
  const [url, where] = driverLink(d, S.drivers.board);
  return `<article class="row fx drow ${stale ? 'stale' : ''}" data-di="${i}">
    <div class="drv-ic tint" style="--c:${stale ? 'var(--warn)' : 'var(--t-green)'}">${icon(ic)}</div>
    <div class="row-main">
      <div class="row-title"><h3>${esc(d.name)}</h3><span class="badge">${label}</span>${stale ? `<span class="badge moderate">${icon('bell')}Update suggested</span>` : `<span class="badge safe">${icon('check')}Looks current</span>`}</div>
      <p class="row-desc">Version ${esc(d.version || '?')} · ${d.date ? `released ${esc(d.date)}` : 'no date'} (${fmtAge(age)}) · ${esc(d.provider || 'Unknown provider')}</p>
    </div>
    <div class="row-ctrl"><button class="btn ${stale ? 'btn-primary' : 'btn-secondary'} btn-sm" data-act="open-url" data-url="${esc(url)}"><span class="lbl">${icon('download')}${stale ? 'Get update' : 'Check'}</span></button>
      <span class="state-label">${esc(where)}</span></div>
  </article>`;
}

function driversHtml() {
  const d = S.drivers;
  let body;
  if (!d) body = `<div class="list">${[1, 2, 3].map(() => `<div class="row"><div><div class="skeleton" style="width:40%"></div><div class="skeleton" style="width:70%;margin-top:10px;height:10px"></div></div><div></div></div>`).join('')}</div>`;
  else if (!d.drivers?.length) body = `<div class="empty">${icon('download')}<p>No vendor drivers found to check.</p></div>`;
  else {
    const n = staleCount();
    body = `<div class="toolbar"><span class="progress-text">${n ? `${n} driver${n > 1 ? 's' : ''} could use an update` : 'All drivers look current'}</span></div>
      <div class="list">${d.drivers.map(driverRowHtml).join('')}</div>`;
  }
  return `<header class="page-head"><div class="page-icon">${icon('download')}</div>
      <div class="grow"><h1>Drivers</h1><p>Graphics, chipset, network and audio drivers. Updated GPU and chipset drivers often fix stutter and raise FPS. Each button opens the official download page or app.</p></div>
      <button class="btn btn-ghost btn-sm" data-act="drivers-refresh"><span class="lbl">${icon('rotate-ccw')}Re-check</span></button></header>
    <div id="drivers-box">${body}</div>
    <div class="footnote">${icon('info')}<span>Windows can't tell apps the newest version for every device, so Lagless flags drivers by age: graphics drivers older than 3 months, others older than a year. Install updates from the official page, then press Re-check.</span></div>`;
}

async function loadDrivers(force = false) {
  if (S.drivers && !force) return;
  if (force) { S.drivers = null; if (S.view === 'drivers') renderView({ animate: false }); }
  try { S.drivers = await invoke('drivers_info'); } catch (e) { S.drivers = { board: '', drivers: [] }; if (S.view === 'drivers') toast('err', 'Could not read drivers', String(e)); }
  renderDriverBadges();
  if (S.view === 'drivers') renderView({ animate: false });
  const n = staleCount();
  if (n && !force) toast('warn', `${n} driver update${n > 1 ? 's' : ''} suggested`, 'Open Drivers in the sidebar to get them.', 7000);
}

// ---------------------------------------------------------------- Lag Doctor
// One read-only scan (doctor_scan) for setup problems that cost more FPS than any tweak. Fixes that
// map to a tweak go through the normal apply path (backups, Activity); the rest open Windows
// settings or another page.
const DOC_ST = {
  bad: ['x', 'var(--t-red)', 'advanced', 'Costs FPS'],
  warn: ['triangle-alert', 'var(--warn)', 'moderate', 'Worth fixing'],
  info: ['info', 'var(--info)', 'info', 'Good to know'],
  unknown: ['minus', 'var(--faint)', '', "Couldn't check"],
  ok: ['check', 'var(--t-green)', 'safe', 'Looks good'],
};
const DOC_CHECKS = [['monitor', 'Refresh rate'], ['memory-stick', 'RAM speed (XMP/EXPO)'], ['zap', 'Power plan'], ['gamepad-2', 'Game Mode'], ['layers', 'GPU scheduling'], ['hard-drive', 'Free space'],
  ['download', 'Graphics driver'], ['power', 'Pending restart'], ['battery-charging', 'Battery'], ['shield', 'Memory Integrity'], ['activity', 'Background apps']];
const docProblems = () => (S.doctor?.findings ?? []).filter((f) => f.status === 'bad' || f.status === 'warn');

function doctorHeroHtml() {
  const busy = S.doctorBusy, d = S.doctor, probs = docProblems();
  const bad = probs.some((f) => f.status === 'bad');
  const tone = !d ? 'var(--accent)' : bad ? 'var(--t-red)' : probs.length ? 'var(--warn)' : 'var(--t-green)';
  let title, sub;
  if (!d) {
    title = busy ? 'Scanning your PC…' : 'Find what is costing you FPS';
    sub = busy ? 'Checking display, memory, power, drivers and background apps. This takes a few seconds.' : "One scan checks what tweaks can't fix: refresh rate, RAM speed, power plan, drivers and more. It only reads settings.";
  } else {
    const n = probs.length;
    title = n ? `<span class="doc-n" style="color:${tone}">${n}</span> thing${n > 1 ? 's are' : ' is'} costing you FPS` : 'No problems found';
    sub = `${n ? (n > 1 ? 'Fix them below, worst first.' : 'Fix it below.') : 'Your setup looks ready for gaming.'} ${d.findings.length} checks in ${(d.ms / 1000).toFixed(1)} s.`;
  }
  const btn = busy
    ? `<span class="lbl"><span class="spinner"></span>Scanning…</span>`
    : `<span class="lbl">${icon(d ? 'rotate-ccw' : 'stethoscope')}${d ? 'Scan again' : 'Scan my PC'}</span>`;
  return `<div class="drv-ic tint doc-mark" style="--c:${tone}">${icon(d && !probs.length ? 'check' : 'stethoscope')}</div>
    <div class="grow"><div class="hero-kicker">Lag Doctor</div><h2>${title}</h2><p>${esc(sub)}</p></div>
    <button class="btn ${d && !busy ? 'btn-secondary' : 'btn-primary'}" data-act="doctor-scan" ${busy ? 'disabled' : ''}>${btn}</button>
    <span class="doc-sweep" aria-hidden="true"></span>`;
}

function doctorFixHtml(f) {
  const x = f.fix;
  if (!x) return '';
  if (x.kind === 'tweak') {
    const t = tw(x.id);
    if (!t || !fits(t)) return '';
    const busy = S.busy.has(t.id);
    return `<button class="btn btn-primary btn-sm" data-act="doctor-fix" ${busy ? 'disabled' : ''} aria-label="${esc(x.label)}: ${esc(t.name)}">
      <span class="lbl">${busy ? '<span class="spinner"></span>Fixing…' : `${icon('zap')}${esc(x.label)}`}</span></button>
      <span class="state-label">${esc(t.name)}</span>`;
  }
  const ic = { open: 'external-link', view: 'chevron-right', reboot: 'rotate-ccw' }[x.kind] ?? 'chevron-right';
  return `<button class="btn btn-secondary btn-sm" data-act="doctor-fix"><span class="lbl">${icon(ic)}${esc(x.label)}</span></button>`;
}

function doctorRowHtml(f) {
  const [ic, color, badge, label] = DOC_ST[f.status] ?? DOC_ST.unknown;
  return `<article class="row fx drow doc-row st-${esc(f.status)}" data-fid="${esc(f.id)}">
    <div class="drv-ic tint" style="--c:${color}">${icon(ic)}</div>
    <div class="row-main">
      <div class="row-title"><h3>${esc(f.title)}</h3><span class="badge ${badge}">${label}</span></div>
      <p class="row-desc">${esc(f.text)}</p>
    </div>
    <div class="row-ctrl">${doctorFixHtml(f)}</div>
  </article>`;
}

function doctorBodyHtml() {
  const d = S.doctor;
  if (!d && S.doctorBusy) return `<div class="list">${[1, 2, 3, 4].map(() => `<div class="row"><div><div class="skeleton" style="width:40%"></div><div class="skeleton" style="width:70%;margin-top:10px;height:10px"></div></div><div></div></div>`).join('')}</div>`;
  if (!d) return `<div class="section-title"><h2>What it checks</h2></div><div class="doc-checks">${DOC_CHECKS.map(([ic, n]) => `<span class="doc-chip">${icon(ic)}${n}</span>`).join('')}</div>`;
  const of = (...st) => d.findings.filter((f) => st.includes(f.status)).sort((a, b) => st.indexOf(a.status) - st.indexOf(b.status));
  const part = (title, sub, list) => list.length ? `<div class="section-title"><h2>${title}</h2>${sub ? `<p>${sub}</p>` : ''}</div><div class="list">${list.map(doctorRowHtml).join('')}</div>` : '';
  return part('Costing you FPS', 'Worst first. Fixes Lagless can make are backed up like any tweak.', of('bad', 'warn')) +
    part('Good to know', '', of('info', 'unknown')) +
    part('Looks good', '', of('ok'));
}

function doctorHtml(c) {
  return `<header class="page-head"><div class="page-icon">${icon(c.icon)}</div>
      <div class="grow"><h1>${esc(c.name)}</h1><p>${esc(c.blurb)}</p></div></header>
    <section class="card doc-hero fx ${S.doctorBusy ? 'scanning' : ''}" id="doc-hero">${doctorHeroHtml()}</section>
    <div id="doc-box">${doctorBodyHtml()}</div>
    <div class="footnote">${icon('info')}<span>The scan only reads settings. Fixes for Game Mode, GPU scheduling and the power plan use the same switches as their tweak pages, so they are backed up and show in Activity. Monitor, BIOS and security settings stay your call.</span></div>`;
}

// Updates the page in place (keeps focus on the Scan button across a re-render).
function renderDoctor({ animate = false } = {}) {
  renderDoctorBadge();
  if (S.cats.get(S.view)?.view !== 'doctor') return;
  const hero = $('#doc-hero'), box = $('#doc-box');
  if (!hero || !box) return;
  const refocus = hero.contains(document.activeElement) || box.contains(document.activeElement) ? document.activeElement.dataset.act : null;
  const fid = document.activeElement?.closest?.('[data-fid]')?.dataset.fid;
  hero.classList.toggle('scanning', S.doctorBusy);
  hero.innerHTML = doctorHeroHtml();
  box.innerHTML = doctorBodyHtml();
  if (animate && !reduced()) {
    box.querySelectorAll('.list > *, .doc-checks > *').forEach((el, j) => el.style.setProperty('--j', Math.min(j, 14)));
    box.classList.remove('entering-sub'); void box.offsetWidth; box.classList.add('entering-sub');
    setTimeout(() => box.classList.remove('entering-sub'), 900);
  }
  if (refocus === 'doctor-scan') hero.querySelector('[data-act="doctor-scan"]')?.focus({ preventScroll: true });
  else if (fid) (box.querySelector(`[data-fid="${CSS.escape(fid)}"] [data-act]`) ?? hero.querySelector('[data-act="doctor-scan"]'))?.focus({ preventScroll: true });
}

function renderDoctorBadge() {
  const c = document.querySelector('[data-count="doctor"]');
  if (!c) return;
  const n = docProblems().length;
  c.innerHTML = n ? `<span class="notif" title="${n} thing${n > 1 ? 's' : ''} costing FPS">${n}</span>` : S.doctor ? `<span class="ok-dot" title="No problems found"></span>` : '';
}

async function scanDoctor() {
  if (S.doctorBusy) return;
  S.doctorBusy = true;
  renderDoctor();
  try {
    S.doctor = await invoke('doctor_scan');
  } catch (e) {
    toast('err', 'Scan failed', String(e));
  }
  S.doctorBusy = false;
  renderDoctor({ animate: true });
}

async function doctorFix(fid) {
  const f = S.doctor?.findings.find((x) => x.id === fid);
  const x = f?.fix;
  if (!x) return;
  if (x.kind === 'open') return invoke('open_target', { target: x.target }).catch((err) => toast('err', 'Could not open settings', String(err)));
  if (x.kind === 'view') return setView(x.view);
  if (x.kind === 'reboot') return rebootNow();
  const t = x.kind === 'tweak' ? tw(x.id) : null;
  if (!t || S.busy.has(t.id) || !fits(t)) return;
  // Already on in Lagless (e.g. waiting for a restart): never let Fix switch it off.
  if (S.status[t.id] === 'applied') { toast('info', `${t.name} is already on`, t.reboot ? 'Restart your PC so it takes effect.' : 'Scan again to check.'); return; }
  if (!(await confirmRisk(t)) || !(await maybeRestorePoint())) return;
  const op = runOp(t.id, 'apply'); // marks the tweak busy right away
  renderDoctor();
  const res = await op;
  renderDoctor();
  if (res.ok) scanDoctor();
}

// ---------------------------------------------------------------- BIOS view
const yesNo = (v, on = 'On', off = 'Off') => (v === true ? `<span class="badge safe">${on}</span>` : v === false ? `<span class="badge">${off}</span>` : `<span class="badge">${S.admin ? 'Unknown' : 'Needs admin'}</span>`);

function memHint(b) {
  const rated = b.memRated, cur = b.memConfigured;
  if (!rated || !cur) return '';
  const jedec = [1600, 2133, 2400, 2666, 2933, 3200, 4800, 5200, 5600];
  if (cur < rated) return `<div class="hint">${icon('triangle-alert')}<span>Your RAM runs at ${cur} MT/s but reports ${rated} MT/s capability. Enable XMP/EXPO in BIOS to run it at full speed.</span></div>`;
  if (jedec.includes(cur)) return `<div class="hint">${icon('info')}<span>Running at a standard JEDEC speed (${cur} MT/s). If the label on your memory kit says it's faster, enable XMP/EXPO in BIOS.</span></div>`;
  return `<div class="hint good">${icon('check')}<span>Memory runs at ${cur} MT/s, above JEDEC defaults. XMP/EXPO looks enabled.</span></div>`;
}

function biosCardsHtml() {
  const b = S.bios;
  if (!b) return `<div class="card"><div class="skeleton" style="width:60%"></div><div class="skeleton" style="width:80%;margin-top:14px"></div><div class="skeleton" style="width:70%;margin-top:14px"></div></div><div class="card"><div class="skeleton" style="width:60%"></div><div class="skeleton" style="width:80%;margin-top:14px"></div></div>`;
  const ro = (k, v) => `<div class="readout"><span class="k">${k}</span><span class="v">${v}</span></div>`;
  const vbs = { 0: 'Off', 1: 'Configured', 2: 'Running' }[b.vbs] ?? 'Unknown';
  return `<div class="card fx"><h3 style="margin:0 0 6px;font-size:15px">Firmware</h3>
      ${ro('BIOS', `${esc(b.vendor)} ${esc(b.version)}`)}
      ${ro('Release date', esc(b.date ?? 'Unknown'))}
      ${ro('Boot mode', b.firmware === 'UEFI' ? '<span class="badge safe">UEFI</span>' : `<span class="badge moderate">${esc(b.firmware)}</span>`)}
      ${ro('Secure Boot', yesNo(b.secureBoot))}
      ${ro('TPM 2.0 ready', yesNo(b.tpm, 'Ready', 'Not ready'))}
      ${ro('CPU virtualization', yesNo(b.virtualization, 'Enabled', 'Disabled'))}
      ${ro('Hypervisor running', yesNo(b.hypervisor, 'Yes', 'No'))}
      ${ro('Virtualization-based security', esc(vbs))}
    </div>
    <div class="card fx"><h3 style="margin:0 0 6px;font-size:15px">Memory</h3>
      ${ro('Installed', `${b.memTotal} GB ${esc(b.memType)} · ${b.memSticks} module${b.memSticks === 1 ? '' : 's'}`)}
      ${ro('Rated speed', b.memRated ? `${b.memRated} MT/s` : 'Unknown')}
      ${ro('Current speed', b.memConfigured ? `${b.memConfigured} MT/s` : 'Unknown')}
      ${ro('CPU', esc(b.cpu))}
      ${memHint(b)}
    </div>`;
}

function biosHtml(c) {
  const infos = catTweaks(c.id).filter((t) => t.kind === 'info');
  return `<header class="page-head"><div class="page-icon">${icon(c.icon)}</div>
      <div class="grow"><h1>${esc(c.name)}</h1><p>${esc(c.blurb)}</p></div>
      <button class="btn btn-secondary" data-act="bios-reboot"><span class="lbl">${icon('power')}Restart into BIOS</span></button></header>
    <div class="grid grid-2" id="bios-cards">${biosCardsHtml()}</div>
    <div class="section-title"><h2>What to check in BIOS setup</h2><p>Windows can't change these. Names vary by motherboard vendor.</p></div>
    <div class="list">${infos.map((t, i) => `<article class="row fx ${fits(t) ? '' : 'is-na'}"><div class="row-main"><div class="row-title"><span class="badge">${i + 1}</span><h3>${esc(t.name)}</h3>${needBadge(t)}</div><p class="row-desc">${esc(t.desc)}</p></div><div></div></article>`).join('')}</div>`;
}

async function loadBios() {
  if (S.bios) return;
  try {
    S.bios = await invoke('bios_info');
    const el = $('#bios-cards');
    if (el) el.innerHTML = biosCardsHtml();
  } catch (e) {
    const el = $('#bios-cards');
    if (el) el.innerHTML = `<div class="card" style="grid-column:1/-1;color:var(--muted)">Could not read firmware information. ${esc(e)}</div>`;
  }
}

// ---------------------------------------------------------------- activity
function activityShell() {
  return `<header class="page-head"><div class="page-icon">${icon('history')}</div>
      <div class="grow"><h1>Activity</h1><p>Everything Lagless applied, reverted or ran on this PC, grouped by session. Undo a whole session in one go.</p></div>
      <button class="btn btn-ghost btn-sm" data-act="revert-all"><span class="lbl">${icon('undo-2')}Revert everything</span></button>
      <button class="btn btn-ghost btn-sm" data-act="clear-history"><span class="lbl">${icon('trash-2')}Clear log</span></button></header>
    <section class="card profile-card" aria-labelledby="profile-h"><div class="profile-icon">${icon('file-down')}</div>
      <div class="grow"><h2 id="profile-h">Profiles</h2><p>Save the tweaks you have on to a file. Load it on another PC or after a fresh Windows install.</p></div>
      <button class="btn btn-ghost btn-sm" data-act="profile-import"><span class="lbl">${icon('file-up')}Import profile</span></button>
      <button class="btn btn-secondary btn-sm" data-act="profile-export"><span class="lbl">${icon('file-down')}Export profile</span></button></section>
    <div id="history"><div class="card"><div class="skeleton" style="width:70%"></div></div></div>`;
}

// Sessions: entries logged by one run of Lagless share `s` (its start time). Older entries
// (s = 0) are split wherever there is a gap of more than 30 minutes. `h` is newest first.
function historySessions(h) {
  const out = [];
  let cur = null;
  h.forEach((e, i) => {
    const s = e.s || 0;
    const same = cur && (s ? cur.s === s : !cur.s && h[i - 1].t - e.t <= 1800);
    if (!same) { cur = { s, entries: [] }; out.push(cur); }
    cur.entries.push(e);
  });
  for (const g of out) g.start = g.s || g.entries.at(-1).t;
  return out;
}

const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const clock = (d) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function whenLabel(sec) {
  const d = new Date(sec * 1000), now = new Date();
  const ago = Math.round((dayStart(now) - dayStart(d)) / 86400000);
  const day = ago === 0 ? 'Today' : ago === 1 ? 'Yesterday'
    : d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
  return `${day} ${clock(d)}`;
}

// What undoing sessions `from`..`to` (indexes into S.hist, 0 = newest) would revert. A tweak belongs
// to the session that last applied it, and only counts if Lagless still has it applied.
// `todo` is newest first, the reverse of the order the tweaks were applied.
function undoPlan(from, to) {
  const latest = new Map(); // tweak id -> session index of its newest successful apply/revert
  const todo = [], later = [], fixed = [], games = [], apps = [];
  S.hist.forEach((g, gi) => {
    const mine = gi >= from && gi <= to;
    for (const e of g.entries) {
      const t = tw(e.id);
      if (!t || !isToggle(t)) {
        // Per-game switches live on the Games page; actions and cleaners can't be undone.
        const into = e.id.startsWith('game:') ? games : e.id.startsWith('app:') ? apps : fixed;
        if (mine && e.ok && e.op !== 'revert' && !into.includes(e.name)) into.push(e.name);
        continue;
      }
      if (!e.ok || !['apply', 'revert'].includes(e.op)) continue;
      const first = !latest.has(e.id);
      if (first) latest.set(e.id, { gi, op: e.op });
      if (!mine || e.op !== 'apply') continue;
      if (first && S.applied?.has(e.id)) todo.push(e.id);
      else if (first || !(latest.get(e.id).op === 'apply' && latest.get(e.id).gi >= from && latest.get(e.id).gi <= to)) {
        if (!later.includes(e.id)) later.push(e.id);
      }
    }
  });
  return { todo, later: later.filter((id) => !todo.includes(id)), fixed, games, apps };
}

function historyHtml() {
  const op = { apply: ['safe', 'Applied'], revert: ['info', 'Reverted'], run: ['', 'Ran'] };
  return S.hist.map((g, gi) => {
    const n = g.entries.length;
    const mine = undoPlan(gi, gi).todo.length;
    const since = gi > 0 ? undoPlan(0, gi).todo.length : 0;
    const when = whenLabel(g.start);
    const startDay = dayStart(new Date(g.start * 1000));
    const rows = g.entries.map((e) => {
      const [cls, label] = op[e.op] ?? ['', e.op];
      const d = new Date(e.t * 1000);
      const time = dayStart(d) === startDay ? clock(d) : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      return `<div class="hrow"><time datetime="${d.toISOString()}" title="${esc(d.toLocaleString())}">${esc(time)}</time>
        <span><span class="badge ${e.ok ? cls : 'advanced'}">${e.ok ? label : 'Failed'}</span></span>
        <div><div class="hname">${esc(e.name)}</div>${e.msg ? `<div class="hmsg">${esc(e.msg)}</div>` : ''}</div></div>`;
    }).join('');
    return `<section class="card hsession" data-gi="${gi}" data-key="${g.start}" aria-labelledby="hs-${gi}">
      <div class="hs-head"><div class="grow"><h2 id="hs-${gi}" tabindex="-1">${esc(when)}${g.s && g.s === S.session ? '<span class="badge info">This session</span>' : ''}</h2>
        <p>${n} change${n > 1 ? 's' : ''} · ${mine ? `${mine} to undo` : 'Nothing left to undo'}</p></div>
        ${since > mine ? `<button class="btn btn-ghost btn-sm" data-act="undo-since"><span class="lbl">${icon('history')}Undo everything since ${esc(startDay === dayStart(new Date()) ? clock(new Date(g.start * 1000)) : when)}</span></button>` : ''}
        ${mine ? `<button class="btn btn-secondary btn-sm" data-act="undo-session"><span class="lbl">${icon('undo-2')}Undo this session</span></button>` : ''}</div>
      <div class="history">${rows}</div></section>`;
  }).join('');
}

async function loadHistory() {
  const box = $('#history');
  if (!box) return;
  // Keep keyboard focus on the same session when the list redraws.
  const f = document.activeElement;
  const fKey = f?.closest?.('#history [data-key]')?.dataset.key, fAct = f?.dataset?.act;
  try {
    const [h, ids] = await Promise.all([invoke('history'), invoke('applied_by_app')]);
    S.applied = new Set(ids);
    S.hist = historySessions(h);
    if (!$('#history')) return;
    if (!h.length) { box.innerHTML = `<div class="card"><div class="empty">${icon('activity')}<p>No activity yet. Changes you make show up here.</p></div></div>`; return; }
    box.innerHTML = historyHtml();
    if (fKey !== undefined) {
      const sec = box.querySelector(`[data-key="${fKey}"]`);
      (sec?.querySelector(`[data-act="${fAct}"]`) ?? sec?.querySelector('h2'))?.focus({ preventScroll: true });
    }
  } catch (e) {
    box.innerHTML = `<div class="card"><p style="color:var(--danger)">${esc(e)}</p></div>`;
  }
}

// Undo one session (from === to) or a session and everything after it (from = 0).
async function undoSessions(from, to) {
  if (S.undoBusy || !S.hist[to]) return;
  const { todo, later, fixed, games, apps } = undoPlan(from, to);
  const when = whenLabel(S.hist[to].start);
  if (!todo.length) { toast('ok', 'Nothing to undo', 'None of these changes are still on.'); return; }
  const few = (names) => names.length > 3 ? `${names.slice(0, 3).map(esc).join(', ')} and ${names.length - 3} more` : names.map(esc).join(', ');
  const notes = [];
  if (later.length) notes.push(`${later.length} tweak${later.length > 1 ? 's were' : ' was'} already turned off or changed again later (${few(later.map((id) => tw(id).name))}).`);
  if (fixed.length) notes.push(`${fixed.length} one-off action${fixed.length > 1 ? 's' : ''} can't be undone here (${few(fixed)}).`);
  if (games.length) notes.push(`Game switches stay as they are; turn them off on the Games page (${few(games)}).`);
  if (apps.length) notes.push(`Apps stay as they are; reinstall or remove them on the Software & Apps page (${few(apps)}).`);
  const r = await dialog({
    title: from === to ? `Undo the session from ${when}?` : `Undo everything since ${when}?`,
    html: `<p>${todo.length} tweak${todo.length > 1 ? 's' : ''} will be turned off and their original values restored, newest first.</p>${listHtml(todo)}${notes.length ? `<p style="color:var(--muted)">Left as is: ${notes.join(' ')}</p>` : ''}`,
    ok: `Undo ${todo.length}`,
  });
  if (r !== 'ok') return;
  S.undoBusy = true;
  try { await batch(todo, 'revert', 'Undo'); } finally { S.undoBusy = false; }
}

// ---------------------------------------------------------------- profiles
// A profile is the list of tweaks Lagless has on, plus startup choices and the theme, in a small
// .lagless file. Import shows what would change first and never turns anything off.
const appliedToggles = async () => (await invoke('applied_by_app')).filter((id) => S.tweaks.has(id) && isToggle(tw(id)));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function exportProfile() {
  if (S.profileBusy) return;
  const ids = await appliedToggles().catch(() => []);
  if (!ids.length) { toast('info', 'Nothing to export yet', 'Turn on some tweaks first. A profile saves the ones Lagless turned on.'); return; }
  const d = new Date();
  const name = `Lagless ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const wait = dialog({
    tone: 'info',
    title: 'Export a profile',
    html: `<p>Saves the ${plural(ids.length, 'tweak')} Lagless turned on, your startup app choices and your theme to <b>Documents\\Lagless</b>.</p>
      <label class="field-label" for="profile-name">File name</label>
      <input type="text" id="profile-name" class="field" maxlength="60" value="${esc(name)}" spellcheck="false" autocomplete="off">`,
    ok: 'Export',
  });
  const field = $('#profile-name');
  field.focus(); field.select();
  if ((await wait) !== 'ok') return;
  S.profileBusy = true;
  try {
    const path = await invoke('export_profile', { name: field.value.trim(), theme: currentTheme() });
    toast('ok', 'Profile saved', path);
  } catch (e) {
    toast('err', 'Could not save the profile', String(e));
  } finally { S.profileBusy = false; }
}

// Import preview pieces. Names and ids from the file are always escaped.
const detailsList = (label, items) => items.length
  ? `<details class="imp-more"><summary>${label} (${items.length})</summary><ul>${items.join('')}</ul></details>` : '';
const impCheck = (id, label, on = true) => `<label class="imp-check"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><span>${label}</span></label>`;

async function importProfile() {
  if (S.profileBusy) return;
  S.profileBusy = true;
  let p;
  try { p = await invoke('import_profile'); } catch (e) { toast('err', 'Could not import the profile', String(e)); }
  S.profileBusy = false;
  if (!p) return; // cancelled, or the error toast already showed
  const loading = toast('info', 'Reading the profile…', 'Checking which tweaks are already on.', 0);
  const wantOff = (p.startup ?? []).filter((e) => !e.enabled);
  try {
    // Fresh status for just these tweaks, so the preview is right even before the full scan is done.
    const [st, list] = await Promise.all([
      p.ids.length ? invoke('get_status', { scripts: true, ids: p.ids }) : {},
      wantOff.length ? invoke('startup_list').catch(() => []) : [],
    ]);
    Object.assign(S.status, st);
    p.startupOff = list.filter((e) => e.enabled && wantOff.some((w) => w.source === e.source && w.name === e.name));
  } catch { p.startupOff = []; }
  loading.close();

  const on = p.ids.filter((id) => S.status[id] === 'applied');
  const skip = p.ids.filter((id) => !on.includes(id) && !counted(id));
  const rest = p.ids.filter((id) => !on.includes(id) && !skip.includes(id));
  const adv = rest.filter((id) => tw(id).risk === 'advanced');
  const todo = rest.filter((id) => !adv.includes(id));
  const theme = THEMES.find((t) => t.id === p.theme && t.id !== currentTheme());
  const nameLi = (id) => `<li>${esc(tw(id).name)} <span style="color:var(--faint)">· ${RISK[tw(id).risk]}</span></li>`;
  const whyLi = (id) => `<li>${esc(tw(id).name)} <span style="color:var(--faint)">· ${esc(missingNeed(tw(id)) ? NEEDS[missingNeed(tw(id))]?.[1] ?? 'Not for this PC' : 'Not available on this PC')}</span></li>`;
  const made = p.created ? new Date(p.created * 1000).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const from = `<p>From <b>${esc(p.file)}</b>${p.version ? `, made with Lagless ${esc(p.version)}` : ''}${made ? ` on ${esc(made)}` : ''}.</p>`;
  if (!todo.length && !adv.length && !p.startupOff.length && !theme) {
    await dialog({
      tone: 'ok', title: 'Nothing to change',
      html: `${from}<p>${on.length ? 'Everything in this profile that fits this PC is already on.' : 'None of the tweaks in this profile fit this PC.'}</p>${detailsList('Already on', on.map(nameLi))}${detailsList('Not for this PC', skip.map(whyLi))}${detailsList('Unknown to this version', p.unknown.map((x) => `<li>${esc(x)}</li>`))}`,
      ok: 'OK', cancel: 'Close',
    });
    return;
  }
  const html = `${from}
    ${todo.length ? `<h3 class="imp-h">Turns on (${todo.length})</h3><ul>${todo.map(nameLi).join('')}</ul>` : ''}
    ${adv.length ? impCheck('imp-adv', `Also turn on ${plural(adv.length, 'advanced tweak')}: ${adv.map((id) => esc(tw(id).name)).join(', ')}`, false) : ''}
    ${p.startupOff.length ? impCheck('imp-startup', `Stop ${plural(p.startupOff.length, 'app')} starting with Windows: ${p.startupOff.map((e) => esc(e.name.replace(/\.lnk$/i, ''))).join(', ')}`) : ''}
    ${theme ? impCheck('imp-theme', `Use its theme (${esc(theme.name)})`) : ''}
    ${detailsList('Already on', on.map(nameLi))}
    ${detailsList('Not for this PC, skipped', skip.map(whyLi))}
    ${detailsList('Unknown to this version, skipped', p.unknown.map((x) => `<li>${esc(x)}</li>`))}
    <p class="imp-note">Tweaks you have on that aren’t in the profile stay on.</p>`;
  const r = await dialog({ tone: 'info', title: 'Import this profile?', html, ok: 'Import' });
  if (r !== 'ok') return;
  const ids = [...todo, ...($('#imp-adv')?.checked ? adv : [])];
  const offs = $('#imp-startup')?.checked ? p.startupOff : [];
  const useTheme = theme && $('#imp-theme')?.checked;
  if (ids.length && !(await maybeRestorePoint())) return;
  if (useTheme) applyTheme(theme.id);
  if (ids.length) await batch(ids, 'apply', 'Import profile');
  if (offs.length) {
    let bad = [];
    for (const e of offs) {
      try { await invoke('startup_set', { source: e.source, name: e.name, enabled: false }); } catch (err) { bad.push(`${e.name}: ${err}`); }
    }
    S.startup = null; // re-read next time the Startup page opens
    if (S.cats.get(S.view)?.view === 'startup') loadStartup(true);
    toast(bad.length ? 'warn' : 'ok', `Startup apps: ${offs.length - bad.length} of ${offs.length} turned off`, bad.join('\n'));
  } else if (!ids.length && useTheme) {
    toast('ok', `Theme changed to ${theme.name}`);
  }
}

// ---------------------------------------------------------------- updates
// Checked quietly at most once a day (the answer is cached in localStorage). A failed check says
// nothing unless the user asked for it.
const UPDATE_KEY = 'lagless-update';
async function checkUpdate({ manual = false } = {}) {
  let r = null;
  if (!manual && window.__TAURI__) {
    try {
      const c = JSON.parse(localStorage.getItem(UPDATE_KEY) || 'null');
      const age = Date.now() - (c?.t ?? 0);
      if (age >= 0 && age < 864e5 && c.r?.current === S.version) r = c.r;
    } catch {}
  }
  if (!r) {
    const wait = manual ? toast('info', 'Checking for updates…', '', 0) : null;
    try { r = await invoke('check_update'); } catch {
      wait?.close();
      if (manual) toast('warn', 'Could not check for updates', 'GitHub could not be reached. Try again later.');
      return;
    }
    wait?.close();
    try { localStorage.setItem(UPDATE_KEY, JSON.stringify({ t: Date.now(), r })); } catch {}
  }
  S.update = r.newer ? r : null;
  if (manual) {
    S.updateLater = false;
    if (!S.update) toast('ok', 'You’re up to date', `Lagless ${S.version} is the latest version.`);
  }
  renderBanners();
}

// Release notes are Markdown; show them as plain text with light touches (headings, bullets).
function notesHtml(md) {
  const out = [];
  for (const raw of String(md ?? '').split('\n')) {
    const line = raw.replace(/\*\*|__|`/g, '').trimEnd();
    if (/^\s*```/.test(raw) || !line.trim()) continue;
    const h = line.match(/^#{1,6}\s+(.*)/);
    const li = line.match(/^\s*[-*]\s+(.*)/);
    if (h) out.push(`<h3 class="imp-h">${esc(h[1])}</h3>`);
    else if (li) out.push(`<p class="note-li">• ${esc(li[1])}</p>`);
    else out.push(`<p>${esc(line)}</p>`);
  }
  return `<div class="notes">${out.join('') || '<p>No release notes.</p>'}</div>`;
}

async function showUpdateNotes() {
  const u = S.update;
  if (!u) return;
  const r = await dialog({ tone: 'info', title: `What’s new in Lagless ${u.latest}`, html: notesHtml(u.notes), ok: 'Update now', cancel: 'Close' });
  if (r === 'ok') runUpdate();
}

async function runUpdate() {
  if (!S.update) return;
  if (S.busy.size) { toast('warn', 'Lagless is still applying changes', 'Wait until it’s done, then update.'); return; }
  // A downloaded Lagless.exe run from elsewhere: the installer would add a second copy and leave
  // this one old, so send the user to the release page for the new exe instead.
  if (S.update.installed === false) {
    const d = await dialog({
      tone: 'info',
      title: `Download Lagless ${S.update.latest}`,
      html: '<p>This copy of Lagless runs from a downloaded file, so it can’t replace itself. Download the new Lagless.exe from the release page and use it in place of this one.</p><p>Your tweaks and backups stay as they are.</p>',
      ok: 'Open release page',
    });
    if (d === 'ok') invoke('open_target', { target: S.update.url }).catch((err) => toast('err', 'Could not open the page', String(err)));
    return;
  }
  const r = await dialog({
    tone: 'info',
    title: `Update to Lagless ${S.update.latest}?`,
    html: '<p>Lagless closes, and a PowerShell window downloads the new version from GitHub, checks it and installs it. Lagless opens again when it’s done.</p><p>Your tweaks and backups stay as they are.</p>',
    ok: 'Update',
  });
  if (r !== 'ok') return;
  try { await invoke('run_update'); } catch (e) { toast('err', 'Could not start the update', String(e)); }
}

// ---------------------------------------------------------------- palette
let palSel = 0, palItems = [], palTimer = 0;
const RECENT_KEY = 'lagless-recent';
const PAGE_INFO = {
  dashboard: ['Your PC at a glance', 'overview home dashboard system info pc'],
  boost: ['Essential · Performance', 'fps boost level levels performance game gaming extreme'],
  drivers: ['Check for updates', 'drivers driver update gpu chipset audio network'],
  activity: ['What Lagless changed', 'activity history log changes'],
};

// These go through the same helpers as the app's own buttons, so their confirm dialogs still show.
async function revertAll() {
  const ids = (await invoke('applied_by_app')).filter((x) => S.tweaks.has(x));
  if (!ids.length) { toast('ok', 'Nothing to revert', 'Lagless has not changed anything that is still active.'); return; }
  return revertIds(ids, 'every Lagless change');
}
async function rebootNow() {
  const r = await dialog({ title: 'Restart now?', html: '<p>Save your work first. Windows restarts in 5 seconds.</p>', ok: 'Restart', danger: true });
  if (r !== 'ok') return;
  try { await invoke('reboot', { firmware: false }); } catch (err) { toast('err', 'Could not restart', String(err)); }
}
async function biosReboot() {
  const r = await dialog({ title: 'Restart into BIOS setup?', html: '<p>Save your work first. Windows restarts in 5 seconds and opens your UEFI firmware settings.</p>', ok: 'Restart to BIOS', danger: true });
  if (r !== 'ok') return;
  try { await invoke('reboot', { firmware: true }); } catch (err) { toast('err', 'Could not restart into BIOS', String(err)); }
}

// Every non-tweak entry. `key` is what Recent stores, `keys` are extra words to match on.
function palEntries() {
  const pages = Object.entries(VIEW_META).map(([id, v]) => ({ key: `view:${id}`, name: v.name, sub: PAGE_INFO[id]?.[0] ?? 'Page', icon: v.icon, keys: PAGE_INFO[id]?.[1] ?? '', run: () => setView(id) }));
  const acts = [
    { key: 'act:revert-all', name: 'Revert every Lagless change', sub: 'Asks before undoing anything', icon: 'undo-2', keys: 'undo reset revert all original defaults', run: revertAll },
    { key: 'act:restore-point', name: 'Create a restore point', sub: 'Windows System Restore snapshot', icon: 'history', keys: 'backup snapshot system restore point', run: createRestorePoint },
    { key: 'act:doctor-scan', name: 'Scan for lag', sub: 'Lag Doctor checks your setup', icon: 'stethoscope', keys: 'lag doctor scan problems check health refresh rate hz monitor xmp expo ram fps', run: () => { setView('doctor'); scanDoctor(); } },
    { key: 'act:profile-export', name: 'Export profile', sub: 'Save your tweaks to a file', icon: 'file-down', keys: 'profile export save backup share file', run: exportProfile },
    { key: 'act:profile-import', name: 'Import profile', sub: 'Load tweaks from a .lagless file', icon: 'file-up', keys: 'profile import load restore file', run: importProfile },
    { key: 'act:update-check', name: 'Check for Lagless updates', sub: `You have Lagless ${S.version}`, icon: 'circle-arrow-up', keys: 'update updates upgrade new version release download', run: () => checkUpdate({ manual: true }) },
    { key: 'act:bios-reboot', name: 'Restart into BIOS', sub: 'Opens your UEFI firmware settings', icon: 'power', keys: 'bios uefi firmware reboot restart setup', run: biosReboot },
  ];
  const cur = currentTheme();
  const themes = THEMES.map((t) => ({ key: `theme:${t.id}`, name: `Theme: ${t.name}`, sub: t.id === cur ? 'Current theme' : 'Change the look', icon: 'palette', keys: 'theme themes color colour look style', run: () => applyTheme(t.id) }));
  const cats = S.catalog.categories.map((c) => ({ key: `cat:${c.id}`, name: c.name, sub: S.catGroup.get(c.id) ?? 'Category', icon: c.icon, keys: '', run: () => setView(c.id) }));
  const games = (S.games ?? []).map((g) => ({ key: `game:${g.id}`, name: g.name, sub: `Game · ${GAME_SRC[g.source] ?? 'Added'}`, icon: 'swords', keys: 'game games', run: () => openGame(g.id) }));
  const apps = S.appList.filter((a) => !(a.hide_absent && appSt(a)?.available === false)).map(appEntry);
  return { pages, acts, themes, cats, games, apps };
}
function appEntry(a) {
  const sec = APP_SECTIONS.find(([, , , test]) => test(a))?.[1] ?? 'Software & Apps';
  const s = appSt(a), st = s?.installed;
  const tag = s?.available === false ? ' · Not on this PC' : st === true ? ' · Installed' : st === false ? ' · Not installed' : '';
  return { key: `app:${a.id}`, name: a.name, sub: `${sec}${tag}`, icon: a.icon, a,
    keys: `${appWords(a)} app apps software uninstall remove install reinstall debloat`, run: () => openApp(a.id) };
}
function tweakEntry(t) {
  return { key: `tweak:${t.id}`, name: t.name, sub: S.cats.get(t.cat)?.name ?? '', icon: S.cats.get(t.cat)?.icon, t, run: () => { S.filter = 'all'; setView(t.cat, { focusRow: t.id }); } };
}

function readRecent() {
  try { const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); return Array.isArray(v) ? v.filter((k) => typeof k === 'string').slice(0, 5) : []; } catch { return []; }
}
function pushRecent(key) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([key, ...readRecent().filter((k) => k !== key)].slice(0, 5))); } catch {}
}

// Wraps matched search terms in <mark>. Each piece is escaped on its own, so names stay safe.
function palHl(text, terms) {
  const low = text.toLowerCase();
  if (!terms.length || low.length !== text.length) return esc(text); // lowercasing changed offsets: skip
  const hit = new Uint8Array(text.length);
  for (const w of terms) for (let i = low.indexOf(w); i !== -1; i = low.indexOf(w, i + w.length)) hit.fill(1, i, i + w.length);
  let out = '';
  for (let i = 0, j; i < text.length; i = j) {
    for (j = i; j < text.length && hit[j] === hit[i]; j++);
    out += hit[i] ? `<mark>${esc(text.slice(i, j))}</mark>` : esc(text.slice(i, j));
  }
  return out;
}

function openPalette() {
  const p = $('#palette');
  clearTimeout(palTimer); p.classList.remove('closing'); // reopened mid-fade: keep it up
  p.hidden = false;
  const input = $('#palette-input');
  input.value = '';
  renderPalette('');
  input.focus();
  if (!S.games) loadGames({ quiet: true }); // so games can be found by name
}
// Quick fade out; with Reduce motion it just disappears. Picks skip the refocus (the target view takes focus).
function closePalette(refocus = true) {
  const p = $('#palette');
  if (p.hidden || p.classList.contains('closing')) return;
  if (refocus) $('#open-search').focus();
  if (reduced()) { p.hidden = true; return; }
  p.classList.add('closing');
  palTimer = setTimeout(() => { p.hidden = true; p.classList.remove('closing'); }, 150);
}

function renderPalette(q) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const score = (t) => {
    const name = t.name.toLowerCase(), desc = t.desc.toLowerCase(), cat = S.cats.get(t.cat).name.toLowerCase();
    let s = 0;
    for (const w of terms) {
      if (name.includes(w)) s += name.startsWith(w) ? 6 : 4;
      else if (cat.includes(w)) s += 2;
      else if (desc.includes(w) || t.details.some((d) => d.toLowerCase().includes(w))) s += 1;
      else return 0;
    }
    return s;
  };
  // Pages/actions/themes: every term must be in the name or its extra words; name hits rank higher.
  const match = (e) => {
    const name = e.name.toLowerCase(), hay = `${name} ${e.keys}`;
    let s = 0;
    for (const w of terms) {
      if (!hay.includes(w)) return 0;
      s += name.startsWith(w) ? 3 : name.includes(w) ? 2 : 1;
    }
    return s;
  };
  const pick = (list, fn, max) => list.map((e) => ({ e, s: fn(e) })).filter((x) => x.s).sort((a, b) => b.s - a.s).slice(0, max).map((x) => x.e);
  const { pages, acts, themes, cats, games, apps } = palEntries();
  // The older "Remove ..." tweaks are reached through their app entry on Software & Apps.
  const appOfTweak = (id) => S.appList.find((a) => a.tweak === id);
  const groups = [];
  if (!terms.length) {
    // Recent first; the same entries are left out of the groups below so nothing shows twice.
    const all = new Map([...pages, ...acts, ...themes, ...cats, ...games, ...apps].map((e) => [e.key, e]));
    const recentOf = (k) => {
      if (all.has(k)) return all.get(k);
      if (!k.startsWith('tweak:') || !S.tweaks.has(k.slice(6))) return null;
      const viaApp = appOfTweak(k.slice(6));
      return viaApp ? all.get(`app:${viaApp.id}`) : tweakEntry(S.tweaks.get(k.slice(6)));
    };
    const recent = [...new Map(readRecent().map(recentOf).filter(Boolean).map((e) => [e.key, e])).values()];
    const seen = new Set(recent.map((e) => e.key)), fresh = (l) => l.filter((e) => !seen.has(e.key));
    groups.push(['Recent', recent], ['Pages', fresh(pages)], ['Actions', fresh(acts)], ['Categories', fresh(cats)]);
  } else {
    const tweaks = [];
    for (const t of S.tweaks.values()) { if (appOfTweak(t.id)) continue; const s = score(t); if (s) tweaks.push({ t, s }); }
    tweaks.sort((a, b) => b.s - a.s);
    groups.push(['Pages', pick(pages, match, 4)], ['Actions', pick([...acts, ...themes], match, 10)],
      ['Categories', pick(cats, (c) => terms.every((w) => c.name.toLowerCase().includes(w)) ? 1 : 0, 8)],
      ['Games', pick(games, match, 8)],
      ['Apps & features', pick(apps, match, 8)],
      ['Tweaks', tweaks.slice(0, 40).map((x) => tweakEntry(x.t))]);
  }
  const shown = groups.filter(([, l]) => l.length);
  palItems = shown.flatMap(([, l]) => l);
  palSel = 0;
  const ul = $('#palette-results'), input = $('#palette-input');
  if (!palItems.length) {
    input.removeAttribute('aria-activedescendant');
    ul.innerHTML = `<li class="palette-empty" role="presentation">Nothing matches “${esc(q)}”.</li>`;
    return;
  }
  let i = 0;
  const opt = (e) => {
    const n = i++;
    const st = e.t ? S.status[e.t.id] : null;
    const ast = e.a ? appSt(e.a)?.installed : undefined;
    const tail = e.a ? (ast === true ? '<span class="badge safe">Installed</span>' : icon('chevron-right', 'i-sm')) : !e.t ? icon('chevron-right', 'i-sm') : st === 'applied' ? '<span class="badge safe">On</span>' : !fits(e.t) ? '<span class="badge">Not for this PC</span>' : e.t.kind === 'action' ? '<span class="badge">Action</span>' : '';
    return `<div role="option" id="pal-o${n}" data-i="${n}" aria-selected="${n === 0}">${icon(e.icon)}<div class="pr-main"><div class="pr-name">${palHl(e.name, terms)}</div><div class="pr-cat">${esc(e.sub)}</div></div>${tail}</div>`;
  };
  // Headers label a role="group"; they are not options, so arrow keys never land on them.
  ul.innerHTML = shown.map(([label, l], g) => `<li class="pal-group" role="group" aria-labelledby="pal-g${g}"><div class="pal-head" id="pal-g${g}">${label}</div>${l.map(opt).join('')}</li>`).join('');
  input.setAttribute('aria-activedescendant', 'pal-o0');
  ul.scrollTop = 0;
}

function palMove(d, scroll = true) {
  if (!palItems.length) return;
  palSel = d === null ? palSel : (palSel + d + palItems.length) % palItems.length;
  document.querySelectorAll('#palette-results [role="option"]').forEach((o) => o.setAttribute('aria-selected', String(Number(o.dataset.i) === palSel)));
  $('#palette-input').setAttribute('aria-activedescendant', `pal-o${palSel}`);
  if (scroll) document.getElementById(`pal-o${palSel}`)?.scrollIntoView({ block: 'nearest' });
}

function palPick(i) {
  const it = palItems[i];
  if (!it || $('#palette').classList.contains('closing')) return;
  pushRecent(it.key);
  // Navigation moves focus itself. Actions and themes hand focus back to the search button,
  // which is also where a confirm dialog returns it.
  closePalette(/^(act|theme):/.test(it.key));
  it.run();
}

// ---------------------------------------------------------------- events
document.addEventListener('click', async (e) => {
  const nav = e.target.closest('[data-nav]');
  if (nav) { setView(nav.dataset.nav); return; }
  const navTo = e.target.closest('[data-nav-to]');
  if (navTo) { setView(navTo.dataset.navTo); return; }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const row = el.closest('.row');
  const id = row?.dataset.id ?? el.dataset.id;
  switch (el.dataset.act) {
    case 'toggle': return toggleTweak(id);
    case 'run': return runAction(id);
    case 'details':
      S.expanded.has(id) ? S.expanded.delete(id) : S.expanded.add(id);
      return updateRow(id);
    case 'filter':
      S.filter = el.dataset.v;
      return renderView({ animate: false });
    case 'apply-rec': {
      const ids = catTweaks(S.view).filter((t) => isToggle(t) && t.recommended).map((t) => t.id);
      return applyIds(ids, `recommended ${S.cats.get(S.view).name} tweaks`);
    }
    case 'revert-cat':
      return revertIds(catTweaks(S.view).map((t) => t.id), `all ${S.cats.get(S.view).name} tweaks`);
    case 'preset': {
      const p = S.catalog.presets.find((x) => x.id === el.dataset.presetId);
      return applyIds(p.members, `the ${p.name} preset`);
    }
    case 'boost-sel': return selectLevel(Number(el.dataset.n));
    case 'open-url': return invoke('open_target', { target: el.dataset.url }).catch((err) => toast('err', 'Could not open the page', String(err)));
    case 'drivers-refresh': return loadDrivers(true);
    case 'sign-out': {
      const r = await dialog({ tone: 'info', title: 'Sign out of GitHub?', html: '<p>You will need to sign in again to use Lagless.</p>', ok: 'Sign out' });
      if (r !== 'ok') return;
      S.user = null;
      return gate.signOut();
    }
    case 'boost-apply': return applyLevel(Number(el.dataset.n));
    case 'boost-down': return stepDown(Number(el.dataset.n));
    case 'startup-toggle': return toggleStartup(Number(el.closest('.srow').dataset.si));
    case 'startup-refresh': return loadStartup(true);
    case 'game-toggle': return toggleGame(el.closest('[data-gid]').dataset.gid, el.dataset.sw);
    case 'game-exe': return changeGameExe(el.closest('[data-gid]').dataset.gid);
    case 'game-exe-reset': return changeGameExe(el.closest('[data-gid]').dataset.gid, true);
    case 'game-remove': return removeGame(el.closest('[data-gid]').dataset.gid);
    case 'game-add': return addGame();
    case 'games-refresh': return loadGames({ force: true });
    case 'apps-refresh': return loadApps({ force: true });
    case 'apps-uninstall': return appsRun('uninstall');
    case 'apps-install': return appsRun('install');
    case 'apps-view':
      S.appView = el.dataset.v === 'list' ? 'list' : 'grid';
      try { localStorage.setItem(APPS_VIEW_KEY, S.appView); } catch {}
      document.querySelectorAll('#view [data-act="apps-view"]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === S.appView)));
      return renderApps();
    case 'apps-gone':
      S.appsShowGone = !S.appsShowGone;
      renderApps();
      return $('#view [data-act="apps-gone"]')?.focus({ preventScroll: true });
    case 'appsback-list': {
      const open = el.getAttribute('aria-expanded') !== 'true';
      el.setAttribute('aria-expanded', String(open));
      el.textContent = open ? 'Hide list' : 'Show which';
      $('#appsback-list').hidden = !open;
      return;
    }
    case 'appsback-keep': return keepAppsBack();
    case 'appsback-remove': return appsRun('uninstall', appsBack().map((a) => a.id));
    case 'quick': {
      el.disabled = true;
      await runOp(id, 'run');
      el.disabled = false;
      return;
    }
    case 'restore-point': {
      el.disabled = true;
      await createRestorePoint();
      el.disabled = false;
      return;
    }
    case 'revert-all': return revertAll();
    case 'undo-session': { const gi = Number(el.closest('[data-gi]').dataset.gi); return undoSessions(gi, gi); }
    case 'undo-since': return undoSessions(0, Number(el.closest('[data-gi]').dataset.gi));
    case 'drift-list': {
      const open = el.getAttribute('aria-expanded') !== 'true';
      el.setAttribute('aria-expanded', String(open));
      el.textContent = open ? 'Hide list' : 'Show which';
      $('#drift-list').hidden = !open;
      return;
    }
    case 'profile-export': return exportProfile();
    case 'profile-import': return importProfile();
    case 'update-notes': return showUpdateNotes();
    case 'update-run': return runUpdate();
    case 'update-later':
      S.updateLater = true;
      renderBanners();
      return $('#main').focus({ preventScroll: true });
    case 'drift-dismiss': return dismissDrift();
    case 'drift-reapply': return reapplyDrift();
    case 'bios-reboot': return biosReboot();
    case 'reboot-now': return rebootNow();
    case 'doctor-scan': return scanDoctor();
    case 'doctor-fix': return doctorFix(el.closest('[data-fid]')?.dataset.fid);
    case 'reboot-later':
      S.rebootDismissed = true;
      return renderBanners();
    case 'elevate':
      try { await invoke('relaunch_admin'); } catch (err) { toast('warn', 'Still running without admin rights', String(err)); }
      return;
    case 'clear-history': {
      const r = await dialog({ title: 'Clear the activity log?', html: '<p>Backups of original values are kept, so you can still revert tweaks.</p>', ok: 'Clear log' });
      if (r !== 'ok') return;
      await invoke('clear_history');
      return loadHistory();
    }
  }
});

$('#open-search').addEventListener('click', openPalette);
$('#view').addEventListener('input', (e) => {
  if (e.target.id === 'game-q') filterGames(e.target.value);
  else if (e.target.id === 'apps-q') filterApps(e.target.value);
});
$('#view').addEventListener('change', (e) => {
  const t = e.target;
  if (t.classList?.contains('appc-check')) toggleAppSel(t.closest('[data-app]').dataset.app, t.checked);
  else if (t.dataset?.sel) quickSelect(t.dataset.sel, t.checked);
});
$('#palette').addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) return closePalette();
  const o = e.target.closest('[role="option"][data-i]');
  if (o) palPick(Number(o.dataset.i));
});
// Hover follows the pointer like the arrow keys, without scrolling the list under it.
$('#palette-results').addEventListener('mousemove', (e) => {
  const o = e.target.closest('[role="option"][data-i]');
  if (o && Number(o.dataset.i) !== palSel) { palSel = Number(o.dataset.i); palMove(null, false); }
});
$('#palette-input').addEventListener('input', (e) => renderPalette(e.target.value));
$('#palette-input').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); palMove(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); palMove(-1); }
  else if (e.key === 'Enter') { e.preventDefault(); palPick(palSel); }
  else if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
});
window.addEventListener('hashchange', () => {
  const id = location.hash.slice(1);
  if (S.catalog && id && id !== S.view) setView(id);
});
window.addEventListener('resize', () => requestAnimationFrame(moveIndicator));
// The Software & Apps action bar sticks just below the banners, which also grow when a list opens.
function syncBannersH() {
  document.documentElement.style.setProperty('--banners-h', `${$('#banners').offsetHeight}px`);
}
if (window.ResizeObserver) new ResizeObserver(syncBannersH).observe($('#banners'));
else window.addEventListener('resize', () => requestAnimationFrame(syncBannersH));
document.addEventListener('keydown', (e) => {
  if (document.body.classList.contains('locked')) return; // sign-in screen is up
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
  else if (e.key === '/' && !e.target.closest('input, textarea') && $('#palette').hidden) { e.preventDefault(); openPalette(); }
});


// ---------------------------------------------------------------- group colours, theme menu, access gate
const GROUP_COLOR = { performance: '#f59e0b', hardware: '#22d3ee', gaming: '#a855f7', network: '#3b82f6', debloat: '#ef4444', system: '#14b8a6' };

const themeBtn = $('#theme-btn'), themePop = $('#theme-pop');
function closeThemes() { themePop.hidden = true; themeBtn.setAttribute('aria-expanded', 'false'); }
themeBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!themePop.hidden) return closeThemes();
  themePop.innerHTML = themeMenuHtml();
  themePop.hidden = false;
  themeBtn.setAttribute('aria-expanded', 'true');
  themePop.querySelector('[aria-checked="true"]')?.focus();
});
themePop.addEventListener('click', (e) => {
  const m = e.target.closest('[data-calm]');
  if (m) { const on = m.getAttribute('aria-checked') !== 'true'; setCalm(on); m.setAttribute('aria-checked', String(on)); return; }
  const b = e.target.closest('[data-theme-id]');
  if (!b) return;
  applyTheme(b.dataset.themeId);
  themePop.querySelectorAll('[data-theme-id]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
});
document.addEventListener('click', (e) => { if (!themePop.hidden && !e.target.closest('.theme-wrap')) closeThemes(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !themePop.hidden) { closeThemes(); themeBtn.focus(); } });

const gate = createGate({
  invoke,
  icon,
  onUnlock(user) {
    S.user = user;
    renderBanners();
    loadDrivers();
  },
});
// ---------------------------------------------------------------- boot
async function refreshStatus() {
  let full = false;
  try {
    Object.assign(S.status, await invoke('get_status', { scripts: false, ids: null }));
    refreshVisible();
    Object.assign(S.status, await invoke('get_status', { scripts: true, ids: null }));
    full = true;
  } catch (e) {
    toast('err', 'Could not read tweak status', String(e));
  }
  S.scriptsLoaded = true;
  refreshVisible();
  if (full) checkDrift(); // only a full read can tell drift apart from "not checked yet"
}

// Hardware traits for tweak `needs`. Until they arrive (or if reading them fails) nothing is hidden.
async function loadTraits() {
  try { S.traits = (await invoke('pc_traits')) ?? {}; } catch { S.traits = {}; }
  if (!S.catalog.tweaks.some((t) => !fits(t))) return;
  refreshVisible();
  if (S.cats.get(S.view)?.view === 'bios') renderView({ animate: false });
}

function refreshVisible() {
  document.querySelectorAll('.row[data-id]').forEach((r) => updateRow(r.dataset.id));
  updateCounts();
  const c = S.cats.get(S.view);
  if (c && !c.view && ($('.toolbar [data-act="apply-rec"]') || S.filter !== 'all')) renderView({ animate: false });
}

async function boot() {
  initTheme();
  hydrateIcons();
  syncMaximized();
  const b = await invoke('boot');
  S.admin = b.admin;
  S.version = b.version;
  S.session = b.session ?? 0;
  S.catalog = b.catalog;
  for (const c of b.catalog.categories) { S.cats.set(c.id, c); S.byCat.set(c.id, []); }
  for (const g of b.catalog.groups) for (const cid of g.categories) S.catGroup.set(cid, g.name);
  for (const t of b.catalog.tweaks) {
    S.tweaks.set(t.id, t);
    for (const c of [t.cat, ...t.also]) S.byCat.get(c)?.push(t);
  }
  S.appList = b.catalog.apps ?? [];
  S.appById = new Map(S.appList.map((a) => [a.id, a]));
  $('#version').textContent = `${S.tweaks.size} tweaks · v${S.version}`;
  renderNav();
  renderBanners();
  setView(location.hash.slice(1) || 'dashboard');
  loadTraits();
  refreshStatus();
  setTimeout(() => checkUpdate(), 3000); // quiet, at most once a day
  setTimeout(() => loadGames({ quiet: true }), 1500); // fast (no PowerShell); fills the sidebar count and Ctrl+K
  setTimeout(() => loadApps({ quiet: true }), 2500); // one PowerShell read; shows the banner if Windows put back a removed app
  await gate.start();
}

boot().catch((e) => {
  $('#view').innerHTML = `<div class="empty">${icon('triangle-alert')}<p>Lagless failed to start.</p><pre class="row-out">${esc(e?.stack ?? e)}</pre></div>`;
});
