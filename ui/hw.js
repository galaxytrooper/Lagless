// Stylised 3D hardware renders for the Overview page. Each part is an SVG face plus stacked
// CSS layers for real depth (transform-style: preserve-3d). Kept generic on purpose: the
// GPU follows the vendor, the CPU says Intel or Ryzen, RAM shows how many sticks you have.

export function gpuVendor(name = '') {
  const n = name.toLowerCase();
  if (/nvidia|geforce|rtx|gtx|quadro/.test(n)) return 'nvidia';
  if (/amd|radeon|rx\s?\d/.test(n)) return 'amd';
  if (/intel|arc|iris|uhd/.test(n)) return 'intel';
  return 'generic';
}

export function cpuVendor(name = '', maker = '') {
  const n = `${name} ${maker}`.toLowerCase();
  if (/amd|ryzen|threadripper|athlon|epyc/.test(n)) return 'amd';
  if (/intel|core|xeon|pentium|celeron/.test(n)) return 'intel';
  return 'generic';
}

export const shortCpu = (s = '') => s.replace(/\((R|TM)\)/gi, '').replace(/\b(CPU|Processor)\b/gi, '').replace(/@.*$/, '').replace(/\d+-Core/i, '').replace(/\s+/g, ' ').trim();
export const shortGpu = (s = '') => s.replace(/^(NVIDIA|AMD|Intel\(R\)|Intel)\s+/i, '').replace(/\((R|TM)\)/gi, '').replace(/\s+/g, ' ').trim();
export const shortBoard = (s = '') => s.replace(/ASUSTeK COMPUTER INC\.?/i, 'ASUS').replace(/Micro-Star International Co\., Ltd\.?/i, 'MSI').replace(/Gigabyte Technology Co\., Ltd\.?/i, 'Gigabyte').replace(/ASRock/i, 'ASRock').replace(/\s+/g, ' ').trim();

const GPU_STYLE = {
  nvidia: { accent: '#76b900', label: 'GEFORCE RTX', fans: 3 },
  amd: { accent: '#ed1c24', label: 'RADEON', fans: 3 },
  intel: { accent: '#0071c5', label: 'INTEL ARC', fans: 2 },
  generic: { accent: '#94a3b8', label: 'GRAPHICS', fans: 2 },
};

function fan(cx, cy, r, accent) {
  const blades = Array.from({ length: 9 }, (_, i) => {
    const a = (i * 40 * Math.PI) / 180;
    const x1 = cx + Math.cos(a) * r * 0.28, y1 = cy + Math.sin(a) * r * 0.28;
    const x2 = cx + Math.cos(a + 0.55) * r * 0.92, y2 = cy + Math.sin(a + 0.55) * r * 0.92;
    const xc = cx + Math.cos(a + 0.05) * r * 0.85, yc = cy + Math.sin(a + 0.05) * r * 0.85;
    return `<path d="M${x1.toFixed(1)} ${y1.toFixed(1)} Q${xc.toFixed(1)} ${yc.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}" stroke="#3b4150" stroke-width="${(r * 0.22).toFixed(1)}" stroke-linecap="round" fill="none"/>`;
  }).join('');
  return `<circle cx="${cx}" cy="${cy}" r="${r + 3}" fill="#0b0d11" stroke="#2a2f3a" stroke-width="1.5"/>
    <g class="fan" style="transform-origin:${cx}px ${cy}px">${blades}</g>
    <circle cx="${cx}" cy="${cy}" r="${(r * 0.3).toFixed(1)}" fill="#1c2029" stroke="${accent}" stroke-width="1.2"/>`;
}

function gpuFace(v) {
  const s = GPU_STYLE[v] ?? GPU_STYLE.generic;
  const W = 240, H = 104;
  const r = s.fans === 3 ? 30 : 36;
  const xs = s.fans === 3 ? [48, 120, 192] : [70, 170];
  return `<svg viewBox="0 0 ${W} ${H}" class="face" aria-hidden="true">
    <defs><linearGradient id="shroud-${v}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3a404d"/><stop offset="1" stop-color="#1b1f27"/></linearGradient></defs>
    <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="9" fill="url(#shroud-${v})" stroke="#4a5160" stroke-width="1"/>
    <path d="M10 ${H - 9} H${W - 10}" stroke="${s.accent}" stroke-width="3" stroke-linecap="round" opacity="0.9"/>
    <path d="M10 9 L40 9" stroke="${s.accent}" stroke-width="3" stroke-linecap="round"/>
    ${xs.map((x) => fan(x, H / 2 - 2, r, s.accent)).join('')}
    <text x="${W - 12}" y="16" text-anchor="end" font-family="Segoe UI, sans-serif" font-size="8.5" font-weight="700" letter-spacing="1.2" fill="#e5e7eb" opacity="0.85">${s.label}</text>
  </svg>`;
}

function cpuFace(v) {
  const amd = v === 'amd';
  const brand = amd ? 'RYZEN' : v === 'intel' ? 'intel' : 'CPU';
  const sub = amd ? 'AMD' : v === 'intel' ? 'CORE' : '';
  const pads = Array.from({ length: 11 }, (_, i) => `<rect x="${12 + i * 8.6}" y="3" width="4" height="5" rx="1" fill="#d4a63a"/><rect x="${12 + i * 8.6}" y="112" width="4" height="5" rx="1" fill="#d4a63a"/>`).join('');
  return `<svg viewBox="0 0 120 120" class="face" aria-hidden="true">
    <defs><linearGradient id="ihs-${v}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f1f5f9"/><stop offset="0.45" stop-color="#a8b0bd"/><stop offset="0.55" stop-color="#cfd5de"/><stop offset="1" stop-color="#7d8696"/></linearGradient></defs>
    <rect x="1" y="1" width="118" height="118" rx="6" fill="${amd ? '#1f5f3a' : '#13513f'}" stroke="#0f3a2a"/>
    ${pads}
    <rect x="16" y="16" width="88" height="88" rx="7" fill="url(#ihs-${v})" stroke="#6b7280" stroke-width="0.8"/>
    <text x="60" y="${sub ? 62 : 66}" text-anchor="middle" font-family="Segoe UI, sans-serif" font-size="${amd ? 15 : 18}" font-weight="800" letter-spacing="${amd ? 1.5 : 0}" fill="#3f4652" opacity="0.75">${brand}</text>
    ${sub ? `<text x="60" y="78" text-anchor="middle" font-family="Segoe UI, sans-serif" font-size="8" font-weight="700" letter-spacing="2" fill="#4b5260" opacity="0.65">${sub}</text>` : ''}
    <path d="M22 22 L44 22" stroke="#fff" stroke-width="2" opacity="0.6" stroke-linecap="round"/>
  </svg>`;
}

function boardFace() {
  const traces = Array.from({ length: 9 }, (_, i) => `<path d="M${8 + i * 6} 150 V${120 - i * 4} H${70 + i * 3}" stroke="#2f6f8f" stroke-width="0.8" fill="none" opacity="0.5"/>`).join('');
  return `<svg viewBox="0 0 160 160" class="face" aria-hidden="true">
    <rect x="1" y="1" width="158" height="158" rx="6" fill="#1a1f29" stroke="#2c3442"/>
    ${traces}
    <rect x="10" y="10" width="38" height="16" rx="3" fill="#3b4250"/><rect x="10" y="30" width="14" height="40" rx="3" fill="#3b4250"/>
    <rect x="56" y="22" width="44" height="44" rx="4" fill="#0f1218" stroke="#7d8696"/><rect x="64" y="30" width="28" height="28" rx="2" fill="#2a303c"/>
    ${[0, 1, 2, 3].map((i) => `<rect x="${110 + i * 9}" y="14" width="5" height="64" rx="1.5" fill="#0f1218" stroke="#4b5260" stroke-width="0.6"/>`).join('')}
    <rect x="14" y="90" width="120" height="7" rx="2" fill="#0f1218" stroke="#94a3b8" stroke-width="0.8"/>
    <rect x="14" y="112" width="96" height="5" rx="2" fill="#0f1218" stroke="#4b5260" stroke-width="0.6"/>
    <rect x="100" y="120" width="46" height="30" rx="4" fill="#3b4250"/><circle cx="123" cy="135" r="8" fill="#2a303c" stroke="#556070"/>
    <rect x="14" y="128" width="20" height="20" rx="3" fill="#2a303c"/>
  </svg>`;
}

function ramFace(type = '') {
  const chips = Array.from({ length: 8 }, (_, i) => `<rect x="${7 + i * 9.2}" y="22" width="7" height="12" rx="1" fill="#14171d"/>`).join('');
  return `<svg viewBox="0 0 90 30" class="face" aria-hidden="true" preserveAspectRatio="none">
    <defs><linearGradient id="rgb" x1="0" x2="1"><stop offset="0" stop-color="var(--hw-a, #38bdf8)"/><stop offset="0.5" stop-color="var(--hw-b, #a855f7)"/><stop offset="1" stop-color="var(--hw-c, #f97316)"/></linearGradient></defs>
    <rect x="0.5" y="0.5" width="89" height="29" rx="2" fill="#2a303c" stroke="#3f4655"/>
    <rect x="0.5" y="0.5" width="89" height="5" rx="2" fill="url(#rgb)"/>
    <rect x="4" y="8" width="82" height="11" rx="1.5" fill="#3a404d"/>
    <text x="45" y="16.4" text-anchor="middle" font-family="Segoe UI, sans-serif" font-size="5.2" font-weight="700" letter-spacing="1" fill="#cbd5e1" opacity="0.8">${type || 'DDR'}</text>
    ${chips}
  </svg>`;
}

const layers = (n, cls = 'edge') => Array.from({ length: n }, (_, i) => `<span class="${cls}" style="--z:${-(i + 1) * 1.6}px"></span>`).join('');

export function gpuRender(name) {
  const v = gpuVendor(name);
  return `<div class="hw3d hw-gpu" data-vendor="${v}"><div class="hw-obj">${layers(9)}${gpuFace(v)}</div></div>`;
}

export function cpuRender(name, maker) {
  const v = cpuVendor(name, maker);
  return `<div class="hw3d hw-cpu" data-vendor="${v}"><div class="hw-obj">${layers(4)}${cpuFace(v)}</div></div>`;
}

export function boardRender() {
  return `<div class="hw3d hw-board"><div class="hw-obj">${layers(3)}${boardFace()}</div></div>`;
}

export function ramRender(count, type) {
  const n = Math.min(4, Math.max(1, Number(count) || 2));
  const sticks = Array.from({ length: n }, (_, i) => `<div class="hw-stick" style="--i:${i - (n - 1) / 2}">${layers(2)}${ramFace(type)}</div>`).join('');
  return `<div class="hw3d hw-ram" data-n="${n}"><div class="hw-obj">${sticks}</div></div>`;
}

// ---------------------------------------------------------------- pointer tilt
// The render turns to face the cursor on top of its resting pose (--hw-pose in styles.css),
// with a soft shine that follows it. Listeners sit on document so they survive Overview
// re-renders; one rAF loop springs every moving card and stops once all are back at rest.
const TILT = 11, LIFT = 8;                      // max degrees, hover lift in px
const K = 170, C = 17;                          // spring stiffness / damping: a small overshoot on release
const calm = () => document.documentElement.classList.contains('calm');
const noHover = matchMedia('(hover: none)');
const tilts = new Map();                        // card -> { obj, shine, w, h, rect, x, y, o, v*, t* }
let hot = null, lastEv = null, raf = 0, lastT = 0;

function tiltOf(card) {
  let s = tilts.get(card);
  if (s) return s;
  const obj = card.querySelector('.hw-obj');
  if (!obj) return null;                        // skeleton card while specs load
  let shine = card.querySelector(':scope > .hw-shine');
  if (!shine) {
    shine = document.createElement('span');
    shine.className = 'hw-shine';
    shine.setAttribute('aria-hidden', 'true');
    card.append(shine);
  }
  s = { obj, shine, w: 0, h: 0, rect: null, x: 0, y: 0, o: 0, vx: 0, vy: 0, vo: 0, tx: 0, ty: 0, to: 0 };
  tilts.set(card, s);
  return s;
}

function clearTilt(s) {
  s.obj.style.removeProperty('--tilt-x');
  s.obj.style.removeProperty('--tilt-y');
  s.obj.style.removeProperty('--tilt-z');
  s.shine.style.opacity = '';
}

function restAll() {
  for (const s of tilts.values()) clearTilt(s);
  tilts.clear();
  hot = null;
  if (raf) { cancelAnimationFrame(raf); raf = 0; }
}

function release(card) {
  const s = card && tilts.get(card);
  if (s) { s.tx = 0; s.ty = 0; s.to = 0; }
}

const kick = () => { if (!raf) { lastT = 0; raf = requestAnimationFrame(tiltFrame); } };

function tiltFrame(now) {
  raf = 0;
  if (calm() || noHover.matches) { restAll(); return; }
  const dt = lastT ? Math.min(0.032, (now - lastT) / 1000) : 1 / 60;
  lastT = now;
  // Reads first (only when the card was just entered or the page scrolled), writes after.
  if (hot && !hot.isConnected) hot = null;
  if (hot && lastEv) {
    const s = tiltOf(hot);
    if (s) {
      if (!s.rect) { s.rect = hot.getBoundingClientRect(); s.w = s.rect.width; s.h = s.rect.height; }
      const r = s.rect, cl = (v) => Math.max(-1, Math.min(1, v));
      s.tx = cl(((lastEv.clientX - r.left) / r.width) * 2 - 1);
      s.ty = cl(((lastEv.clientY - r.top) / r.height) * 2 - 1);
      s.to = 1;
    } else hot = null;
  }
  let moving = false;
  for (const [card, s] of tilts) {
    if (!card.isConnected) { tilts.delete(card); continue; }
    s.vx += (K * (s.tx - s.x) - C * s.vx) * dt; s.x += s.vx * dt;
    s.vy += (K * (s.ty - s.y) - C * s.vy) * dt; s.y += s.vy * dt;
    s.vo += (K * (s.to - s.o) - C * s.vo) * dt; s.o += s.vo * dt;
    const still = Math.abs(s.tx - s.x) + Math.abs(s.ty - s.y) + Math.abs(s.to - s.o) < 0.002
      && Math.abs(s.vx) + Math.abs(s.vy) + Math.abs(s.vo) < 0.01;
    if (still && card !== hot && s.to === 0) { clearTilt(s); tilts.delete(card); continue; }
    if (still) { s.x = s.tx; s.y = s.ty; s.o = s.to; s.vx = s.vy = s.vo = 0; } else moving = true;
    // Faces the pointer: right of centre turns the face right, below centre tips it down.
    s.obj.style.setProperty('--tilt-x', `${(s.x * TILT).toFixed(2)}deg`);
    s.obj.style.setProperty('--tilt-y', `${(-s.y * TILT).toFixed(2)}deg`);
    s.obj.style.setProperty('--tilt-z', `${(Math.max(0, s.o) * LIFT).toFixed(2)}px`);
    s.shine.style.setProperty('--sx', `${(((s.x + 1) / 2) * s.w).toFixed(1)}px`);
    s.shine.style.setProperty('--sy', `${(((s.y + 1) / 2) * s.h).toFixed(1)}px`);
    s.shine.style.opacity = Math.max(0, Math.min(1, s.o)).toFixed(3);
  }
  if (moving) raf = requestAnimationFrame(tiltFrame);
}

// Throttled to one update per frame: the event only records the latest position.
document.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'touch' || noHover.matches || calm()) { if (tilts.size) restAll(); return; }
  const card = e.target.closest?.('.hw-card');
  if (card !== hot) { release(hot); hot = card && tiltOf(card) ? card : null; }
  lastEv = e;
  if (hot || tilts.size) kick();
}, { passive: true });
// Pointer left the window: spring back.
document.addEventListener('pointerout', (e) => { if (!e.relatedTarget && hot) { release(hot); hot = null; kick(); } }, { passive: true });
// Cached card rects go stale on scroll/resize; re-measure on the next move.
const staleRects = () => { for (const s of tilts.values()) s.rect = null; };
addEventListener('scroll', staleRects, { capture: true, passive: true });
addEventListener('resize', staleRects, { passive: true });
document.addEventListener('visibilitychange', () => { if (document.hidden) restAll(); });
