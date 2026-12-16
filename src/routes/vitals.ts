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
    WHERE patient_id = ${req.params.patientId} AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)))
    ORDER BY time DESC
    LIMIT 50
  `;
  res.json(rows.map(r => ({
    id: r.id, patientId: r.patient_id, time: r.time, recordedBy: r.recorded_by,
    bp: r.bp, pulse: num(r.pulse), temp: num(r.temp), spo2: num(r.spo2), rr: num(r.rr),
    weight: num(r.weight), height: num(r.height), gcs: num(r.gcs), sugar: num(r.sugar),
    intakeOral: num(r.intake_oral), intakeIv: num(r.intake_iv), urineOutput: num(r.urine_output), drainOutput: num(r.drain_output),
    notes: r.notes, alert: r.alert,
  })));
});

router.post('/', async (req: Request, res: Response) => {
  const d = req.body;
  const clinicId = req.user!.clinicId;

  const [row] = await sql`
    INSERT INTO vitals (id, patient_id, clinic_id, time, recorded_by, bp, pulse, temp, spo2, rr, weight, height, gcs, sugar,
      intake_oral, intake_iv, urine_output, drain_output, notes, alert)
    VALUES (
      ${d.id}, ${d.patientId}, ${clinicId}, ${d.time}, ${d.recordedBy ?? ''},
      ${d.bp ?? null}, ${d.pulse ?? null}, ${d.temp ?? null}, ${d.spo2 ?? null}, ${d.rr ?? null},
      ${amt(d.weight)}, ${amt(d.height)}, ${amt(d.gcs)}, ${amt(d.sugar)},
      ${amt(d.intakeOral)}, ${amt(d.intakeIv)}, ${amt(d.urineOutput)}, ${amt(d.drainOutput)},
      ${d.notes ?? null}, ${d.alert ?? false}
    )
    ON CONFLICT (id) DO UPDATE SET
      bp = EXCLUDED.bp, pulse = EXCLUDED.pulse, temp = EXCLUDED.temp,
      spo2 = EXCLUDED.spo2, rr = EXCLUDED.rr, weight = EXCLUDED.weight,
      height = EXCLUDED.height, gcs = EXCLUDED.gcs, sugar = EXCLUDED.sugar,
      intake_oral = EXCLUDED.intake_oral, intake_iv = EXCLUDED.intake_iv,
      urine_output = EXCLUDED.urine_output, drain_output = EXCLUDED.drain_output,
      notes = EXCLUDED.notes, alert = EXCLUDED.alert
    RETURNING *
  `;
  res.status(201).json(row);
});

router.delete('/:id', async (req: Request, res: Response) => {
  await sql`DELETE FROM vitals WHERE id = ${req.params.id} AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)))`;
  res.json({ ok: true });
});

export default router;
