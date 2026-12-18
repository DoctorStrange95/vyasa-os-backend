import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';

const router = Router();
router.use(requireAuth);

/** NUMERIC comes back as text: send numbers (or nothing). */
const num = (v: unknown) => (v == null || v === '' ? undefined : Number(v));
/** A typed amount: a number, else nothing (so blanks don't save as 0). */
const amt = (v: unknown) => { const n = Number(v); return v == null || v === '' || !Number.isFinite(n) ? null : n; };

router.get('/patient/:patientId', async (req: Request, res: Response) => {
  const rows = await sql`
    SELECT * FROM vitals
    WHERE patient_id = ${req.params.patientId} AND deleted_at IS NULL
      AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)))
    ORDER BY time DESC
    LIMIT 50
  `;
  res.json(rows.map(r => ({
    id: r.id, patientId: r.patient_id, time: r.time, recordedBy: r.recorded_by,
    bp: r.bp, pulse: num(r.pulse), temp: num(r.temp), spo2: num(r.spo2), rr: num(r.rr),
    weight: num(r.weight), height: num(r.height), gcs: num(r.gcs), sugar: num(r.sugar), sugarWhen: r.sugar_when ?? undefined,
    intakeOral: num(r.intake_oral), intakeIv: num(r.intake_iv), urineOutput: num(r.urine_output), drainOutput: num(r.drain_output),
    notes: r.notes, alert: r.alert,
    // For "delete within 24 hours": when it was entered and by whom.
    createdAt: r.created_at ?? undefined, recordedById: r.recorded_by_id ?? undefined,
  })));
});

router.post('/', async (req: Request, res: Response) => {
  const d = req.body;
  const clinicId = req.user!.clinicId;
  const sugarWhen = d.sugar != null && d.sugar !== '' ? (['fasting', 'pp', 'random'].includes(d.sugarWhen) ? d.sugarWhen : 'random') : null;

  const [row] = await sql`
    INSERT INTO vitals (id, patient_id, clinic_id, time, recorded_by, recorded_by_id, bp, pulse, temp, spo2, rr, weight, height, gcs, sugar, sugar_when,
      intake_oral, intake_iv, urine_output, drain_output, notes, alert)
    VALUES (
      ${d.id}, ${d.patientId}, ${clinicId}, ${d.time}, ${d.recordedBy ?? ''}, ${req.user!.userId},
      ${d.bp ?? null}, ${d.pulse ?? null}, ${d.temp ?? null}, ${d.spo2 ?? null}, ${d.rr ?? null},
      ${amt(d.weight)}, ${amt(d.height)}, ${amt(d.gcs)}, ${amt(d.sugar)}, ${sugarWhen},
      ${amt(d.intakeOral)}, ${amt(d.intakeIv)}, ${amt(d.urineOutput)}, ${amt(d.drainOutput)},
      ${d.notes ?? null}, ${d.alert ?? false}
    )
    ON CONFLICT (id) DO UPDATE SET
      bp = EXCLUDED.bp, pulse = EXCLUDED.pulse, temp = EXCLUDED.temp,
      spo2 = EXCLUDED.spo2, rr = EXCLUDED.rr, weight = EXCLUDED.weight,
      height = EXCLUDED.height, gcs = EXCLUDED.gcs, sugar = EXCLUDED.sugar, sugar_when = EXCLUDED.sugar_when,
      intake_oral = EXCLUDED.intake_oral, intake_iv = EXCLUDED.intake_iv,
      urine_output = EXCLUDED.urine_output, drain_output = EXCLUDED.drain_output,
      notes = EXCLUDED.notes, alert = EXCLUDED.alert
    RETURNING *
  `;
  res.status(201).json(row);
});

// A reading entered by mistake: the doctors of the clinic, or whoever entered
// it, may remove it within 24 hours of entering it. It is kept, marked deleted,
// so the record still shows what happened.
const DELETE_ROLES = ['doctor', 'clinic_admin', 'clinic_manager'];
router.delete('/:id', async (req: Request, res: Response) => {
  const { userId, clinicId, role, name } = req.user!;
  const [v] = await sql`
    SELECT id, created_at, time, recorded_by_id FROM vitals
    WHERE id = ${req.params.id} AND deleted_at IS NULL
      AND (clinic_id = ${clinicId} OR clinic_id IN (SELECT visible_clinics(${userId}::int)))`;
  if (!v) return res.status(404).json({ error: 'Reading not found' });
  if (!DELETE_ROLES.includes(role) && Number(v.recorded_by_id) !== userId) {
    return res.status(403).json({ error: 'Only a doctor, or whoever entered this reading, can delete it' });
  }
  // Readings entered before this rule have no created_at: the time they were taken stands in.
  const entered = new Date(v.created_at ?? v.time).getTime();
  if (!Number.isFinite(entered) || Date.now() - entered > 24 * 3_600_000) {
    return res.status(403).json({ error: 'Readings can be deleted only within 24 hours of entering them' });
  }
  await sql`UPDATE vitals SET deleted_at = NOW(), deleted_by = ${name} WHERE id = ${v.id}`;
  res.json({ ok: true });
});

export default router;
