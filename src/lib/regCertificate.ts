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

/** Check an uploaded certificate. Returns the file, or a message for the doctor. */
export function readCertificate(raw: CertUpload | undefined | null): ReadyCert | { error: string } {
  const data = typeof raw?.data === 'string' ? raw.data.replace(/^data:[^;]+;base64,/, '') : '';
  if (!data) return { error: 'Please upload your medical registration certificate' };
  // base64 is 4/3 of the file; refuse early before decoding something huge
  if (data.length > Math.ceil(MAX_CERT_BYTES * 4 / 3) + 16) return { error: 'The certificate file must be 5 MB or smaller' };
  const body = Buffer.from(data, 'base64');
  if (!body.length || body.length > MAX_CERT_BYTES) return { error: 'The certificate file must be 5 MB or smaller' };
  const mime = sniffType(body);
  if (!mime || !EXT[mime]) return { error: 'Upload the certificate as a PDF, JPG or PNG' };
  const given = typeof raw?.name === 'string' ? raw.name.replace(/[^\w.\- ()]/g, '').slice(0, 80) : '';
  return { body, mime, fileName: given || `registration-certificate.${EXT[mime]}` };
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
