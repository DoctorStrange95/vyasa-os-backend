import { Router, Request, Response } from 'express';
import { createHash, randomBytes, randomUUID } from 'crypto';
import sql from '../db';
import { requireAuth } from '../middleware/auth';
import { maybeDecrypt } from '../lib/crypto';
import { cleanReading, readingsFor, ReadingError } from '../lib/readings';

// ─── The patient's home readings (/portal/readings) ──────────────────────────
// Each person in a family account keeps their own BP, sugar, weight and SpO2.
// They can share them live with a clinic that holds their record, or send a
// summary link for one consultation.
const router = Router();
// requireAuth per route: this router sits in front of the whole /portal path, which has public routes too.

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
  try { await fn(req, res); } catch (e) {
    if (e instanceof ReadingError) { res.status(400).json({ error: e.message }); return; }
    console.error('[readings]', e); res.status(500).json({ error: 'Something went wrong — please try again' });
  }
};

/** The profile must belong to this patient account. */
async function ownProfile(req: Request, res: Response, profileId: unknown): Promise<{ id: string; name: string } | null> {
  if (req.user!.role !== 'patient') { res.status(403).json({ error: 'For patient accounts' }); return null; }
  const [p] = await sql`SELECT id, name FROM patient_profiles WHERE id = ${String(profileId ?? '')} AND account_id = ${req.user!.userId}`;
  if (!p) { res.status(404).json({ error: 'Choose a family member' }); return null; }
  return { id: String(p.id), name: maybeDecrypt(p.name as string | null) ?? '' };
}

/**
 * Vitals the clinic recorded on this person's records, as readings for their
 * chart (marked source 'clinic', not deletable by the patient).
 */
async function clinicVitalsFor(patientIds: string[], days: number) {
  if (!patientIds.length) return [];
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = await sql`
    SELECT v.id, v.time, v.bp, v.pulse, v.sugar, v.sugar_when, v.weight, v.spo2, v.recorded_by, c.name AS clinic_name
    FROM vitals v LEFT JOIN clinics c ON c.id = v.clinic_id
    WHERE v.patient_id = ANY(${patientIds}::text[]) AND v.deleted_at IS NULL AND v.time >= ${since}
    ORDER BY v.time DESC LIMIT 300`;
  const out: Record<string, unknown>[] = [];
  for (const v of rows) {
    const note = [v.clinic_name, v.recorded_by && `by ${v.recorded_by}`].filter(Boolean).join(' · ');
    const base = { profileId: '', takenAt: v.time, note, source: 'clinic' };
    const bp = /^(\d{2,3})\s*\/\s*(\d{2,3})$/.exec(String(v.bp ?? '').trim());
    if (bp) out.push({ ...base, id: `c-bp-${v.id}`, kind: 'bp', systolic: Number(bp[1]), diastolic: Number(bp[2]), pulse: v.pulse == null ? null : Number(v.pulse) });
    if (Number(v.sugar) > 0) out.push({ ...base, id: `c-sg-${v.id}`, kind: 'sugar', value: Number(v.sugar), sugarWhen: v.sugar_when ?? 'random' });
    if (Number(v.weight) > 0) out.push({ ...base, id: `c-wt-${v.id}`, kind: 'weight', value: Number(v.weight) });
    if (Number(v.spo2) > 0) out.push({ ...base, id: `c-o2-${v.id}`, kind: 'spo2', value: Number(v.spo2) });
  }
  return out;
}

/** Readings (last `days`, default 90) and the clinics this person's record is with, and whether each sees them live. */
router.get('/readings', requireAuth, wrap(async (req, res) => {
  const p = await ownProfile(req, res, req.query.profileId); if (!p) return;
  const days = Math.min(730, Math.max(1, Number(req.query.days) || 90));
  const clinics = await sql`
    SELECT pl.patient_id, pl.share_readings, c.name AS clinic_name, o.name AS org_name
    FROM patient_links pl
    JOIN patients pt ON pt.id = pl.patient_id AND pt.deleted_at IS NULL
    LEFT JOIN clinics c ON c.id = pl.clinic_id
    LEFT JOIN organizations o ON o.owner_id = c.owner_id
    WHERE pl.account_id = ${req.user!.userId} AND pl.profile_id = ${p.id}
    ORDER BY pl.created_at ASC`;
  res.json({
    // The patient's own readings, and what their clinics measured (BP, sugar, weight, oxygen).
    readings: [...await readingsFor([p.id], days), ...await clinicVitalsFor(clinics.map(c => String(c.patient_id)), days)],
    sharing: clinics.map(c => ({ patientId: String(c.patient_id), name: String(c.org_name || c.clinic_name || 'Clinic'), live: !!c.share_readings })),
  });
}));

router.post('/readings', requireAuth, wrap(async (req, res) => {
  const p = await ownProfile(req, res, req.body?.profileId); if (!p) return;
  const r = cleanReading(req.body);
  const id = `hr-${randomUUID()}`;
  await sql`
    INSERT INTO home_readings (id, account_id, profile_id, kind, v1, v2, v3, sugar_when, taken_at, note)
    VALUES (${id}, ${req.user!.userId}, ${p.id}, ${r.kind}, ${r.v1}, ${r.v2}, ${r.v3}, ${r.sugarWhen}, ${r.takenAt}, ${r.note || null})`;
  res.status(201).json({ id });
}));

router.delete('/readings/:id', requireAuth, wrap(async (req, res) => {
  if (req.user!.role !== 'patient') { res.status(403).json({ error: 'For patient accounts' }); return; }
  const gone = await sql`DELETE FROM home_readings WHERE id = ${String(req.params.id)} AND account_id = ${req.user!.userId} RETURNING id`;
  if (!gone.length) { res.status(404).json({ error: 'Reading not found' }); return; }
  res.json({ ok: true });
}));

/** Share (or stop sharing) this person's readings live with a clinic that holds their record. */
router.put('/readings/share', requireAuth, wrap(async (req, res) => {
  const p = await ownProfile(req, res, req.body?.profileId); if (!p) return;
  const on = req.body?.live === true;
  const done = await sql`
    UPDATE patient_links SET share_readings = ${on}
    WHERE account_id = ${req.user!.userId} AND profile_id = ${p.id} AND patient_id = ${String(req.body?.patientId ?? '')}
    RETURNING patient_id`;
  if (!done.length) { res.status(404).json({ error: 'That clinic record is not in your account' }); return; }
  res.json({ ok: true, live: on });
}));

/** A summary link for a consultation: the last N days, valid 30 days. */
router.post('/readings/summary', requireAuth, wrap(async (req, res) => {
  const p = await ownProfile(req, res, req.body?.profileId); if (!p) return;
  const days = [7, 30, 90].includes(Number(req.body?.days)) ? Number(req.body.days) : 30;
  const token = randomBytes(20).toString('base64url');
  await sql`
    INSERT INTO reading_summaries (token_hash, account_id, profile_id, days, expires_at)
    VALUES (${createHash('sha256').update(token).digest('hex')}, ${req.user!.userId}, ${p.id}, ${days}, NOW() + INTERVAL '30 days')`;
  const app = process.env.FRONTEND_URL || 'https://app.vyasaa.com';
  res.json({ url: `${app.replace(/\/$/, '')}/v/${token}`, days });
}));

export default router;
