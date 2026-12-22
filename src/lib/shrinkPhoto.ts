import { Resvg } from '@resvg/resvg-js';
import jpeg from 'jpeg-js';

// ─── Smaller doctor photos ──────────────────────────────────────────────────
// Photos saved before the app shrank them (Dec 2026) are full phone photos —
// up to 2500 px and ~0.8 MB each — but are only ever shown in cards and
// avatars. A photo larger than MAX_SIDE is redrawn at MAX_SIDE as a JPEG
// (~30–60 KB). Same size the app already uses for new uploads (512 px), with a
// little room for sharp cards on high-density screens.

export const MAX_SIDE = 640;
const QUALITY = 82;

export interface Photo { type: string; body: Buffer }
interface Info { w: number; h: number; orient: number }

const u16 = (b: Buffer, o: number, le: boolean) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
const u32 = (b: Buffer, o: number, le: boolean) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));

/** EXIF orientation (1–8) from a JPEG APP1 segment; 1 when absent. */
function exifOrientation(b: Buffer, start: number, end: number): number {
  if (b.toString('latin1', start, start + 4) !== 'Exif') return 1;
  const t = start + 6;
  const le = b.toString('latin1', t, t + 2) === 'II';
  const ifd = t + u32(b, t + 4, le);
  if (ifd + 2 > end) return 1;
  const n = u16(b, ifd, le);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > end) break;
    if (u16(b, e, le) === 0x0112) { const v = u16(b, e + 8, le); return v >= 1 && v <= 8 ? v : 1; }
  }
  return 1;
}

/** Width, height and orientation from the file header (JPEG, PNG, GIF, WebP). */
export function photoInfo(b: Buffer): Info | null {
  try {
    if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), orient: 1 };
    if (b.toString('latin1', 0, 3) === 'GIF') return { w: b.readUInt16LE(6), h: b.readUInt16LE(8), orient: 1 };
    if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
      const kind = b.toString('latin1', 12, 16);
      if (kind === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff, orient: 1 };
      if (kind === 'VP8L') { const v = b.readUInt32LE(21); return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1, orient: 1 }; }
      if (kind === 'VP8X') return { w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1, orient: 1 };
      return null;
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
      let o = 2, orient = 1;
      while (o + 9 < b.length) {
        if (b[o] !== 0xff) { o++; continue; }
        const m = b[o + 1];
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { o += m === 0xff ? 1 : 2; continue; }
        const len = b.readUInt16BE(o + 2);
        if (m === 0xe1) orient = exifOrientation(b, o + 4, o + 2 + len);
        // SOF0–SOF15, except DHT (C4), JPG (C8) and DAC (CC).
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { h: b.readUInt16BE(o + 5), w: b.readUInt16BE(o + 7), orient };
        }
        o += 2 + len;
      }
    }
  } catch { /* cut-off or odd file: leave it as it is */ }
  return null;
}

/**
 * The photo at most `maxSide` px on its longest side, as a JPEG — or the
 * original when it is already small, cannot be read, or would not get smaller.
 */
export function shrinkPhoto(p: Photo, maxSide = MAX_SIDE): Photo {
  const info = photoInfo(p.body);
  if (!info || !info.w || !info.h) return p;
  // Orientations 5–8 turn the picture a quarter: it is shown with width and height swapped.
  const turned = info.orient >= 5;
  const sw = turned ? info.h : info.w, sh = turned ? info.w : info.h;
  const scale = Math.min(1, maxSide / Math.max(sw, sh));
  if (scale === 1 && p.body.length < 200_000) return p;
  const w = Math.max(1, Math.round(sw * scale)), h = Math.max(1, Math.round(sh * scale));
  // The picture as stored (before turning), and the turn/flip phones record in EXIF —
  // the drawing step ignores that tag, so it is applied here.
  const a = turned ? h : w, b = turned ? w : h;
  const turn = ['', '', `matrix(-1 0 0 1 ${a} 0)`, `matrix(-1 0 0 -1 ${a} ${b})`, `matrix(1 0 0 -1 0 ${b})`,
    'matrix(0 1 1 0 0 0)', `matrix(0 1 -1 0 ${b} 0)`, `matrix(0 -1 -1 0 ${b} ${a})`, `matrix(0 -1 1 0 0 ${a})`][info.orient];
  try {
    const href = `data:${p.type};base64,${p.body.toString('base64')}`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<rect width="${w}" height="${h}" fill="#ffffff"/>
<image href="${href}" x="0" y="0" width="${a}" height="${b}" preserveAspectRatio="none"${turn ? ` transform="${turn}"` : ''}/>
</svg>`;
    const img = new Resvg(svg, { fitTo: { mode: 'original' }, font: { loadSystemFonts: false } }).render();
    const body = Buffer.from(jpeg.encode({ data: img.pixels, width: img.width, height: img.height }, QUALITY).data);
    return body.length < p.body.length ? { type: 'image/jpeg', body } : p;
  } catch (e) {
    console.error('[photo] could not be made smaller', e);
    return p;
  }
}

/** A data: image URL, made smaller when it is large; anything else is returned as it is. */
export function shrinkPhotoDataUrl(url: string): string {
  const m = /^data:(image\/(?:png|jpe?g|webp|gif));base64,(.+)$/s.exec(url);
  if (!m || url.length < 270_000) return url;
  const out = shrinkPhoto({ type: m[1], body: Buffer.from(m[2], 'base64') });
  return `data:${out.type};base64,${out.body.toString('base64')}`;
}
