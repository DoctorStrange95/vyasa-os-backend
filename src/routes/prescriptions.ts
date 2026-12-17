import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { ensurePatient, type PatientSnapshot } from '../lib/ensurePatient';
import { alertNurses, alertWard } from '../lib/wardAlerts';
import { courseLastDay, drugKey, finishCourses } from '../lib/rxCourse';
import { randomUUID } from 'crypto';

type Row = Record<string, unknown>;
const txt = (v: unknown, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : typeof v === 'number' ? String(v) : '');
const day = (d: Date) => d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: 'Asia/Kolkata' });

function rxToApi(r: Row) {
  return {
    id: r.id, patientId: r.patient_id, visitId: r.visit_id ?? null,
    drug: r.drug, dose: r.dose ?? '', route: r.route ?? '', frequency: r.frequency ?? '', duration: r.duration ?? '',
    instructions: r.instructions ?? '', prescribedBy: r.doctor_name ?? '', time: r.prescribed_at, status: r.status,
    statusNote: r.status_note ?? '', statusBy: r.status_by ?? '', statusAt: r.status_at ?? null, replaces: r.replaces ?? null,
    endsOn: r.ends_on ? String(r.ends_on instanceof Date ? r.ends_on.toISOString().slice(0, 10) : r.ends_on).slice(0, 10) : null,
    kind: r.kind ?? null,
  };
}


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
  await finishCourses();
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
  res.json(rows.map(rxToApi));
});

// ─── Get prescriptions for a patient ─────────────────────────────────────────

router.get('/patient/:patientId', async (req: Request, res: Response) => {
  await finishCourses();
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

/**
 * An OPD consultation's medicines, saved together. Each one written today
 * replaces the patient's earlier entry for the same medicine (one row, history
 * kept), a course ends by itself when its days are over, medicines the doctor
 * chose to stop are stopped, and saving the same consultation again updates its
 * own rows instead of adding copies. Ward orders (admitted patients) are not
 * saved here — their chart is managed by hand.
 */
router.post('/consult', async (req: Request, res: Response) => {
  if (!['doctor', 'clinic_admin'].includes(req.user!.role)) return res.status(403).json({ error: 'Only a doctor can prescribe' });
  const { userId, clinicId, name } = req.user!;
  const b = (req.body ?? {}) as Row;
  const patientId = txt(b.patientId, 120), visitId = txt(b.visitId, 120);
  if (!patientId || !visitId) return res.status(400).json({ error: 'patientId and visitId are required' });
  await ensurePatient(b.patient as PatientSnapshot | undefined, clinicId, userId, name);
  const by = txt(b.prescribedBy, 120) || name;
  const t = new Date(txt(b.time, 40));
  const at = Number.isNaN(t.getTime()) ? new Date() : t;
  const meds = (Array.isArray(b.meds) ? b.meds as Row[] : []).slice(0, 60).map(m => ({
    drug: txt(m?.drug, 200), dose: txt(m?.dose, 80), route: txt(m?.route, 40), frequency: txt(m?.frequency, 60),
    duration: txt(m?.duration, 60), instructions: txt(m?.instructions, 300),
  })).filter(m => m.drug);
  const current = await sql`
    SELECT * FROM prescriptions
    WHERE patient_id = ${patientId} AND status IN ('active', 'held')
      AND (clinic_id = ${clinicId} OR clinic_id IN (SELECT visible_clinics(${userId}::int)))`;
  const written = new Set(meds.map(m => drugKey(m.drug)));
  const stopNote = async (id: unknown, note: string) => {
    await sql`UPDATE prescriptions SET status = 'discontinued', status_note = ${note}, status_by = ${by}, status_at = NOW() WHERE id = ${String(id)}`;
  };

  // Chosen to stop ("Taking now, but not in today's prescription" → Stop).
  for (const s of Array.isArray(b.stop) ? b.stop as unknown[] : []) {
    const id = typeof s === 'string' ? s : txt((s as Row)?.id, 120);
    const row = current.find(r => r.id === id);
    if (row && !written.has(drugKey(row.drug))) await stopNote(id, txt((s as Row)?.note, 200) || `Stopped at consultation on ${day(at)}`);
  }
  // Taken off this consultation while editing it.
  for (const r of current) {
    if (r.visit_id === visitId && !written.has(drugKey(r.drug))) await stopNote(r.id, 'Taken off when the consultation was edited');
  }
  for (const m of meds) {
    const k = drugKey(m.drug);
    const mine = current.find(r => r.visit_id === visitId && drugKey(r.drug) === k);
    if (mine) {
      await sql`
        UPDATE prescriptions SET drug = ${m.drug}, dose = ${m.dose}, route = ${m.route}, frequency = ${m.frequency},
          duration = ${m.duration}, instructions = ${m.instructions || null}, status = 'active',
          ends_on = ${courseLastDay(mine.prescribed_at, m.duration)}::date
        WHERE id = ${mine.id as string}`;
      continue;
    }
    const earlier = current.filter(r => r.visit_id !== visitId && drugKey(r.drug) === k);
    const id = `rx-${randomUUID()}`;
    await sql`
      INSERT INTO prescriptions
        (id, patient_id, visit_id, clinic_id, doctor_id, doctor_name, drug, dose, route, frequency, duration,
         instructions, status, prescribed_at, replaces, kind, ends_on)
      VALUES
        (${id}, ${patientId}, ${visitId}, ${clinicId}, ${userId}, ${by}, ${m.drug}, ${m.dose}, ${m.route}, ${m.frequency},
         ${m.duration}, ${m.instructions || null}, 'active', ${at.toISOString()}, ${(earlier[0]?.id as string) ?? null},
         'opd', ${courseLastDay(at.toISOString(), m.duration)}::date)`;
    for (const e of earlier) {
      const same = String(e.dose ?? '') === m.dose && String(e.frequency ?? '') === m.frequency;
      await stopNote(e.id, same ? `Written again on ${day(at)}` : `Changed on ${day(at)} to ${[m.dose, m.frequency].filter(Boolean).join(' ')}`);
    }
  }
  await finishCourses(true);
  const rows = await sql`
    SELECT * FROM prescriptions
    WHERE patient_id = ${patientId} AND (clinic_id = ${clinicId} OR clinic_id IN (SELECT visible_clinics(${userId}::int)))
    ORDER BY prescribed_at DESC`;
  res.json(rows.map(rxToApi));
});

/**
 * A ward round, saved together. The running orders are the chart: the doctor
 * continues them (nothing to send), changes one (the old order stops, a new one
 * starts and points back to it), holds, resumes or stops it, and adds new ones.
 * A new medicine already running at the same dose is a continue; at a different
 * dose it is a change, so an order is never running twice. Saving again (a retry)
 * changes nothing twice. The pharmacy hears about new, changed and stopped
 * medicines, the nurses about every change and the round's orders: one alert each.
 */
router.post('/round', async (req: Request, res: Response) => {
  if (!['doctor', 'clinic_admin'].includes(req.user!.role)) return res.status(403).json({ error: 'Only a doctor can prescribe' });
  const { userId, clinicId, name } = req.user!;
  const b = (req.body ?? {}) as Row;
  const patientId = txt(b.patientId, 120), visitId = txt(b.visitId, 120);
  if (!patientId || !visitId) return res.status(400).json({ error: 'patientId and visitId are required' });
  await ensurePatient(b.patient as PatientSnapshot | undefined, clinicId, userId, name);
  const by = txt(b.prescribedBy, 120) || name;
  const t = new Date(txt(b.time, 40));
  const at = Number.isNaN(t.getTime()) ? new Date() : t;
  const med = (m: Row | undefined) => ({
    drug: txt(m?.drug, 200), dose: txt(m?.dose, 80), route: txt(m?.route, 40), frequency: txt(m?.frequency, 60),
    duration: txt(m?.duration, 60), instructions: txt(m?.instructions, 300),
  });
  const current = await sql`
    SELECT * FROM prescriptions
    WHERE patient_id = ${patientId} AND status IN ('active', 'held')
      AND (clinic_id = ${clinicId} OR clinic_id IN (SELECT visible_clinics(${userId}::int)))
    ORDER BY prescribed_at DESC`;
  const live = new Map(current.map(r => [String(r.id), r]));
  const done = { started: [] as string[], changed: [] as string[], held: [] as string[], resumed: [] as string[], stopped: [] as string[] };
  const label = (m: { drug: unknown; dose?: unknown; route?: unknown; frequency?: unknown }) =>
    [m.drug, m.dose, m.route, m.frequency].map(x => String(x ?? '').trim()).filter(Boolean).join(' ');
  const setStatus = async (r: Row, status: string, note: string) => {
    await sql`UPDATE prescriptions SET status = ${status}, status_note = ${note || null}, status_by = ${by}, status_at = NOW() WHERE id = ${String(r.id)}`;
    live.delete(String(r.id));
  };
  const insert = async (id: string, m: ReturnType<typeof med>, replaces: string | null) => {
    const [row] = await sql`
      INSERT INTO prescriptions
        (id, patient_id, visit_id, clinic_id, doctor_id, doctor_name, drug, dose, route, frequency, duration,
         instructions, status, prescribed_at, replaces, kind, ends_on, course_checked)
      VALUES
        (${id}, ${patientId}, ${visitId}, ${clinicId}, ${userId}, ${by}, ${m.drug}, ${m.dose}, ${m.route}, ${m.frequency},
         ${m.duration}, ${m.instructions || null}, 'active', ${at.toISOString()}, ${replaces}, 'ipd', NULL, true)
      ON CONFLICT (id) DO NOTHING
      RETURNING id`;
    return Boolean(row);
  };
  const change = async (old: Row, m: ReturnType<typeof med>) => {
    const to = [m.dose, m.route !== String(old.route ?? '') ? m.route : '', m.frequency].filter(Boolean).join(' ');
    await setStatus(old, 'discontinued', `Changed on ${day(at)} to ${to}`.trim());
    if (await insert(`rx-${visitId}-c-${String(old.id)}`.slice(0, 200), m, String(old.id))) done.changed.push(`${String(old.drug)} → ${to}`);
  };

  for (const a of (Array.isArray(b.actions) ? b.actions as Row[] : []).slice(0, 80)) {
    const r = live.get(txt(a?.id, 200));
    if (!r) continue; // already changed (a retry, or someone else got there first)
    const note = txt(a?.note, 200);
    switch (a?.act) {
      case 'hold': if (r.status === 'active') { await setStatus(r, 'held', note); done.held.push(String(r.drug)); } break;
      case 'resume': if (r.status === 'held') { await setStatus(r, 'active', note || 'Resumed'); done.resumed.push(String(r.drug)); } break;
      case 'stop': await setStatus(r, 'discontinued', note || `Stopped on the round, ${day(at)}`); done.stopped.push(String(r.drug)); break;
      case 'change': {
        const m = { ...med(r as Row), ...Object.fromEntries(Object.entries(med(a)).filter(([k, v]) => k !== 'drug' && v)) };
        m.drug = String(r.drug);
        if (m.dose === String(r.dose ?? '') && m.route === String(r.route ?? '') && m.frequency === String(r.frequency ?? '')
          && m.duration === String(r.duration ?? '') && m.instructions === String(r.instructions ?? '')) break;
        await change(r, m);
        break;
      }
    }
  }
  for (const raw of (Array.isArray(b.meds) ? b.meds as Row[] : []).slice(0, 60)) {
    const m = med(raw);
    if (!m.drug) continue;
    const k = drugKey(m.drug);
    const running = [...live.values()].find(r => drugKey(r.drug) === k);
    if (running) {
      const same = String(running.dose ?? '').toLowerCase() === m.dose.toLowerCase() && String(running.frequency ?? '').toLowerCase() === m.frequency.toLowerCase();
      if (same) continue; // already running as written: it simply continues
      await change(running, m);
      continue;
    }
    if (await insert(`rx-${visitId}-n-${k.replace(/\s+/g, '-')}`.slice(0, 200), m, null)) done.started.push(label(m));
  }

  const lines = [
    done.started.length && `Start: ${done.started.join(', ')}`,
    done.changed.length && `Change: ${done.changed.join(', ')}`,
    done.held.length && `Hold: ${done.held.join(', ')}`,
    done.resumed.length && `Resume: ${done.resumed.join(', ')}`,
    done.stopped.length && `Stop: ${done.stopped.join(', ')}`,
  ].filter(Boolean) as string[];
  const forPharmacy = [
    done.started.length && `New: ${done.started.join(', ')}`,
    done.changed.length && `Changed: ${done.changed.join(', ')}`,
    done.resumed.length && `Resumed: ${done.resumed.join(', ')}`,
    done.stopped.length && `Stopped: ${done.stopped.join(', ')}`,
  ].filter(Boolean) as string[];
  if (forPharmacy.length) void alertWard('pharmacy', patientId, forPharmacy.join(' · ').slice(0, 600), by, 'Medicines changed on the ward round');
  // New orders are told once per round: a retry (or saving the round again unchanged) stays quiet.
  const orders = txt(b.orders, 600);
  let newOrders = false;
  if (orders && b.ordersChanged === true) {
    const [row] = await sql`
      INSERT INTO ward_round_orders (visit_id, patient_id, orders) VALUES (${visitId}, ${patientId}, ${orders})
      ON CONFLICT (visit_id) DO UPDATE SET orders = EXCLUDED.orders, sent_at = NOW()
        WHERE ward_round_orders.orders IS DISTINCT FROM EXCLUDED.orders
      RETURNING visit_id`;
    newOrders = Boolean(row);
  }
  if (lines.length || newOrders) {
    const what = [lines.join(' · '), newOrders && `Orders: ${orders}`].filter(Boolean).join(' | ');
    void alertNurses(patientId, lines.length ? 'Medicines changed on the ward round' : 'New orders from the ward round', what, by,
      `/app/patients/${encodeURIComponent(patientId)}?tab=${lines.length ? 'prescriptions' : 'history'}`);
  }
  const rows = await sql`
    SELECT * FROM prescriptions
    WHERE patient_id = ${patientId} AND (clinic_id = ${clinicId} OR clinic_id IN (SELECT visible_clinics(${userId}::int)))
    ORDER BY prescribed_at DESC`;
  res.json({ ok: true, changes: lines, prescriptions: rows.map(rxToApi) });
});

/** Stop all: every running or held medicine of the patient, with one reason. */
router.post('/patient/:patientId/stop-all', async (req: Request, res: Response) => {
  if (!['doctor', 'clinic_admin'].includes(req.user!.role)) return res.status(403).json({ error: 'Only a doctor can stop medicines' });
  const note = txt(req.body?.note, 300) || 'Stopped all';
  const rows = await sql`
    UPDATE prescriptions SET status = 'discontinued', status_note = ${note}, status_by = ${req.user!.name}, status_at = NOW()
    WHERE patient_id = ${String(req.params.patientId)} AND status IN ('active', 'held')
      AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)))
    RETURNING id`;
  res.json({ ok: true, stopped: rows.map(r => r.id) });
});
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
