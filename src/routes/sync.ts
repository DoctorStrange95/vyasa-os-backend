import { Router, Request, Response } from 'express';
import sql from '../db';
import { requireAuth } from '../middleware/auth';
import { istDateStr } from './appointments';

// ─── Has anything changed? ───────────────────────────────────────────────────
// Devices used to re-download every patient, visit, prescription, appointment,
// lab order and staff member every 30 seconds (and on every window switch).
// That moved gigabytes out of the database each month. Instead, the device asks
// for a short fingerprint of exactly those lists, worked out inside the
// database, and pulls the full lists only when the fingerprint changes.

const router = Router();
router.use(requireAuth);

router.get('/stamp', async (req: Request, res: Response) => {
  const uid = req.user!.userId;
  const cid = req.user!.clinicId ?? '';
  const today = istDateStr(0), future = istDateStr(30);
  try {
    const [r] = await sql`
      SELECT md5(concat_ws('/',
        (SELECT md5(COALESCE(string_agg(md5(t::text), '' ORDER BY t.id), '')) FROM patients t
          WHERE t.clinic_id IN (SELECT visible_clinics(${uid}::int)) OR t.clinic_id = ${cid} OR t.attending_doctor_id = ${uid}),
        (SELECT md5(COALESCE(string_agg(md5(t::text), '' ORDER BY t.id), '')) FROM (
          SELECT * FROM visits WHERE clinic_id IN (SELECT visible_clinics(${uid}::int)) OR clinic_id = ${cid} OR doctor_id = ${uid}
          ORDER BY date DESC, created_at DESC LIMIT 1000) t),
        (SELECT md5(COALESCE(string_agg(md5(t::text), '' ORDER BY t.id), '')) FROM appointments t
          WHERE (t.doctor_id = ${uid} OR t.clinic_id IN (SELECT visible_clinics(${uid}::int)) OR t.clinic_id = ${cid})
            AND t.date >= ${today} AND t.date <= ${future}),
        (SELECT md5(COALESCE(string_agg(md5(t::text), '' ORDER BY t.id), '')) FROM (
          SELECT * FROM prescriptions WHERE clinic_id IN (SELECT visible_clinics(${uid}::int)) OR clinic_id = ${cid} OR doctor_id = ${uid}
          ORDER BY prescribed_at DESC LIMIT 1000) t),
        (SELECT md5(COALESCE(string_agg(md5(t::text), '' ORDER BY t.id), '')) FROM (
          SELECT id, patient_id, test_name, panel, ordered_by, ordered_at, status, urgency, result, unit, ref_range, critical, result_time,
                 params, notes, lab_name, report_date, (report_data_url IS NOT NULL AND report_data_url <> '') AS has_report
          FROM lab_orders WHERE clinic_id IN (SELECT visible_clinics(${uid}::int)) OR clinic_id = ${cid} OR doctor_id = ${uid}
          ORDER BY ordered_at DESC LIMIT 1000) t),
        (SELECT md5(COALESCE(string_agg(md5(t::text), '' ORDER BY t.id), '')) FROM (
          SELECT id, name, email, phone, role, degrees, specialty, department, clinic_id, approval_status FROM users
          WHERE invited_by_user_id = ${uid} OR clinic_id IN (SELECT id FROM clinics WHERE owner_id = ${uid})) t),
        ${today}::text
      )) AS stamp`;
    res.setHeader('Cache-Control', 'no-store');
    res.json({ stamp: String(r.stamp) });
  } catch (e) { console.error('[sync stamp]', e); res.status(500).json({ error: 'stamp failed' }); }
});

export default router;
