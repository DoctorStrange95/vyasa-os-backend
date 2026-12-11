import { readFileSync } from 'fs';
import path from 'path';
import { Resvg } from '@resvg/resvg-js';
import jpeg from 'jpeg-js';

// ─── Share cards ─────────────────────────────────────────────────────────────
// The picture WhatsApp / Facebook / LinkedIn show under a shared Vyasa link
// (1200×630): photo, name, degrees, specialty — for invites and booking pages.

const ASSETS = path.join(__dirname, '..', '..', 'assets');
const FONTS = ['Regular', 'SemiBold', 'Bold', 'ExtraBold'].map(w => path.join(ASSETS, 'fonts', `Inter-${w}.ttf`));
let logoUri = '';
try { logoUri = `data:image/svg+xml;base64,${readFileSync(path.join(ASSETS, 'logo.svg')).toString('base64')}`; } catch { /* no logo: text only */ }

export type CardPhoto = { type: string; body: Buffer } | null;
export interface CardInput {
  kind: 'invite' | 'booking';
  name: string;
  degrees?: string;
  detail?: string;      // "Family Medicine · Rishikesh"
  place?: string;       // "Roy Clinic, Barrage Road" (booking card)
  features?: string;    // small line at the bottom
  photo?: CardPhoto;
}

const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const initials = (n: string) => n.replace(/^\s*dr\.?\s+/i, '').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]?.toUpperCase() ?? '').join('') || 'V';
/** Rough width of a line of Inter text (no layout engine here). */
const widthOf = (s: string, size: number, bold: boolean) => s.length * size * (bold ? 0.6 : 0.53);
function clip(s: string, size: number, max: number, bold = false) {
  if (widthOf(s, size, bold) <= max) return s;
  let t = s;
  while (t.length > 3 && widthOf(`${t}…`, size, bold) > max) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}
/** Name in one line if it fits (shrinking a little), else two lines. */
function nameLines(name: string, max: number): { size: number; lines: string[] } {
  for (const size of [66, 58, 52]) if (widthOf(name, size, true) <= max) return { size, lines: [name] };
  const words = name.split(/\s+/);
  let a = '';
  for (const w of words) { if (widthOf(`${a} ${w}`.trim(), 52, true) > max && a) break; a = `${a} ${w}`.trim(); }
  const b = name.slice(a.length).trim();
  return { size: 52, lines: b ? [a, clip(b, 52, max, true)] : [clip(a, 52, max, true)] };
}

function svg(c: CardInput): string {
  const W = 1200; const H = 630;
  const PX = 280; const PY = 292; const R = 150;   // photo circle
  const TX = 500; const TW = 640;                  // text column
  const label = c.kind === 'invite' ? 'INVITATION' : 'BOOK ONLINE';
  const tagline = c.kind === 'invite' ? 'invites you to join Vyasa' : 'Book an appointment online';
  const { size, lines } = nameLines(c.name, TW);

  const parts: string[] = [];
  let y = 168;
  parts.push(`<rect x="${TX}" y="${y - 34}" rx="20" width="${label.length * 15 + 44}" height="44" fill="#14b8a6" fill-opacity="0.18" stroke="#5eead4" stroke-opacity="0.45"/>`);
  parts.push(`<text x="${TX + 22}" y="${y - 4}" font-size="20" font-weight="700" letter-spacing="4" fill="#99f6e4">${label}</text>`);
  y += 82;
  for (const l of lines) { parts.push(`<text x="${TX}" y="${y}" font-size="${size}" font-weight="800" fill="#ffffff">${x(l)}</text>`); y += size + 10; }
  y += 4;
  if (c.degrees) { parts.push(`<text x="${TX}" y="${y}" font-size="32" font-weight="600" fill="#99f6e4">${x(clip(c.degrees, 32, TW, true))}</text>`); y += 46; }
  if (c.detail) { parts.push(`<text x="${TX}" y="${y}" font-size="29" font-weight="400" fill="#cbd5e1">${x(clip(c.detail, 29, TW))}</text>`); y += 44; }
  if (c.place) {
    // A small map pin, then the clinic.
    parts.push(`<path transform="translate(${TX},${y - 24})" d="M10 0C4.5 0 0 4.4 0 9.8 0 17.2 10 27 10 27s10-9.8 10-17.2C20 4.4 15.5 0 10 0zm0 13.6a3.8 3.8 0 1 1 0-7.6 3.8 3.8 0 0 1 0 7.6z" fill="#5eead4"/>`);
    parts.push(`<text x="${TX + 32}" y="${y}" font-size="27" font-weight="600" fill="#e2e8f0">${x(clip(c.place, 27, TW - 32, true))}</text>`);
    y += 44;
  }
  // A two-line name plus a clinic leaves no room for the closing line above the footer.
  if (!(c.place && lines.length > 1)) {
    y += 14;
    parts.push(`<rect x="${TX}" y="${y - 6}" width="72" height="4" rx="2" fill="#2dd4bf"/>`);
    y += 44;
    parts.push(`<text x="${TX}" y="${y}" font-size="31" font-weight="700" fill="#ffffff">${tagline}</text>`);
  }

  const photo = c.photo
    ? `<image href="data:${c.photo.type};base64,${c.photo.body.toString('base64')}" x="${PX - R}" y="${PY - R}" width="${R * 2}" height="${R * 2}" preserveAspectRatio="xMidYMid slice" clip-path="url(#ph)"/>`
    : `<circle cx="${PX}" cy="${PY}" r="${R}" fill="url(#av)"/>
       <text x="${PX}" y="${PY + 40}" text-anchor="middle" font-size="112" font-weight="800" fill="#ffffff">${x(initials(c.name))}</text>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Inter">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0b1324"/><stop offset="0.6" stop-color="#0f2a3a"/><stop offset="1" stop-color="#0e5f59"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.92" cy="0.05" r="0.7">
      <stop offset="0" stop-color="#2dd4bf" stop-opacity="0.35"/><stop offset="1" stop-color="#2dd4bf" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="av" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#14b8a6"/><stop offset="1" stop-color="#0f766e"/></linearGradient>
    <clipPath id="ph"><circle cx="${PX}" cy="${PY}" r="${R}"/></clipPath>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#bg)"/>
  <rect width="${W}" height="${H}" fill="url(#glow)"/>
  <circle cx="${PX}" cy="${PY}" r="${R + 46}" fill="none" stroke="#5eead4" stroke-opacity="0.12" stroke-width="2"/>
  <circle cx="${PX}" cy="${PY}" r="${R + 90}" fill="none" stroke="#5eead4" stroke-opacity="0.06" stroke-width="2"/>
  <circle cx="${PX}" cy="${PY}" r="${R + 9}" fill="#ffffff"/>
  ${photo}
  ${parts.join('\n  ')}
  <rect x="0" y="${H - 92}" width="${W}" height="92" fill="#020617" fill-opacity="0.35"/>
  ${logoUri ? `<image href="${logoUri}" x="64" y="${H - 72}" width="52" height="52"/>` : ''}
  <text x="${logoUri ? 130 : 64}" y="${H - 34}" font-size="32" font-weight="800" fill="#ffffff">Vyasa</text>
  <text x="${logoUri ? 236 : 170}" y="${H - 35}" font-size="22" font-weight="400" fill="#94a3b8">${x(c.features ?? 'Integrated Healthcare')}</text>
  <text x="${W - 64}" y="${H - 35}" text-anchor="end" font-size="24" font-weight="600" fill="#5eead4">vyasaa.com</text>
</svg>`;
}

const cache = new Map<string, Buffer>();
/** The card as a JPEG. Cached by `key` (change the key when the details change). */
export function renderCard(key: string, c: CardInput): Buffer {
  const hit = cache.get(key);
  if (hit) return hit;
  // JPEG, not PNG: WhatsApp quietly drops preview pictures over ~300 KB, and a
  // card with a photo is ~340 KB as PNG but ~100 KB as JPEG.
  const draw = (input: CardInput) => {
    const img = new Resvg(svg(input), {
      fitTo: { mode: 'width', value: 1200 },
      font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: 'Inter' },
    }).render();
    return jpeg.encode({ data: img.pixels, width: img.width, height: img.height }, 86).data;
  };
  let png: Buffer;
  try { png = draw(c); } catch (e) {
    if (!c.photo) throw e;
    console.error('[share card] photo could not be drawn, using initials', e);
    png = draw({ ...c, photo: null });
  }
  if (cache.size >= 200) cache.delete(cache.keys().next().value as string);
  cache.set(key, png);
  return png;
}

/** A stored profile photo (data: URL or https link) as bytes, or null. */
export async function loadPhoto(url: unknown): Promise<CardPhoto> {
  const s = typeof url === 'string' ? url : '';
  const m = /^data:(image\/(?:png|jpe?g|webp|gif));base64,(.+)$/s.exec(s);
  if (m) return { type: m[1], body: Buffer.from(m[2], 'base64') };
  if (!/^https:\/\//.test(s)) return null;
  try {
    const r = await fetch(s, { signal: AbortSignal.timeout(4000) });
    const type = r.headers.get('content-type') ?? '';
    if (!r.ok || !/^image\/(png|jpe?g|webp|gif)/.test(type)) return null;
    const body = Buffer.from(await r.arrayBuffer());
    return body.length < 5_000_000 ? { type: type.split(';')[0], body } : null;
  } catch { return null; }
}
