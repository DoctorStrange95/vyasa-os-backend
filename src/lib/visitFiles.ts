import { randomBytes } from 'crypto';
import sql from '../db';
import { putFile, sniffType, storageReady, deleteFile } from './storage';

// ─── Files attached to a consultation ────────────────────────────────────────
// Photos, X-rays, ECG strips and reports a doctor attaches while consulting.
// The bytes go to Cloudflare R2; the database keeps a small row per file and
// the consultation keeps { fileId, label, type }. Keeping pictures out of the
// database keeps it small, and every device's sync light.

const EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
export const MAX_VISIT_FILE = 8 * 1024 * 1024;

export class FileProblem extends Error {}

/** Store one file for a patient; returns its id, type and size. */
export async function storeVisitFile(p: {
  patientId: string; clinicId: string | null; visitId?: string | null; by: number | null; dataUrl: string; fileName: string;
  /** Documents uploaded to the record (not a consultation photo). */
  doc?: { title: string; kind: string; docDate: string; forPatient: boolean; byName: string };
}) {
  const body = Buffer.from(p.dataUrl.replace(/^data:[^,]*,/, ''), 'base64');
  if (!body.length) throw new FileProblem('The file is empty');
  if (body.length > MAX_VISIT_FILE) throw new FileProblem('The file is too large — keep it under 8 MB');
  const mime = sniffType(body);
  if (!mime) throw new FileProblem('Attach a photo (JPG, PNG) or a PDF');
  const id = `vf-${randomBytes(12).toString('hex')}`;
  const key = `visit-files/${(p.clinicId || 'none').replace(/[^\w-]/g, '_')}/${id}.${EXT[mime]}`;
  await putFile(key, body, mime);
  const name = (p.fileName || `attachment.${EXT[mime]}`).replace(/[^\w.\- ]/g, '_').slice(0, 120);
  await sql`
    INSERT INTO visit_files (id, patient_id, clinic_id, visit_id, file_key, mime, file_name, size, created_by, title, kind, doc_date, for_patient, uploaded_by)
    VALUES (${id}, ${p.patientId}, ${p.clinicId}, ${p.visitId ?? null}, ${key}, ${mime}, ${name}, ${body.length}, ${p.by},
            ${p.doc?.title || null}, ${p.doc?.kind || null}, ${p.doc?.docDate || null}, ${p.doc?.forPatient ?? false}, ${p.doc?.byName || null})`;
  return { id, mime, size: body.length, fileName: name };
}

/**
 * Consultations saved before this kept their pictures inside the record. Move
 * them to R2, a few at a time, and leave { fileId } in their place. Safe to run
 * on every start: it only touches attachments that still carry the picture.
 */
export async function moveOldVisitFiles(): Promise<void> {
  if (!storageReady()) return;
  let moved = 0, last = '';
  for (;;) {
    const rows = await sql`
      SELECT id, patient_id, clinic_id, data FROM visits
      WHERE id > ${last} AND jsonb_typeof(data->'attachments') = 'array'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(data->'attachments') a WHERE a ? 'dataUrl')
      ORDER BY id LIMIT 20`;
    if (!rows.length) break;
    for (const v of rows) {
      last = String(v.id);
      const list = (v.data?.attachments ?? []) as Record<string, unknown>[];
      let changed = false;
      const next = [];
      for (const a of list) {
        if (typeof a?.dataUrl !== 'string' || !a.dataUrl.startsWith('data:')) { next.push(a); continue; }
        try {
          const f = await storeVisitFile({ patientId: String(v.patient_id), clinicId: v.clinic_id ? String(v.clinic_id) : null, visitId: String(v.id), by: null, dataUrl: a.dataUrl, fileName: String(a.label ?? '') });
          const { dataUrl: _drop, ...rest } = a; void _drop;
          next.push({ ...rest, fileId: f.id, mime: f.mime });
          changed = true; moved++;
        } catch (e) {
          // Unreadable: keep it as it is rather than lose it.
          console.warn('[visit files] could not move an attachment of', v.id, e instanceof Error ? e.message : e);
          next.push(a);
        }
      }
      if (changed) {
        // Only if no one saved the consultation meanwhile (compare the list we read).
        await sql`
          UPDATE visits SET data = jsonb_set(data, '{attachments}', ${JSON.stringify(next)}::jsonb)
          WHERE id = ${v.id} AND data->'attachments' = ${JSON.stringify(list)}::jsonb`;
      }
    }
  }
  if (moved) console.log(`[visit files] moved ${moved} consultation attachment(s) to file storage`);
}

/**
 * A consultation sent with pictures inside it (an older copy of the app, or a
 * save queued on a device before this change): store them in R2 and keep only
 * { fileId } in the consultation. Without file storage it is left as sent.
 */
export async function externalizeAttachments(data: Record<string, unknown>, p: { patientId: string; clinicId: string | null; visitId: string; by: number }) {
  const list = data.attachments;
  if (!storageReady() || !Array.isArray(list) || !list.some(a => typeof a?.dataUrl === 'string' && a.dataUrl.startsWith('data:'))) return;
  const next = [];
  for (const a of list as Record<string, unknown>[]) {
    if (typeof a?.dataUrl !== 'string' || !a.dataUrl.startsWith('data:')) { next.push(a); continue; }
    try {
      const f = await storeVisitFile({ ...p, dataUrl: a.dataUrl, fileName: String(a.label ?? '') });
      const { dataUrl: _drop, ...rest } = a; void _drop;
      next.push({ ...rest, fileId: f.id, mime: f.mime });
    } catch (e) {
      console.warn('[visit files] kept an attachment inline:', e instanceof Error ? e.message : e);
      next.push(a);
    }
  }
  data.attachments = next;
}

// ─── Documents on a patient's record ─────────────────────────────────────────

export const DOC_KINDS = ['lab', 'scan', 'prescription', 'discharge', 'photo', 'other'] as const;

export function docToApi(r: Record<string, any>, me?: { userId: number; role: string }) {
  return {
    id: String(r.id), title: r.title || r.file_name, fileName: r.file_name, mime: r.mime, size: Number(r.size) || 0,
    kind: r.kind || (String(r.mime).startsWith('image/') ? 'photo' : 'other'), docDate: r.doc_date ?? '',
    forPatient: !!r.for_patient, visitId: r.visit_id ?? null, uploadedAt: r.created_at, uploadedBy: r.uploaded_by ?? '',
    // Deleting a mistake: whoever uploaded it, or the clinic's doctors / admins.
    ...(me ? { canDelete: Number(r.created_by) === me.userId || ['doctor', 'clinic_admin', 'clinic_manager'].includes(me.role) } : {}),
  };
}

/** Remove a file from storage and mark its row deleted; drop it from its consultation too. */
export async function deleteVisitFile(row: Record<string, any>, by: string) {
  try { await deleteFile(String(row.file_key)); } catch (e) { console.warn('[visit files] storage delete failed', row.id, e instanceof Error ? e.message : e); }
  await sql`UPDATE visit_files SET deleted_at = NOW(), deleted_by = ${by} WHERE id = ${row.id}`;
  // Any consultation of this patient that carries it (a photo may be attached before the consultation is first saved).
  await sql`
    UPDATE visits SET data = jsonb_set(data, '{attachments}', COALESCE((
      SELECT jsonb_agg(a) FROM jsonb_array_elements(data->'attachments') a WHERE COALESCE(a->>'fileId', '') <> ${String(row.id)}), '[]'::jsonb))
    WHERE patient_id = ${row.patient_id} AND jsonb_typeof(data->'attachments') = 'array'
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(data->'attachments') a WHERE a->>'fileId' = ${String(row.id)})`;
}

/** Files a saved consultation carries belong to it (shown as "From a consultation" in the documents). */
export async function linkVisitFiles(data: Record<string, unknown>, visitId: string, patientId: string) {
  const ids = (Array.isArray(data.attachments) ? data.attachments : [])
    .map((a: Record<string, unknown>) => (typeof a?.fileId === 'string' ? a.fileId : '')).filter(Boolean);
  if (ids.length) await sql`UPDATE visit_files SET visit_id = ${visitId} WHERE id = ANY(${ids}::text[]) AND patient_id = ${patientId} AND visit_id IS NULL`;
}
