import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { externalizeAttachments, linkVisitFiles } from '../lib/visitFiles';
import { syncConsultTests } from '../lib/consultTests';
import { ensurePatient } from '../lib/ensurePatient';
import { issuersFor } from './portal';

const router = Router();
router.use(requireAuth);

// ─── Editing rules ────────────────────────────────────────────────────────────
// A consultation can be edited by the doctor who wrote it for 24 hours after
// it was first saved (plus a short grace so an edit queued offline still
// lands). Every earlier version is kept in `history`. After that, colleagues
// and the author add dated addenda instead.
const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const GRACE_MS = 30 * 60 * 1000;
const MAX_HISTORY = 30;

type VisitRow = Record<string, any>;

function editMeta(v: VisitRow) {
  return {
    createdAt: v.created_at ?? undefined,
    updatedAt: v.updated_at ?? undefined,
    editCount: Array.isArray(v.history) ? v.history.length : 0,
    addenda: Array.isArray(v.addenda) ? v.addenda : [],
    voidedAt: v.voided_at ?? null,
    voidedReason: v.voided_reason ?? undefined,
    voidedByName: v.voided_by_name ?? undefined,
  };
}

/** null when this user may edit the visit now, otherwise the reason. */
export function editBlock(v: VisitRow, userId: number, userName: string): string | null {
  const author = v.doctor_id != null ? v.doctor_id === userId : v.doctor_name === userName;
  if (!author) return 'Only the doctor who wrote this consultation can edit it. Add an addendum instead.';
  const created = new Date(v.created_at ?? v.date).getTime();
  if (Number.isFinite(created) && Date.now() - created > EDIT_WINDOW_MS + GRACE_MS) {
    return 'This consultation is more than 24 hours old and is locked. Add an addendum instead.';
  }
  return null;
}

export async function findVisit(id: string, userId: number, clinicId: string): Promise<VisitRow | undefined> {
  const [v] = await sql`
    SELECT * FROM visits
    WHERE id = ${id}
      AND (clinic_id IN (SELECT visible_clinics(${userId}::int)) OR clinic_id = ${clinicId} OR doctor_id = ${userId})
  `;
  return v;
}

/** Saves an edit, keeping the previous version. The visit keeps its original date. */
export async function applyEdit(v: VisitRow, data: Record<string, unknown>) {
  const prev = (v.data as Record<string, unknown>) ?? {};
  const changed = JSON.stringify(prev) !== JSON.stringify(data);
  const history = Array.isArray(v.history) ? v.history : [];
  const nextHistory = changed
    ? [...history, { savedAt: v.updated_at ?? v.created_at, savedBy: v.doctor_name, data: prev }].slice(-MAX_HISTORY)
    : history;
  const [row] = await sql`
    UPDATE visits SET
      data = ${JSON.stringify(data)},
      history = ${JSON.stringify(nextHistory)}::jsonb,
      updated_at = ${changed ? new Date().toISOString() : v.updated_at ?? null}
    WHERE id = ${v.id}
    RETURNING *
  `;
  return row;
}

async function keepRefusedEdit(v: VisitRow, data: Record<string, unknown>, by: string, reason: string) {
  if (JSON.stringify(v.data ?? {}) === JSON.stringify(data)) return;
  const history = Array.isArray(v.history) ? v.history : [];
  const entry = { savedAt: new Date().toISOString(), savedBy: by, data, notApplied: reason };
  await sql`UPDATE visits SET history = ${JSON.stringify([...history, entry].slice(-MAX_HISTORY))}::jsonb WHERE id = ${v.id}`;
}

function toApi(v: VisitRow) {
  return {
    ...((v.data as Record<string, unknown>) ?? {}),
    id: v.id,
    patientId: v.patient_id,
    date: v.date,
    doctorName: v.doctor_name,
    doctorId: v.doctor_id,
    ...editMeta(v),
  };
}

// ─── All visits for a patient ─────────────────────────────────────────────────

router.get('/patient/:patientId', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const clinicId = req.user!.clinicId;
  const visits = await sql`
    SELECT * FROM visits
    WHERE patient_id = ${req.params.patientId}
      AND (
        clinic_id IN (SELECT visible_clinics(${userId}::int))
        OR clinic_id = ${clinicId}
        OR doctor_id = ${userId}
      )
    ORDER BY date DESC, created_at DESC
  `;
  // Merge `data` JSONB fields into the row for compatibility with frontend.
  // Spread FIRST so a stray id/date key inside the blob can't clobber real columns.
  const result = visits.map(v => ({
    ...((v.data as Record<string, unknown>) ?? {}),
    id: v.id,
    patientId: v.patient_id,
    date: v.date,
    doctorName: v.doctor_name,
    doctorId: v.doctor_id,
    ...editMeta(v),
  }));
  res.json(result);
});

// ─── All visits for clinic (today or given date) ──────────────────────────────

router.get('/clinic', async (req: Request, res: Response) => {
  const { date } = req.query;
  const userId = req.user!.userId;
  const clinicId = req.user!.clinicId;
  const visits = date
    ? await sql`
        SELECT * FROM visits
        WHERE (
          clinic_id IN (SELECT visible_clinics(${userId}::int))
          OR clinic_id = ${clinicId}
          OR doctor_id = ${userId}
        )
          AND date = ${date as string}
        ORDER BY created_at DESC`
    : await sql`
        SELECT * FROM visits
        WHERE clinic_id IN (SELECT visible_clinics(${userId}::int))
           OR clinic_id = ${clinicId}
           OR doctor_id = ${userId}
        ORDER BY date DESC, created_at DESC LIMIT 1000`;
  // Map snake_case DB fields to camelCase for frontend
  const result = visits.map(v => ({
    ...((v.data as Record<string, unknown>) ?? {}),
    id: v.id,
    patientId: v.patient_id,
    date: v.date,
    doctorName: v.doctor_name,
    doctorId: v.doctor_id,
    ...editMeta(v),
  }));
  res.json(result);
});

// ─── Upsert visit ─────────────────────────────────────────────────────────────

router.post('/', async (req: Request, res: Response) => {
  const d = req.body;
  const { userId, clinicId, name } = req.user!;

  // Separate top-level fields from data blob (edit metadata is the server's, not the client's)
  const { id, patientId, date, doctorName, doctorId, createdAt, updatedAt, editCount, addenda, patient, ...visitData } = d;
  void createdAt; void updatedAt; void editCount; void addenda;
  if (!id || !patientId) return res.status(400).json({ error: 'id and patientId required' });
  // Pictures belong in file storage, not in the database.
  await externalizeAttachments(visitData, { patientId: String(patientId), clinicId, visitId: String(id), by: userId });

  const existing = await findVisit(id, userId, clinicId);
  if (existing) {
    const block = editBlock(existing, userId, name);
    if (block) {
      // Never lose what a doctor wrote: a refused edit (late, or not the
      // author's) is kept in the history, marked as not applied.
      await keepRefusedEdit(existing, visitData, name, block);
      return res.status(403).json({ error: block, code: 'visit_locked' });
    }
    const row = await applyEdit(existing, visitData);
    await syncConsultTests(row);
    await linkVisitFiles(row.data ?? {}, String(row.id), String(row.patient_id));
    return res.status(200).json(toApi(row));
  }

  await ensurePatient(patient, clinicId, userId, name);
  const [visit] = await sql`
    INSERT INTO visits (id, patient_id, clinic_id, date, doctor_name, doctor_id, data)
    VALUES (${id}, ${patientId}, ${clinicId}, ${date}, ${doctorName}, ${doctorId ?? (['doctor', 'clinic_admin'].includes(req.user!.role) ? userId : null)}, ${JSON.stringify(visitData)})
    ON CONFLICT (id) DO NOTHING
    RETURNING *
  `;
  // The id exists but is outside this user's clinic: never overwrite it.
  if (!visit) return res.status(403).json({ error: 'This consultation belongs to another clinic.', code: 'visit_locked' });
  await syncConsultTests(visit);
  await linkVisitFiles(visit.data ?? {}, String(visit.id), String(visit.patient_id));
  const todayIst = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  // A phone / video consult with a fee: ask the patient to pay, and hold the
  // prescription from their app until the doctor confirms the payment.
  let paymentRequested: { amount: number } | null = null;
  try {
    const [tele] = await sql`
      SELECT id, consultation_fee, amount_paid, doctor_id FROM appointments
      WHERE patient_id = ${patientId} AND date = ${todayIst} AND status IN ('scheduled', 'confirmed', 'checked-in', 'in-consult')
        AND consultation_type IN ('phone', 'video') AND payment_status IS NULL
        AND COALESCE(consultation_fee, 0) > COALESCE(amount_paid, 0)
      ORDER BY time LIMIT 1`;
    if (tele) {
      const amount = Number(tele.consultation_fee) - Number(tele.amount_paid || 0);
      await sql`UPDATE appointments SET payment_status = 'requested' WHERE id = ${tele.id}`;
      await sql`UPDATE visits SET appointment_id = ${tele.id}, held_for_payment = true WHERE id = ${visit.id}`;
      visit.appointment_id = tele.id; visit.held_for_payment = true;
      paymentRequested = { amount };
      const [acct] = await sql`
        SELECT u.email, u.name FROM patient_links pl JOIN users u ON u.id = pl.account_id WHERE pl.patient_id = ${patientId} LIMIT 1`;
      if (acct?.email) {
        const { consultPaymentRequestEmail, sendMail } = await import('../lib/mailer');
        const m = consultPaymentRequestEmail({ patientName: acct.name as string, doctorName: name, amount });
        sendMail(acct.email as string, m.subject, m.html);
      }
    }
    // Asked to pay before the visit and not paid yet: hold this prescription too.
    if (!tele) {
      const [unpaid] = await sql`
        SELECT id, pay_first_amount, amount_paid FROM appointments
        WHERE patient_id = ${patientId} AND date = ${todayIst} AND status IN ('scheduled', 'confirmed', 'checked-in', 'in-consult')
          AND pay_first_amount IS NOT NULL AND payment_status IN ('requested', 'reported')
        ORDER BY time LIMIT 1`;
      if (unpaid) {
        await sql`UPDATE visits SET appointment_id = ${unpaid.id}, held_for_payment = true WHERE id = ${visit.id}`;
        visit.appointment_id = unpaid.id; visit.held_for_payment = true;
        paymentRequested = { amount: Math.max(0, Number(unpaid.pay_first_amount) - Number(unpaid.amount_paid || 0)) };
      }
    }
  } catch (e) { console.error('[visit→payment request]', e); }
  await sql`
    UPDATE appointments SET status = 'completed', completed_at = NOW()
    WHERE patient_id = ${patientId} AND date = ${todayIst} AND status IN ('scheduled', 'confirmed', 'checked-in', 'in-consult')`
    .catch(e => console.error('[visit→OPD done]', e));
  res.status(201).json({ ...toApi(visit), paymentRequested });
});

// ─── Edit part of a visit (same rules as a full save) ────────────────────────

router.patch('/:id', async (req: Request, res: Response) => {
  const { userId, clinicId, name } = req.user!;
  const v = await findVisit(String(req.params.id), userId, clinicId);
  if (!v) return res.status(404).json({ error: 'Consultation not found' });
  const block = editBlock(v, userId, name);
  if (block) return res.status(403).json({ error: block, code: 'visit_locked' });
  const { id, patientId, date, doctorName, doctorId, createdAt, updatedAt, editCount, addenda, patient, ...patch } = req.body ?? {};
  void id; void patientId; void date; void doctorName; void doctorId; void createdAt; void updatedAt; void editCount; void addenda; void patient;
  await externalizeAttachments(patch, { patientId: String(v.patient_id), clinicId: v.clinic_id ? String(v.clinic_id) : clinicId, visitId: String(v.id), by: userId });
  const row = await applyEdit(v, { ...((v.data as Record<string, unknown>) ?? {}), ...patch });
  await syncConsultTests(row);
  await linkVisitFiles(row.data ?? {}, String(row.id), String(row.patient_id));
  res.json(toApi(row));
});

// ─── Earlier versions of a visit ─────────────────────────────────────────────

const DR_PREFIX = String.raw`^[Dd][Rr]\.?\s*`;

// The doctor who wrote this prescription: their pad, clinic letterhead, signature and booking link —
// so reception or a colleague printing it gives the patient the same paper the doctor printed.
router.get('/:id/issuer', async (req: Request, res: Response) => {
  const { userId, clinicId } = req.user!;
  const v = await findVisit(String(req.params.id), userId, clinicId);
  if (!v) return res.status(404).json({ error: 'Consultation not found' });
  let doctorId = Number(v.doctor_id);
  if (!doctorId && v.doctor_name) {
    // Older consultations kept only the doctor's name: find that doctor among this clinic's people.
    const bare = String(v.doctor_name).replace(/^dr\.?\s*/i, '').trim();
    const [d] = await sql`
      SELECT u.id FROM users u LEFT JOIN pad_settings p ON p.user_id = u.id
      WHERE u.role IN ('doctor', 'clinic_admin')
        AND (regexp_replace(u.name, ${DR_PREFIX}, '') = ${bare} OR regexp_replace(COALESCE(p.doctor_name, ''), ${DR_PREFIX}, '') = ${bare})
        AND (u.clinic_id = ${v.clinic_id} OR ${v.clinic_id} IN (SELECT visible_clinics(u.id)))
      LIMIT 1`;
    doctorId = Number(d?.id) || 0;
  }
  if (!doctorId) return res.json(null);
  const issuers = await issuersFor([doctorId]);
  res.json(issuers[String(doctorId)] ?? null);
});

router.get('/:id/history', async (req: Request, res: Response) => {
  const { userId, clinicId } = req.user!;
  const v = await findVisit(String(req.params.id), userId, clinicId);
  if (!v) return res.status(404).json({ error: 'Consultation not found' });
  res.json(Array.isArray(v.history) ? v.history : []);
});

// ─── Addenda: dated notes added later, by the author or a colleague ──────────

router.post('/:id/addenda', async (req: Request, res: Response) => {
  const { userId, clinicId, name } = req.user!;
  const text = String(req.body?.text ?? '').trim();
  if (!text) return res.status(400).json({ error: 'Addendum text is required' });
  if (text.length > 4000) return res.status(400).json({ error: 'Addendum is too long' });
  const v = await findVisit(String(req.params.id), userId, clinicId);
  if (!v) return res.status(404).json({ error: 'Consultation not found' });
  const entry = { id: String(req.body?.id || `add-${Date.now()}`), text, at: new Date().toISOString(), by: name, doctorId: userId };
  const list = Array.isArray(v.addenda) ? v.addenda : [];
  if (list.some((a: { id: string }) => a.id === entry.id)) return res.json(list); // retried request
  const [row] = await sql`
    UPDATE visits SET addenda = ${JSON.stringify([...list, entry])}::jsonb WHERE id = ${v.id} RETURNING addenda
  `;
  res.status(201).json(row.addenda);
});

// ─── Duplicates: marked, never deleted ───────────────────────────────────────
// Only the doctor who wrote the visit; no 24-hour limit — it doesn't change
// what was written, it says the record was entered twice.

const isAuthor = (v: VisitRow, userId: number, name: string) => (v.doctor_id != null ? v.doctor_id === userId : v.doctor_name === name);

router.post('/:id/void', async (req: Request, res: Response) => {
  const { userId, clinicId, name } = req.user!;
  const v = await findVisit(String(req.params.id), userId, clinicId);
  if (!v) return res.status(404).json({ error: 'Consultation not found' });
  if (!isAuthor(v, userId, name)) return res.status(403).json({ error: 'Only the doctor who wrote this consultation can mark it as a duplicate.' });
  const reason = String(req.body?.reason ?? 'duplicate').trim().slice(0, 200) || 'duplicate';
  const [row] = await sql`
    UPDATE visits SET voided_at = COALESCE(voided_at, NOW()), voided_by = ${userId}, voided_by_name = ${name}, voided_reason = ${reason}
    WHERE id = ${v.id} RETURNING *`;
  await syncConsultTests(row); // a duplicate's tests leave the lab's list
  res.json(toApi(row));
});

router.post('/:id/unvoid', async (req: Request, res: Response) => {
  const { userId, clinicId, name } = req.user!;
  const v = await findVisit(String(req.params.id), userId, clinicId);
  if (!v) return res.status(404).json({ error: 'Consultation not found' });
  if (!isAuthor(v, userId, name) && v.voided_by !== userId) return res.status(403).json({ error: 'Only the doctor who wrote this consultation can restore it.' });
  const [row] = await sql`
    UPDATE visits SET voided_at = NULL, voided_by = NULL, voided_by_name = NULL, voided_reason = NULL WHERE id = ${v.id} RETURNING *`;
  await syncConsultTests(row);
  res.json(toApi(row));
});

// ─── Delete visit ─────────────────────────────────────────────────────────────

router.delete('/:id', async (req: Request, res: Response) => {
  const { userId, clinicId, name } = req.user!;
  const v = await findVisit(String(req.params.id), userId, clinicId);
  if (!v) return res.json({ ok: true });
  // Deleting is an edit: same author + 24-hour rule.
  const block = editBlock(v, userId, name);
  if (block) return res.status(403).json({ error: block, code: 'visit_locked' });
  await sql`DELETE FROM visits WHERE id = ${v.id}`;
  res.json({ ok: true });
});

export default router;
