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
  bios: null,
  reboot: false,
  rebootDismissed: false,
  scriptsLoaded: false,
  boostSel: null,
  startup: null,
  drivers: null,
  user: null,
  startupBusy: new Set(),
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

function catCounts(catId) {
  const toggles = catTweaks(catId).filter((t) => isToggle(t) && S.status[t.id] !== 'na');
  const on = toggles.filter((t) => S.status[t.id] === 'applied').length;
  return { on, total: toggles.length };
}

// ---------------------------------------------------------------- FPS levels
const LV = () => S.catalog.levels;

function levelStats() {
  const out = LV().map((l, i) => {
    const own = l.ids.filter((id) => S.status[id] !== 'na');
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
  $('#banners').innerHTML = html;
  const u = S.user;
  $('#user-chip').innerHTML = `${u?.login ? `<div class="user-chip">${u.avatar ? `<img src="${esc(u.avatar)}" alt="" width="26" height="26">` : ''}<span class="grow"><strong>@${esc(u.login)}</strong><small>Starred ${icon('star')}</small></span>
      <button class="tb-btn" data-act="sign-out" title="Sign out" aria-label="Sign out">${icon('log-out')}</button></div>` : ''}`;
  $('#admin-pill').innerHTML = `<div class="admin-pill ${S.admin ? 'ok' : ''}"><span class="dot"></span>${S.admin ? 'Administrator' : 'Standard user (limited)'}</div>`;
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
  let b = `<span class="badge ${t.risk}">${RISK[t.risk]}</span>`;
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
  const cls = st === 'applied' ? 'is-on' : st === 'na' ? 'is-na' : '';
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
    if (S.filter === 'off') return st !== 'applied' && st !== 'partial' && st !== 'na';
    return true;
  });
  const recLeft = toggles.filter((t) => t.recommended && !['applied', 'na'].includes(S.status[t.id])).length;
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
  return { okN, failed };
}

function listHtml(ids) {
  return `<ul>${ids.map((id) => `<li>${esc(tw(id).name)} <span style="color:var(--faint)">· ${RISK[tw(id).risk]}</span></li>`).join('')}</ul>`;
}

async function applyIds(ids, title) {
  const skipped = ids.filter((id) => tw(id).risk === 'advanced');
  const todo = ids.filter((id) => tw(id).risk !== 'advanced' && !['applied', 'na'].includes(S.status[id]));
  if (!todo.length) { toast('ok', 'Nothing to do', 'Everything in this set is already active.'); return; }
  const reboot = todo.some((id) => tw(id).reboot);
  const r = await dialog({
    tone: 'info',
    title: `Apply ${title}?`,
    html: `<p>${todo.length} tweak${todo.length > 1 ? 's' : ''} will be applied.${reboot ? ' Some need a restart.' : ''}${skipped.length ? ` ${skipped.length} advanced tweak${skipped.length > 1 ? 's are' : ' is'} skipped; apply those one by one.` : ''}</p>${listHtml(todo)}`,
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
  const todo = upto.flatMap((l) => l.ids).filter((id) => !['applied', 'na'].includes(S.status[id]));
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
// CSS-only: --boost-p steps once per tweak (one repaint each), nothing runs per frame.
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
    const members = p.members.filter((id) => S.status[id] !== 'na');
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
    <div class="list">${infos.map((t, i) => `<article class="row fx"><div class="row-main"><div class="row-title"><span class="badge">${i + 1}</span><h3>${esc(t.name)}</h3></div><p class="row-desc">${esc(t.desc)}</p></div><div></div></article>`).join('')}</div>`;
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
      <div class="grow"><h1>Activity</h1><p>Everything Lagless applied, reverted or ran on this PC, newest first.</p></div>
      <button class="btn btn-ghost btn-sm" data-act="clear-history"><span class="lbl">${icon('trash-2')}Clear log</span></button></header>
    <div class="card" id="history"><div class="skeleton" style="width:70%"></div></div>`;
}

async function loadHistory() {
  const box = $('#history');
  try {
    const h = await invoke('history');
    if (!h.length) { box.innerHTML = `<div class="empty">${icon('activity')}<p>No activity yet. Changes you make show up here.</p></div>`; return; }
    const op = { apply: ['safe', 'Applied'], revert: ['info', 'Reverted'], run: ['', 'Ran'] };
    box.innerHTML = `<div class="history">${h.map((e) => {
      const [cls, label] = op[e.op] ?? ['', e.op];
      return `<div class="hrow"><time>${new Date(e.t * 1000).toLocaleString()}</time>
        <span><span class="badge ${e.ok ? cls : 'advanced'}">${e.ok ? label : 'Failed'}</span></span>
        <div><div class="hname">${esc(e.name)}</div>${e.msg ? `<div class="hmsg">${esc(e.msg)}</div>` : ''}</div></div>`;
    }).join('')}</div>`;
  } catch (e) {
    box.innerHTML = `<p style="color:var(--danger)">${esc(e)}</p>`;
  }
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
    { key: 'act:bios-reboot', name: 'Restart into BIOS', sub: 'Opens your UEFI firmware settings', icon: 'power', keys: 'bios uefi firmware reboot restart setup', run: biosReboot },
  ];
  const cur = currentTheme();
  const themes = THEMES.map((t) => ({ key: `theme:${t.id}`, name: `Theme: ${t.name}`, sub: t.id === cur ? 'Current theme' : 'Change the look', icon: 'palette', keys: 'theme themes color colour look style', run: () => applyTheme(t.id) }));
  const cats = S.catalog.categories.map((c) => ({ key: `cat:${c.id}`, name: c.name, sub: S.catGroup.get(c.id) ?? 'Category', icon: c.icon, keys: '', run: () => setView(c.id) }));
  return { pages, acts, themes, cats };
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
  const { pages, acts, themes, cats } = palEntries();
  const groups = [];
  if (!terms.length) {
    // Recent first; the same entries are left out of the groups below so nothing shows twice.
    const all = new Map([...pages, ...acts, ...themes, ...cats].map((e) => [e.key, e]));
    const recent = readRecent().map((k) => all.get(k) ?? (k.startsWith('tweak:') && S.tweaks.has(k.slice(6)) ? tweakEntry(S.tweaks.get(k.slice(6))) : null)).filter(Boolean);
    const seen = new Set(recent.map((e) => e.key)), fresh = (l) => l.filter((e) => !seen.has(e.key));
    groups.push(['Recent', recent], ['Pages', fresh(pages)], ['Actions', fresh(acts)], ['Categories', fresh(cats)]);
  } else {
    const tweaks = [];
    for (const t of S.tweaks.values()) { const s = score(t); if (s) tweaks.push({ t, s }); }
    tweaks.sort((a, b) => b.s - a.s);
    groups.push(['Pages', pick(pages, match, 4)], ['Actions', pick([...acts, ...themes], match, 10)],
      ['Categories', pick(cats, (c) => terms.every((w) => c.name.toLowerCase().includes(w)) ? 1 : 0, 8)],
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
    const tail = !e.t ? icon('chevron-right', 'i-sm') : st === 'applied' ? '<span class="badge safe">On</span>' : e.t.kind === 'action' ? '<span class="badge">Action</span>' : '';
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
    case 'bios-reboot': return biosReboot();
    case 'reboot-now': {
      const r = await dialog({ title: 'Restart now?', html: '<p>Save your work first. Windows restarts in 5 seconds.</p>', ok: 'Restart', danger: true });
      if (r !== 'ok') return;
      try { await invoke('reboot', { firmware: false }); } catch (err) { toast('err', 'Could not restart', String(err)); }
      return;
    }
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
  try {
    Object.assign(S.status, await invoke('get_status', { scripts: false, ids: null }));
    refreshVisible();
    Object.assign(S.status, await invoke('get_status', { scripts: true, ids: null }));
  } catch (e) {
    toast('err', 'Could not read tweak status', String(e));
  }
  S.scriptsLoaded = true;
  refreshVisible();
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
  S.catalog = b.catalog;
  for (const c of b.catalog.categories) { S.cats.set(c.id, c); S.byCat.set(c.id, []); }
  for (const g of b.catalog.groups) for (const cid of g.categories) S.catGroup.set(cid, g.name);
  for (const t of b.catalog.tweaks) {
    S.tweaks.set(t.id, t);
    for (const c of [t.cat, ...t.also]) S.byCat.get(c)?.push(t);
  }
  $('#version').textContent = `${S.tweaks.size} tweaks · v${S.version}`;
  renderNav();
  renderBanners();
  setView(location.hash.slice(1) || 'dashboard');
  refreshStatus();
  await gate.start();
}

boot().catch((e) => {
  $('#view').innerHTML = `<div class="empty">${icon('triangle-alert')}<p>Lagless failed to start.</p><pre class="row-out">${esc(e?.stack ?? e)}</pre></div>`;
});
