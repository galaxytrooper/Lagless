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
