import express, { Router, Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import sql from '../db';
import { requireAuth } from '../middleware/auth';
import { notifyUser } from '../lib/realtime';
import { storageReady, putFile, fileLink, deleteFile, sniffType } from '../lib/storage';
import { addNotification } from '../lib/notify';

// Files a patient sends to their doctor before a visit — lab reports, old
// prescriptions, scans, discharge summaries. Stored in R2 (lib/storage), shared
// per doctor: a file reaches only the doctor (and their clinic team) it was sent
// to, lands on that clinic's record for the patient, and can be withdrawn.
// Two routers, because portal accounts (patients) may only reach /portal/*:
//   portalFiles  → mounted at /portal         (the patient)
//   doctorFiles  → mounted at /patient-files  (doctors and their clinic team)
export const portalFiles = Router();
export const doctorFiles = Router();

const KINDS = ['lab', 'prescription', 'scan', 'discharge', 'other'] as const;
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 300;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

class Bad extends Error {}
const fail = (m: string): never => { throw new Bad(m); };
const handle = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch(e => {
    if (e instanceof Bad) { res.status(400).json({ error: e.message }); return; }
    console.error('[patient files]', e); next(e);
  });
function patient(req: Request, res: Response): boolean {
  if (req.user?.role === 'patient') return true;
  res.status(403).json({ error: 'Only for patient accounts' }); return false;
}
function ready(res: Response): boolean {
  if (storageReady()) return true;
  res.status(503).json({ error: "File uploads aren't switched on yet — please try again later." }); return false;
}

function fileToApi(f: Record<string, any>) {
  return {
    id: f.id, kind: f.kind, title: f.title ?? '', docDate: f.doc_date ?? '', mime: f.mime, size: Number(f.size) || 0,
    fileName: f.file_name ?? '', profileId: f.profile_id ?? null, createdAt: f.created_at,
  };
}

// ─── The patient ─────────────────────────────────────────────────────────────

/** Upload one file (raw bytes). Query: kind, title, date, profileId, name, bookingId (optional: share at once). */
portalFiles.post('/files', requireAuth, express.raw({ type: () => true, limit: '11mb' }), handle(async (req, res) => {
  if (!patient(req, res) || !ready(res)) return;
  const me = req.user!.userId;
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!body.length) fail('Choose a file');
  if (body.length > MAX_BYTES) fail('That file is larger than 10 MB — take a photo of each page instead, or reduce the PDF size');
  const mime = sniffType(body) ?? fail('Only PDF files and photos (JPG, PNG, WEBP) can be sent');
  const q = req.query as Record<string, unknown>;
  const kind = (KINDS as readonly string[]).includes(str(q.kind, 20)) ? str(q.kind, 20) : 'other';
  const [profile] = await sql`SELECT id FROM patient_profiles WHERE id = ${str(q.profileId, 80)} AND account_id = ${me}`;
  if (!profile) fail('Choose whose report this is');
  const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM patient_files WHERE account_id = ${me} AND deleted_at IS NULL`;
  if (n >= MAX_FILES) fail(`You have ${MAX_FILES} files already — remove some old ones first`);
  const id = `pf-${randomUUID()}`;
  const key = `patients/${me}/${id}`;
  await putFile(key, body, mime);
  const [f] = await sql`
    INSERT INTO patient_files (id, account_id, profile_id, kind, title, doc_date, mime, size, file_name, r2_key)
    VALUES (${id}, ${me}, ${profile.id}, ${kind}, ${str(q.title, 120) || null}, ${str(q.date, 20) || null}, ${mime}, ${body.length},
            ${str(q.name, 160) || null}, ${key})
    RETURNING *`;
  res.status(201).json(fileToApi(f));
}));

/** My files, with who each is shared with. */
portalFiles.get('/files', requireAuth, handle(async (req, res) => {
  if (!patient(req, res)) return;
  const me = req.user!.userId;
  const files = await sql`SELECT * FROM patient_files WHERE account_id = ${me} AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 400`;
  const shares = files.length ? await sql`
    SELECT s.file_id, s.doctor_id, s.booking_id, s.shared_at, s.seen_at, u.name AS doctor_name
    FROM patient_file_shares s JOIN users u ON u.id = s.doctor_id
    WHERE s.file_id = ANY(${files.map(f => f.id)}::text[]) AND s.revoked_at IS NULL` : [];
  res.json({
    ready: storageReady(),
    files: files.map(f => ({
      ...fileToApi(f),
      sharedWith: shares.filter(s => s.file_id === f.id).map(s => ({
        doctorId: Number(s.doctor_id), doctorName: s.doctor_name ?? '', bookingId: s.booking_id == null ? null : Number(s.booking_id),
        sharedAt: s.shared_at, seen: !!s.seen_at,
      })),
    })),
  });
}));

/** Doctors I can send files to: my confirmed bookings (incl. accepted consult requests). */
portalFiles.get('/files/targets', requireAuth, handle(async (req, res) => {
  if (!patient(req, res)) return;
  const rows = await sql`
    SELECT br.id, br.preferred_date, br.preferred_time, br.profile_id, br.consultation_type, u.name AS doctor_name, c.name AS clinic_name
    FROM booking_requests br JOIN users u ON u.id = br.doctor_id LEFT JOIN clinics c ON c.id = br.clinic_id
    WHERE br.account_id = ${req.user!.userId} AND br.status = 'confirmed' AND br.patient_record_id IS NOT NULL
    ORDER BY br.preferred_date DESC, br.id DESC LIMIT 20`;
  res.json(rows.map(r => ({
    bookingId: Number(r.id), date: r.preferred_date, time: r.preferred_time ?? '', profileId: r.profile_id ?? null,
    mode: r.consultation_type ?? 'offline', doctorName: r.doctor_name ?? '', clinicName: r.clinic_name ?? '',
  })));
}));

/** Send some of my files to the doctor of one of my bookings. */
portalFiles.post('/files/share', requireAuth, handle(async (req, res) => {
  if (!patient(req, res)) return;
  const me = req.user!.userId;
  const ids = Array.isArray(req.body?.fileIds) ? (req.body.fileIds as unknown[]).map(x => str(x, 80)).filter(Boolean).slice(0, 30) : [];
  if (!ids.length) fail('Choose the files to send');
  const [b] = await sql`
    SELECT id, doctor_id, clinic_id, patient_record_id, profile_id, patient_name, preferred_date FROM booking_requests
    WHERE id = ${Number(req.body?.bookingId) || 0} AND account_id = ${me} AND status = 'confirmed' AND patient_record_id IS NOT NULL`;
  if (!b) fail('That appointment is not confirmed yet');
  const files = await sql`SELECT id, profile_id, kind FROM patient_files WHERE id = ANY(${ids}::text[]) AND account_id = ${me} AND deleted_at IS NULL`;
  if (files.length !== ids.length) fail('Some of those files were removed — refresh and try again');
  // A file belongs to one person: it can't go to someone else's appointment.
  if (b.profile_id && files.some(f => f.profile_id && f.profile_id !== b.profile_id)) fail('These files are for a different family member than this appointment');
  await sql.transaction(files.map(f => sql`
    INSERT INTO patient_file_shares (file_id, doctor_id, clinic_id, patient_id, booking_id)
    VALUES (${f.id}, ${b.doctor_id}, ${b.clinic_id}, ${b.patient_record_id}, ${b.id})
    ON CONFLICT (file_id, doctor_id) DO UPDATE
      SET revoked_at = NULL, booking_id = EXCLUDED.booking_id, clinic_id = EXCLUDED.clinic_id, patient_id = EXCLUDED.patient_id, shared_at = NOW()`));
  notifyUser(Number(b.doctor_id), 'patient_files', { patientId: b.patient_record_id, bookingId: Number(b.id), count: files.length });
  const KIND_WORD: Record<string, string> = { lab: 'lab report', prescription: 'old prescription', scan: 'scan', discharge: 'discharge summary', other: 'file' };
  const kinds = [...new Set(files.map(f => KIND_WORD[f.kind as string] ?? 'file'))].join(', ');
  await addNotification(Number(b.doctor_id), {
    type: 'patient_files', title: `${b.patient_name || 'A patient'} sent ${files.length} report${files.length === 1 ? '' : 's'}`,
    message: `${kinds} — for the visit on ${b.preferred_date ?? ''}`.trim(),
    entityType: 'patient', entityId: String(b.patient_record_id), link: `/app/patients/${encodeURIComponent(String(b.patient_record_id))}`,
  });
  res.json({ ok: true, shared: files.length });
}));

/** Stop sharing a file with a doctor. */
portalFiles.post('/files/:id/unshare', requireAuth, handle(async (req, res) => {
  if (!patient(req, res)) return;
  await sql`
    UPDATE patient_file_shares s SET revoked_at = NOW()
    FROM patient_files f
    WHERE s.file_id = f.id AND f.id = ${req.params.id} AND f.account_id = ${req.user!.userId} AND s.doctor_id = ${Number(req.body?.doctorId) || 0}`;
  res.json({ ok: true });
}));

portalFiles.get('/files/:id/link', requireAuth, handle(async (req, res) => {
  if (!patient(req, res) || !ready(res)) return;
  const [f] = await sql`SELECT * FROM patient_files WHERE id = ${req.params.id} AND account_id = ${req.user!.userId} AND deleted_at IS NULL`;
  if (!f) { res.status(404).json({ error: 'File not found' }); return; }
  res.json({ url: await fileLink(f.r2_key, f.file_name || f.title || 'report', f.mime) });
}));

/** Remove a file: gone from storage and from every doctor it was shared with. */
portalFiles.delete('/files/:id', requireAuth, handle(async (req, res) => {
  if (!patient(req, res)) return;
  const [f] = await sql`
    UPDATE patient_files SET deleted_at = NOW() WHERE id = ${req.params.id} AND account_id = ${req.user!.userId} AND deleted_at IS NULL
    RETURNING r2_key`;
  if (!f) { res.status(404).json({ error: 'File not found' }); return; }
  await sql`UPDATE patient_file_shares SET revoked_at = NOW() WHERE file_id = ${req.params.id} AND revoked_at IS NULL`;
  if (storageReady()) await deleteFile(f.r2_key).catch(e => console.error('[patient files] delete', e));
  res.json({ ok: true });
}));

// ─── The doctor (and their clinic team) ──────────────────────────────────────

/** Files a patient sent for this clinic record. */
doctorFiles.get('/', requireAuth, handle(async (req, res) => {
  const me = req.user!.userId;
  const patientId = str(req.query.patientId, 100);
  if (!patientId) { res.json([]); return; }
  const rows = await sql`
    SELECT f.id, f.kind, f.title, f.doc_date, f.mime, f.size, f.file_name, f.created_at, s.shared_at, s.booking_id,
           u.name AS doctor_name, s.doctor_id,
           (SELECT seen_at FROM patient_file_shares m WHERE m.file_id = f.id AND m.doctor_id = ${me}) AS my_seen
    FROM patient_file_shares s JOIN patient_files f ON f.id = s.file_id LEFT JOIN users u ON u.id = s.doctor_id
    WHERE s.patient_id = ${patientId} AND s.revoked_at IS NULL AND f.deleted_at IS NULL
      AND (s.doctor_id = ${me} OR s.clinic_id IN (SELECT visible_clinics(${me}::int)))
    ORDER BY s.shared_at DESC LIMIT 200`;
  res.json(rows.map(r => ({
    ...fileToApi(r), sharedAt: r.shared_at, sharedWith: r.doctor_name ?? '', bookingId: r.booking_id == null ? null : Number(r.booking_id),
    isNew: Number(r.doctor_id) === me ? !r.my_seen : false,
  })));
}));

/** For lists (schedule, dashboard): how many files per patient, and how many I haven't opened. */
doctorFiles.get('/counts', requireAuth, handle(async (req, res) => {
  const me = req.user!.userId;
  const ids = str(req.query.patientIds, 4000).split(',').map(x => x.trim()).filter(Boolean).slice(0, 200);
  if (!ids.length) { res.json({}); return; }
  const rows = await sql`
    SELECT s.patient_id, COUNT(DISTINCT f.id)::int AS n,
           COUNT(DISTINCT f.id) FILTER (WHERE s.doctor_id = ${me} AND s.seen_at IS NULL)::int AS fresh
    FROM patient_file_shares s JOIN patient_files f ON f.id = s.file_id
    WHERE s.patient_id = ANY(${ids}::text[]) AND s.revoked_at IS NULL AND f.deleted_at IS NULL
      AND (s.doctor_id = ${me} OR s.clinic_id IN (SELECT visible_clinics(${me}::int)))
    GROUP BY s.patient_id`;
  res.json(Object.fromEntries(rows.map(r => [r.patient_id, { count: Number(r.n), fresh: Number(r.fresh) }])));
}));

/** Open one (marks it seen by me). */
doctorFiles.get('/:id/link', requireAuth, handle(async (req, res) => {
  if (!ready(res)) return;
  const me = req.user!.userId;
  const [f] = await sql`
    SELECT f.* FROM patient_files f JOIN patient_file_shares s ON s.file_id = f.id
    WHERE f.id = ${req.params.id} AND f.deleted_at IS NULL AND s.revoked_at IS NULL
      AND (s.doctor_id = ${me} OR s.clinic_id IN (SELECT visible_clinics(${me}::int)))
    LIMIT 1`;
  if (!f) { res.status(404).json({ error: 'This file is no longer shared with you' }); return; }
  await sql`UPDATE patient_file_shares SET seen_at = NOW() WHERE file_id = ${f.id} AND doctor_id = ${me} AND seen_at IS NULL`;
  res.json({ url: await fileLink(f.r2_key, f.file_name || f.title || 'report', f.mime) });
}));


