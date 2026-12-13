import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { ensurePatient, type PatientSnapshot } from '../lib/ensurePatient';
import { alertWard } from '../lib/wardAlerts';

const router = Router();
router.use(requireAuth);

// ─── Save a prescription (or batch) ──────────────────────────────────────────

router.post('/', async (req: Request, res: Response) => {
  const doctorId  = req.user!.userId;
  const clinicId  = req.user!.clinicId;

  // Accept a single object or an array
  const items = Array.isArray(req.body) ? req.body : [req.body];

  const saved: unknown[] = [];
  const skipped: { id?: string; reason: string }[] = [];

  for (const rx of items) {
    const { id, patientId, visitId, drug, dose, route: rxRoute, frequency,
            duration, instructions, status, time, prescribedBy, replaces } = rx as Record<string, string>;

    if (!id || !patientId || !drug) { skipped.push({ id, reason: 'id, patientId and drug are required' }); continue; }
    await ensurePatient((rx as { patient?: PatientSnapshot }).patient, clinicId, doctorId, req.user!.name);

    const [row] = await sql`
      INSERT INTO prescriptions
        (id, patient_id, visit_id, clinic_id, doctor_id, doctor_name,
         drug, dose, route, frequency, duration, instructions, status, prescribed_at, replaces)
      VALUES
        (${id}, ${patientId}, ${visitId ?? null}, ${clinicId}, ${doctorId},
         ${prescribedBy ?? null}, ${drug}, ${dose ?? ''}, ${rxRoute ?? ''},
         ${frequency ?? ''}, ${duration ?? ''}, ${instructions ?? null},
         ${status ?? 'active'}, ${time ?? new Date().toISOString()}, ${replaces ?? null})
      ON CONFLICT (id) DO UPDATE SET
        status       = EXCLUDED.status,
        instructions = EXCLUDED.instructions
      RETURNING *, (xmax = 0) AS inserted
    `;
    saved.push(row);
    // A new medicine for an admitted patient pops up in the hospital's pharmacy.
    if (row?.inserted && (row.status ?? 'active') === 'active') {
      void alertWard('pharmacy', patientId, [drug, dose, rxRoute, frequency].filter(Boolean).join(' '), prescribedBy ?? req.user!.name);
    }
  }

  // Say what was not saved instead of reporting success for everything.
  if (skipped.length && !saved.length) return res.status(400).json({ error: skipped[0].reason, skipped });
  res.json({ ok: skipped.length === 0, saved, skipped });
});

// ─── Get all prescriptions for the clinic (doctor + their staff portals) ─────

router.get('/clinic', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const clinicId = req.user!.clinicId;
  const rows = await sql`
    SELECT * FROM prescriptions
    WHERE clinic_id IN (SELECT visible_clinics(${userId}::int))
       OR clinic_id = ${clinicId}
       OR doctor_id = ${userId}
    ORDER BY prescribed_at DESC
    LIMIT 1000
  `;
  res.json(rows.map(r => ({
    id: r.id,
    patientId: r.patient_id,
    drug: r.drug,
    dose: r.dose,
    route: r.route,
    frequency: r.frequency,
    duration: r.duration,
    instructions: r.instructions,
    prescribedBy: r.doctor_name,
    time: r.prescribed_at,
    status: r.status,
    statusNote: r.status_note ?? '', statusBy: r.status_by ?? '', statusAt: r.status_at ?? null, replaces: r.replaces ?? null,
  })));
});

// ─── Get prescriptions for a patient ─────────────────────────────────────────

router.get('/patient/:patientId', async (req: Request, res: Response) => {
  const rows = await sql`
    SELECT * FROM prescriptions
    WHERE patient_id = ${req.params.patientId}
      AND clinic_id  = ${req.user!.clinicId}
    ORDER BY prescribed_at DESC
  `;
  res.json(rows);
});

// ─── Update prescription status ───────────────────────────────────────────────

// The medicine chart: a doctor holds, resumes or stops an order (with a reason);
// a dose change stops the old order and starts a new one that points back to it.
const RX_STATUSES = ['active', 'held', 'discontinued', 'completed'];
router.patch('/:id/status', async (req: Request, res: Response) => {
  const { status } = req.body as { status: string };
  if (!RX_STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status' });
  if (!['doctor', 'clinic_admin'].includes(req.user!.role)) return res.status(403).json({ error: 'Only a doctor can change a medicine order' });
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';
  const rows = await sql`
    UPDATE prescriptions SET status = ${status}, status_note = ${note || null}, status_by = ${req.user!.name}, status_at = NOW()
    WHERE id = ${req.params.id}
      AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)))
    RETURNING id`;
  if (!rows.length) return res.status(404).json({ error: 'Order not found' });
  res.json({ ok: true });
});

export default router;
