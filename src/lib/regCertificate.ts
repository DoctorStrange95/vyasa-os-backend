import { randomUUID } from 'crypto';
import sql from '../db';
import { putFile, sniffType, storageReady } from './storage';

// ─── Medical registration certificate ────────────────────────────────────────
// Doctors upload it when they sign up (required) or later from the waiting
// screen. Kept in private storage; only the super admin opens it, through a
// short-lived link. Sent as base64 in the request (≤ 5 MB file).

export const MAX_CERT_BYTES = 5 * 1024 * 1024;
const EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };

export interface CertUpload { name?: unknown; data?: unknown }
export interface ReadyCert { body: Buffer; mime: string; fileName: string }

const MIN_SIDE = 300; // pixels: smaller pictures can't be read

/** Width × height of a PNG or JPEG (null if it can't be read). */
export function imageSize(b: Buffer, mime: string): { w: number; h: number } | null {
  if (mime === 'image/png' && b.length >= 24) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (mime === 'image/jpeg') {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i += 1; continue; }
      const marker = b[i + 1];
      const len = b.readUInt16BE(i + 2);
      // SOF0–SOF15 except DHT (C4), JPG (C8), DAC (CC) carry the size
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
      i += 2 + len;
    }
  }
  return null;
}

/** Check an uploaded certificate. Returns the file, or a message for the doctor. */
export function readCertificate(raw: CertUpload | undefined | null, what = 'medical registration certificate'): ReadyCert | { error: string } {
  const short = what.split(' ').pop() ?? 'file';
  const data = typeof raw?.data === 'string' ? raw.data.replace(/^data:[^;]+;base64,/, '') : '';
  if (!data) return { error: `Please upload the ${what}` };
  // base64 is 4/3 of the file; refuse early before decoding something huge
  if (data.length > Math.ceil(MAX_CERT_BYTES * 4 / 3) + 16) return { error: `The ${short} file must be 5 MB or smaller` };
  const body = Buffer.from(data, 'base64');
  if (!body.length || body.length > MAX_CERT_BYTES) return { error: `The ${short} file must be 5 MB or smaller` };
  const mime = sniffType(body);
  if (!mime || !EXT[mime]) return { error: `Upload the ${short} as a PDF, JPG or PNG` };
  if (mime !== 'application/pdf') {
    const size = imageSize(body, mime);
    if (size && Math.min(size.w, size.h) < MIN_SIDE) return { error: `This picture is too small to read — upload a clear photo or scan of the whole ${short}` };
  }
  const given = typeof raw?.name === 'string' ? raw.name.replace(/[^\w.\- ()]/g, '').slice(0, 80) : '';
  return { body, mime, fileName: given || `${what.replace(/\s+/g, '-')}.${EXT[mime]}` };
}

/** Put the file in private storage (before the account exists, so a failure stops sign-up cleanly). */
export async function storeCertificate(cert: ReadyCert): Promise<string> {
  if (!storageReady()) throw new Error('storage not ready');
  const key = `registration/${new Date().toISOString().slice(0, 7)}/${randomUUID()}.${EXT[cert.mime]}`;
  await putFile(key, cert.body, cert.mime);
  return key;
}

/** Link a stored certificate to the doctor (the newest one counts). */
export async function recordCertificate(userId: number, key: string, cert: ReadyCert): Promise<void> {
  await sql`
    INSERT INTO doctor_documents (user_id, kind, storage_key, file_name, mime, size_bytes)
    VALUES (${userId}, 'registration', ${key}, ${cert.fileName}, ${cert.mime}, ${cert.body.length})`;
}
