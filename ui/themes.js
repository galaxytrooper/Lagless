// Themes: each one recolours the ring wallpaper, the glows and the accent. Switching spins
// the ring and swaps colours mid-spin. "Starfield" turns the background black with animated
// white stars. The choice is remembered per PC (localStorage, best effort).

export const THEMES = [
  { id: 'aurora', name: 'Aurora', ring: ['#7dd3fc', '#2563eb 18%', '#4f46e5 32%', '#7c3aed 46%', '#c026d3 56%', '#f97316 70%', '#fb923c 80%', '#38bdf8 92%', '#7dd3fc'], accent: '#1db4f5', accent2: '#5fd0ff', glows: ['rgba(56,189,248,.16)', 'rgba(249,115,22,.14)', 'rgba(124,58,237,.12)'] },
  { id: 'ocean', name: 'Ocean', ring: ['#a5f3fc', '#22d3ee 15%', '#0ea5e9 32%', '#2563eb 50%', '#1e3a8a 62%', '#3b82f6 76%', '#67e8f9 90%', '#a5f3fc'], accent: '#22d3ee', accent2: '#67e8f9', glows: ['rgba(34,211,238,.16)', 'rgba(37,99,235,.16)', 'rgba(14,165,233,.12)'] },
  { id: 'violet', name: 'Violet', ring: ['#e9d5ff', '#c084fc 15%', '#a855f7 30%', '#7c3aed 48%', '#4c1d95 60%', '#8b5cf6 74%', '#f0abfc 90%', '#e9d5ff'], accent: '#a78bfa', accent2: '#c4b5fd', glows: ['rgba(167,139,250,.18)', 'rgba(217,70,239,.14)', 'rgba(124,58,237,.14)'] },
  { id: 'sunset', name: 'Sunset', ring: ['#fde68a', '#fbbf24 14%', '#f97316 30%', '#ef4444 46%', '#db2777 60%', '#f472b6 74%', '#fb923c 88%', '#fde68a'], accent: '#fb923c', accent2: '#fdba74', glows: ['rgba(251,146,60,.18)', 'rgba(219,39,119,.14)', 'rgba(251,191,36,.12)'] },
  { id: 'emerald', name: 'Emerald', ring: ['#bbf7d0', '#4ade80 15%', '#10b981 32%', '#047857 48%', '#0f766e 60%', '#14b8a6 74%', '#a3e635 90%', '#bbf7d0'], accent: '#34d399', accent2: '#6ee7b7', glows: ['rgba(52,211,153,.16)', 'rgba(20,184,166,.14)', 'rgba(163,230,53,.10)'] },
  { id: 'rose', name: 'Rose', ring: ['#fecdd3', '#fb7185 15%', '#f43f5e 30%', '#be123c 46%', '#9d174d 58%', '#ec4899 72%', '#f9a8d4 88%', '#fecdd3'], accent: '#f472b6', accent2: '#f9a8d4', glows: ['rgba(244,114,182,.16)', 'rgba(244,63,94,.14)', 'rgba(236,72,153,.12)'] },
  { id: 'starfield', name: 'Starfield', ring: ['#ffffff', '#e2e8f0 12%', '#64748b 28%', '#0f172a 44%', '#475569 58%', '#f8fafc 72%', '#94a3b8 86%', '#ffffff'], accent: '#e2e8f0', accent2: '#ffffff', glows: ['rgba(255,255,255,.06)', 'rgba(148,163,184,.06)', 'rgba(255,255,255,.04)'], stars: true },
];

const KEY = 'lagless-theme';
let spinTimers = [0, 0];
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)).join(' ');
const reduced = () => document.documentElement.classList.contains('calm');
const CALM_KEY = 'lagless-calm';

/** In-app "Reduce motion" switch (Windows' own animation setting is ignored on purpose). */
export function setCalm(on) {
  document.documentElement.classList.toggle('calm', on);
  try { localStorage.setItem(CALM_KEY, on ? '1' : '0'); } catch {}
  if (document.documentElement.dataset.theme === 'starfield') { stars.stop(); stars.start(); }
}

function setVars(t) {
  const r = document.documentElement;
  r.dataset.theme = t.id;
  r.style.setProperty('--ring-stops', t.ring.join(', '));
  r.style.setProperty('--accent', t.accent);
  r.style.setProperty('--accent-2', t.accent2);
  r.style.setProperty('--acc-rgb', hexRgb(t.accent));
  r.style.setProperty('--acc2-rgb', hexRgb(t.accent2));
  t.glows.forEach((g, i) => r.style.setProperty(`--glow-${i + 1}`, g));
  t.stars ? stars.start() : stars.stop();
}

export function currentTheme() {
  return document.documentElement.dataset.theme || 'aurora';
}

export function initTheme() {
  let id = 'aurora';
  try { id = localStorage.getItem(KEY) || id; } catch {}
  try { document.documentElement.classList.toggle('calm', localStorage.getItem(CALM_KEY) === '1'); } catch {}
  setVars(THEMES.find((t) => t.id === id) ?? THEMES[0]);
}

/** Spins the ring, swapping to the new colours mid-spin. */
export function applyTheme(id) {
  const t = THEMES.find((x) => x.id === id);
  if (!t) return;
  try { localStorage.setItem(KEY, id); } catch {}
  const ring = document.getElementById('ring');
  // A newer switch cancels the timers of an older one, so its spin isn't cut short.
  clearTimeout(spinTimers[0]); clearTimeout(spinTimers[1]);
  if (!ring || reduced()) { ring?.classList.remove('spin'); setVars(t); return; }
  ring.classList.remove('spin');
  void ring.offsetWidth;
  ring.classList.add('spin');
  spinTimers = [setTimeout(() => setVars(t), 430), setTimeout(() => ring.classList.remove('spin'), 1450)];
}

export function themeMenuHtml() {
  const cur = currentTheme();
  return THEMES.map((t) => `<button class="theme-opt" role="menuitemradio" aria-checked="${t.id === cur}" data-theme-id="${t.id}">
      <span class="swatch ${t.stars ? 'swatch-stars' : ''}" style="--sw:conic-gradient(from 210deg, ${t.ring.join(', ')})"></span>${t.name}</button>`).join('') +
    `<div class="theme-sep" role="separator"></div><button class="theme-opt" role="menuitemcheckbox" data-calm aria-checked="${reduced()}">Reduce motion<span class="chk"></span></button>`;
}

// ---------------------------------------------------------------- starfield
const stars = (() => {
  let raf = 0, list = [], shooting = null, w = 0, h = 0, dpr = 1, ctx = null, last = 0;
  const canvas = () => document.getElementById('stars');
  function resize() {
    const c = canvas();
    if (!c) return;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    w = c.clientWidth; h = c.clientHeight;
    c.width = w * dpr; c.height = h * dpr;
    ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = Math.round((w * h) / 4200);
    list = Array.from({ length: n }, () => ({ x: Math.random() * w, y: Math.random() * h, r: Math.random() * 1.3 + 0.2, z: Math.random() * 0.8 + 0.2, p: Math.random() * Math.PI * 2 }));
    // With Reduce motion on there is no animation loop, so redraw the still stars once.
    if (!raf && reduced() && document.documentElement.dataset.theme === 'starfield') { frame(performance.now()); cancelAnimationFrame(raf); raf = 0; }
  }
  function frame(now) {
    const dt = Math.min(50, now - (last || now)) / 1000;
    last = now;
    ctx.clearRect(0, 0, w, h);
    for (const s of list) {
      s.x -= 6 * s.z * dt; s.y += 2 * s.z * dt; s.p += dt * (0.8 + s.z);
      if (s.x < -2) s.x = w + 2;
      if (s.y > h + 2) s.y = -2;
      const a = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(s.p)) * s.z;
      ctx.globalAlpha = a;
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2); ctx.fill();
    }
    if (!shooting && Math.random() < dt * 0.12) shooting = { x: Math.random() * w * 0.8 + w * 0.2, y: Math.random() * h * 0.4, life: 1 };
    if (shooting) {
      const s = shooting;
      s.x -= 520 * dt; s.y += 220 * dt; s.life -= dt * 1.1;
      const g = ctx.createLinearGradient(s.x, s.y, s.x + 120, s.y - 50);
      g.addColorStop(0, `rgba(255,255,255,${Math.max(0, s.life)})`); g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.globalAlpha = 1; ctx.strokeStyle = g; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(s.x + 120, s.y - 50); ctx.stroke();
      if (s.life <= 0) shooting = null;
    }
    ctx.globalAlpha = 1;
    raf = requestAnimationFrame(frame);
  }
  const onVis = () => { if (document.hidden) { cancelAnimationFrame(raf); raf = 0; } else if (document.documentElement.dataset.theme === 'starfield' && !raf && !reduced()) { last = 0; raf = requestAnimationFrame(frame); } };
  return {
    start() {
      resize();
      window.addEventListener('resize', resize);
      document.addEventListener('visibilitychange', onVis);
      if (reduced()) { frame(performance.now()); cancelAnimationFrame(raf); raf = 0; return; }
      if (!raf) { last = 0; raf = requestAnimationFrame(frame); }
    },
    stop() {
      cancelAnimationFrame(raf); raf = 0;
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', onVis);
      ctx?.clearRect(0, 0, w, h);
    },
  };
})();
