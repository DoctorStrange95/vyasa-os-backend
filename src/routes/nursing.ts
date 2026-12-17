import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';

// Nursing notes and the medication administration record (MAR): the nurse's
// work, stored so every doctor and nurse of the clinic sees it on any device.
const router = Router();
// Login is checked per route: this router is mounted at the root, and a
// router-wide check would also catch every unrelated (public) request.

// Same visibility as patients: the token's clinic, clinics this user owns, or own records.
function scopeIds(req: Request) {
  return { userId: req.user!.userId, clinicId: req.user!.clinicId, name: req.user!.name };
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// ─── Nursing notes ───────────────────────────────────────────────────────────

router.post('/nursing-notes', requireAuth, async (req: Request, res: Response) => {
  const { userId, clinicId, name } = scopeIds(req);
  const b = req.body ?? {};
  const id = str(b.id, 80), patientId = str(b.patientId, 80), note = str(b.note, 4000);
  if (!id || !patientId || !note) return res.status(400).json({ error: 'id, patientId and note are required' });
  const [row] = await sql`
    INSERT INTO nursing_notes (id, patient_id, clinic_id, author_id, author_name, type, note, created_at)
    VALUES (${id}, ${patientId}, ${clinicId}, ${userId}, ${str(b.by, 120) || name}, ${str(b.type, 40) || 'note'}, ${note},
            ${typeof b.time === 'string' && !Number.isNaN(Date.parse(b.time)) ? b.time : new Date().toISOString()})
    ON CONFLICT (id) DO NOTHING
    RETURNING id
  `;
  res.status(row ? 201 : 200).json({ ok: true });
});

router.get('/nursing-notes/patient/:patientId', requireAuth, async (req: Request, res: Response) => {
  const { userId, clinicId } = scopeIds(req);
  const rows = await sql`
    SELECT id, patient_id, author_name, type, note, created_at FROM nursing_notes
    WHERE patient_id = ${req.params.patientId}
      AND (clinic_id IN (SELECT visible_clinics(${userId}::int)) OR clinic_id = ${clinicId} OR author_id = ${userId})
    ORDER BY created_at DESC LIMIT 500
  `;
  res.json(rows.map(r => ({ id: r.id, patientId: r.patient_id, by: r.author_name, type: r.type, note: r.note, time: r.created_at })));
});

// ─── Medication administration record ────────────────────────────────────────

const STATUSES = ['given', 'held', 'refused', 'missed'];

router.post('/mar', requireAuth, async (req: Request, res: Response) => {
  const { userId, clinicId, name } = scopeIds(req);
  const b = req.body ?? {};
  const id = str(b.id, 80), patientId = str(b.patientId, 80), drug = str(b.drug, 200);
  const status = STATUSES.includes(b.status) ? b.status : 'given';
  if (!id || !patientId || !drug) return res.status(400).json({ error: 'id, patientId and drug are required' });
  const givenAt = typeof b.givenTime === 'string' && !Number.isNaN(Date.parse(b.givenTime)) ? b.givenTime : new Date().toISOString();
  // Doses are charted on the ward. An OPD patient takes the prescription home,
  // so no one records a dose for them. (A patient discharged after a dose was
  // charted offline still has it saved when the device reconnects.)
  const [pt] = await sql`SELECT status FROM patients WHERE id = ${patientId}`;
  if (pt && pt.status === 'OPD') return res.status(409).json({ error: 'Medicines are charted for admitted patients only' });
  await sql`
    INSERT INTO mar_records (id, patient_id, clinic_id, rx_id, drug, dose, route, status, note, given_at, given_by, given_by_id)
    VALUES (${id}, ${patientId}, ${clinicId}, ${str(b.rxId, 120) || null}, ${drug}, ${str(b.dose, 80)}, ${str(b.route, 40)},
            ${status}, ${str(b.notes, 500)}, ${givenAt}, ${str(b.givenBy, 120) || name}, ${userId})
    ON CONFLICT (id) DO NOTHING
  `;
  res.status(201).json({ ok: true });
});

function marToApi(r: Record<string, any>) {
  return {
    id: r.id, patientId: r.patient_id, rxId: r.rx_id ?? '', drug: r.drug, dose: r.dose ?? '', route: r.route ?? '',
    status: r.status, notes: r.note ?? '', scheduledTime: r.given_at, givenTime: r.given_at, givenBy: r.given_by,
  };
}

router.get('/mar/patient/:patientId', requireAuth, async (req: Request, res: Response) => {
  const { userId, clinicId } = scopeIds(req);
  const days = Math.min(90, Math.max(1, Number(req.query.days) || 14));
  const rows = await sql`
    SELECT * FROM mar_records
    WHERE patient_id = ${req.params.patientId}
      AND given_at > NOW() - (${days} || ' days')::interval
      AND (clinic_id IN (SELECT visible_clinics(${userId}::int)) OR clinic_id = ${clinicId} OR given_by_id = ${userId})
    ORDER BY given_at DESC
  `;
  res.json(rows.map(marToApi));
});

// The last 36 hours across the clinic, for the nurse's MAR and patient lists.
router.get('/mar/clinic', requireAuth, async (req: Request, res: Response) => {
  const { userId, clinicId } = scopeIds(req);
  const rows = await sql`
    SELECT * FROM mar_records
    WHERE given_at > NOW() - INTERVAL '36 hours'
      AND (clinic_id IN (SELECT visible_clinics(${userId}::int)) OR clinic_id = ${clinicId} OR given_by_id = ${userId})
    ORDER BY given_at DESC LIMIT 2000
  `;
  res.json(rows.map(marToApi));
});

export default router;
