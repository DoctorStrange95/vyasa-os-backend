import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// Files patients send (reports, old prescriptions, scans) live in Cloudflare R2,
// a private bucket — never in the database. The database keeps only who owns a
// file and who it is shared with. Links to open a file are made per request and
// expire in minutes.
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET (Render env)

let client: S3Client | null = null;
const bucket = () => (process.env.R2_BUCKET ?? '').trim();

export function storageReady(): boolean {
  // Trimmed: a stray space pasted into Render must not switch uploads off.
  return ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'].every(k => !!(process.env[k] ?? '').trim());
}

function s3(): S3Client {
  if (!client) {
    client = new S3Client({
      region: 'auto',
      // R2 doesn't support the SDK's default extra checksums (aws-sdk ≥ 3.729):
      // only send / check them when an operation strictly needs them (Cloudflare's advice).
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      endpoint: `https://${(process.env.R2_ACCOUNT_ID ?? '').trim()}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: (process.env.R2_ACCESS_KEY_ID ?? '').trim(), secretAccessKey: (process.env.R2_SECRET_ACCESS_KEY ?? '').trim() },
    });
  }
  return client;
}

export async function putFile(key: string, body: Buffer, mime: string): Promise<void> {
  await s3().send(new PutObjectCommand({ Bucket: bucket(), Key: key, Body: body, ContentType: mime }));
}

/** A link that opens the file in the browser for `seconds` (default 5 minutes). */
export async function fileLink(key: string, filename: string, mime: string, seconds = 300): Promise<string> {
  const safe = filename.replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'file';
  return getSignedUrl(s3(), new GetObjectCommand({
    Bucket: bucket(), Key: key,
    ResponseContentType: mime, ResponseContentDisposition: `inline; filename="${safe}"`,
  }), { expiresIn: seconds });
}

/** The file's bytes, for the few files that are served publicly (email pictures). */
export async function readFile(key: string): Promise<{ body: Buffer; mime: string }> {
  const r = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
  const bytes = await r.Body!.transformToByteArray();
  return { body: Buffer.from(bytes), mime: r.ContentType ?? 'application/octet-stream' };
}

export async function deleteFile(key: string): Promise<void> {
  await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
}

/** What the bytes really are (not what the name says). */
export function sniffType(b: Buffer): 'application/pdf' | 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}
