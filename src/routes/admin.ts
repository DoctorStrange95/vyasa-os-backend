import { Router, Request, Response } from 'express';
import { requireAuth, requireSuperAdmin, setBlocked } from '../middleware/auth';
import sql from '../db';
import { maybeEncrypt } from '../lib/crypto';
import { nextMrn } from '../lib/mrn';
import { buildInsights, type InsightRow } from '../lib/clinicalInsights';
import { sendMail, approvalEmail, partnerApprovedEmail, serviceNearYouEmail, clinicSetupNudgeEmail, rejectionEmail, partnerRejectedEmail, escapeHtml } from '../lib/mailer';
import { creditApproval } from '../lib/referrals';
import { tellClinicDecision } from './clinicPartners';
import { tellLinkedDoctors } from './doctorPartners';
import { partnerNotReady } from '../lib/partnerReady';

const router = Router();

router.use(requireAuth);
router.use(requireSuperAdmin);

// ─── List all pending users ───────────────────────────────────────────────────

router.get('/users', async (req: Request, res: Response) => {
  // Patient accounts are not staff to approve; they are left out unless asked for.
  const withPatients = req.query.patients === '1';
  const users = await sql`
    SELECT u.id, u.name, u.email, u.role, u.specialty, u.degrees, u.phone,
           u.reg_number, u.license_number, u.medical_council, u.reg_state,
           u.state, u.city, u.profile_slug,
           u.approval_status, u.rejection_reason, u.created_at,
           ls.last_login, COALESCE(ls.login_count, 0) AS login_count,
           pt.kind AS partner_kind, pt.contact_name AS partner_contact, pt.address AS partner_address,
           pt.pincode AS partner_pincode, pt.gstin AS partner_gstin, pt.nabl_no AS partner_nabl, pt.licence_no AS partner_licence
    FROM users u
    LEFT JOIN (
      SELECT user_id, MAX(logged_in_at) AS last_login, COUNT(*) AS login_count
      FROM login_sessions GROUP BY user_id
    ) ls ON ls.user_id = u.id
    LEFT JOIN partners pt ON pt.user_id = u.id
    WHERE ${withPatients} OR u.role <> 'patient'
    ORDER BY u.created_at DESC
  `;
  res.json(users);
});

// ─── Login sessions for a user (full timestamp history) ──────────────────────

router.get('/users/:id/sessions', async (req: Request, res: Response) => {
  const rows = await sql`
    SELECT logged_in_at, ip_address, user_agent, location_label, lat, lng
    FROM login_sessions WHERE user_id = ${Number(req.params.id)}
    ORDER BY logged_in_at DESC LIMIT 100
  `;
  res.json(rows);
});

// ─── Approve a user (allow full prescription access) ─────────────────────────

router.post('/users/:id/approve', async (req: Request, res: Response) => {
  const userId = Number(req.params.id);

  // Fetch current state before update so we can generate slug if missing
  const [existing] = await sql`
    SELECT name, email, role, profile_slug, approval_status FROM users WHERE id = ${userId}
  `;
  if (!existing) { res.status(404).json({ error: 'User not found' }); return; }
  if (['pharmacy', 'lab'].includes(existing.role as string)) {
    const gap = await partnerNotReady(userId);
    if (gap) { res.status(400).json({ error: gap }); return; }
  }

  // Generate profile_slug now if the doctor doesn't have one yet
  if (!existing.profile_slug && ['clinic_admin', 'doctor'].includes(existing.role as string)) {
    const base = (existing.name as string)
      .toLowerCase()
      .replace(/^dr\.?\s+/i, '')
      .replace(/[^a-z0-9\s]/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .slice(0, 80);
    let slug = base;
    let n = 2;
    while (true) {
      const taken = await sql`SELECT id FROM users WHERE profile_slug = ${slug}`;
      if (!taken.length) break;
      slug = `${base}-${n++}`;
    }
    await sql`UPDATE users SET profile_slug = ${slug}, approved_at = NOW(), approval_status = 'approved' WHERE id = ${userId}`;
  } else {
    await sql`UPDATE users SET approval_status = 'approved', approved_at = NOW() WHERE id = ${userId}`;
  }

  if (existing.email && ['clinic_admin', 'doctor'].includes(existing.role as string)) {
    const mail = approvalEmail(escapeHtml(String(existing.name).replace(/^\s*(dr\.?\s+)+/i, '')));
    sendMail(existing.email as string, mail.subject, mail.html);
  } else if (existing.email && ['pharmacy', 'lab'].includes(existing.role as string)) {
    const mail = partnerApprovedEmail(existing.name as string, existing.role as string);
    sendMail(existing.email as string, mail.subject, mail.html);
  }
  if (['pharmacy', 'lab'].includes(existing.role as string)) {
    try { await tellWaitlist(userId, existing.role as 'pharmacy' | 'lab'); } catch (e) { console.error('[waitlist]', e); }
    if (existing.approval_status !== 'approved') void tellClinicDecision(userId, 'approved');
    if (existing.approval_status !== 'approved') void tellLinkedDoctors(userId);
  }
  setBlocked(userId, false);
  if (existing.approval_status !== 'approved') await creditApproval(userId);
  res.json({ ok: true });
});

// ─── "Add your clinic" reminder ──────────────────────────────────────────────
// Doctors who run their own practice (clinic_admin), are approved and accepting
// patients, but have no clinic that patients can find and book: an address,
// a city / pincode / map pin, and at least one open day. Emailed once each.
async function clinicNudgeTargets() {
  return sql`
    SELECT u.id, u.name, u.email,
           (SELECT c.id FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) ORDER BY c.created_at ASC LIMIT 1) AS clinic_id,
           EXISTS (SELECT 1 FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) AND COALESCE(TRIM(c.address), '') <> '') AS has_address,
           EXISTS (SELECT 1 FROM clinics c, jsonb_array_elements(CASE WHEN jsonb_typeof(c.schedule) = 'array' THEN c.schedule ELSE '[]'::jsonb END) d
                   WHERE c.id IN (SELECT doctor_clinics(u.id)) AND (d->>'open')::boolean) AS has_days
    FROM users u
    WHERE u.role = 'clinic_admin' AND u.approval_status = 'approved' AND COALESCE(u.email, '') <> ''
      AND u.accepting_patients IS NOT FALSE AND u.clinic_nudge_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM clinics c, jsonb_array_elements(CASE WHEN jsonb_typeof(c.schedule) = 'array' THEN c.schedule ELSE '[]'::jsonb END) d
        WHERE c.id IN (SELECT doctor_clinics(u.id)) AND (d->>'open')::boolean
          AND COALESCE(TRIM(c.address), '') <> ''
          AND (c.lat IS NOT NULL OR COALESCE(TRIM(c.city), '') <> '' OR COALESCE(c.pincode, '') <> ''))
    ORDER BY u.id`;
}

router.get('/clinic-nudge', async (_req: Request, res: Response) => {
  try {
    const rows = await clinicNudgeTargets();
    const [{ done }] = await sql`SELECT COUNT(*)::int AS done FROM users WHERE clinic_nudge_at IS NOT NULL`;
    res.json({ pending: rows.length, alreadyEmailed: done, sample: rows.slice(0, 8).map(r => r.name) });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post('/clinic-nudge', async (_req: Request, res: Response) => {
  try {
    const rows = await clinicNudgeTargets();
    let sent = 0;
    for (const r of rows) {
      // Mark first, so a second press (or two admins at once) never emails twice.
      const [mine] = await sql`UPDATE users SET clinic_nudge_at = NOW() WHERE id = ${r.id} AND clinic_nudge_at IS NULL RETURNING id`;
      if (!mine) continue;
      const missing = !r.has_address && !r.has_days ? 'an address and opening days' : !r.has_address ? 'an address' : !r.has_days ? 'opening days' : 'a city or map location';
      const link = `https://app.vyasaa.com/app/settings?tab=clinics${r.clinic_id ? `&edit=${encodeURIComponent(r.clinic_id as string)}` : ''}`;
      const m = clinicSetupNudgeEmail({ doctorName: r.name as string, link, missing });
      sendMail(r.email as string, m.subject, m.html);
      sent++;
      await new Promise(ok => setTimeout(ok, 150)); // gentle on the mail service
    }
    res.json({ sent });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Patients who asked "notify me" near this newly approved pharmacy / lab: tell them, once. */
async function tellWaitlist(partnerId: number, kind: 'pharmacy' | 'lab') {
  const rows = await sql`
    UPDATE service_waitlist w SET notified_at = NOW()
    FROM partners p, users u
    WHERE p.user_id = ${partnerId} AND u.id = w.account_id AND w.kind = ${kind} AND w.notified_at IS NULL
      AND (
        (w.lat IS NOT NULL AND p.lat IS NOT NULL AND 6371 * acos(LEAST(1, GREATEST(-1,
            cos(radians(w.lat)) * cos(radians(p.lat)) * cos(radians(p.lng) - radians(w.lng)) + sin(radians(w.lat)) * sin(radians(p.lat)))))
          <= GREATEST(COALESCE(p.radius_km, 0)::float8, 25))
        OR (COALESCE(w.city, '') <> '' AND LOWER(TRIM(w.city)) = LOWER(TRIM(COALESCE(p.city, ''))))
        OR (COALESCE(w.pincode, '') <> '' AND COALESCE(p.pincode, '') <> '' AND LEFT(w.pincode, 3) = LEFT(p.pincode, 3))
      )
    RETURNING u.email, u.name, p.name AS partner_name, p.city AS partner_city`;
  for (const r of rows) {
    if (!r.email) continue;
    const m = serviceNearYouEmail({ patientName: (r.name as string) || 'there', kind, partnerName: r.partner_name as string, city: (r.partner_city as string) || '' });
    sendMail(r.email as string, m.subject, m.html);
  }
}

// ─── Reject / suspend a user ──────────────────────────────────────────────────

router.post('/users/:id/reject', async (req: Request, res: Response) => {
  const reason = (typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '') || 'Registration could not be verified';
  const [u] = await sql`
    UPDATE users SET approval_status = 'rejected', rejection_reason = ${reason}, rejected_at = NOW()
    WHERE id = ${Number(req.params.id)}
    RETURNING name, email, role
  `;
  if (!u) { res.status(404).json({ error: 'User not found' }); return; }
  // The server tells them why — the same email whichever screen rejected them.
  if (u.email && req.body?.notify !== false) {
    const role = String(u.role);
    const mail = role === 'pharmacy' || role === 'lab'
      ? partnerRejectedEmail(String(u.name), role, reason)
      : rejectionEmail(escapeHtml(String(u.name).replace(/^\s*(dr\.?\s+)+/i, '')), escapeHtml(reason), new Date());
    sendMail(String(u.email), mail.subject, mail.html);
  }
  if (['pharmacy', 'lab'].includes(String(u.role))) void tellClinicDecision(Number(req.params.id), 'rejected', reason);
  res.json({ ok: true });
});

router.post('/users/:id/suspend', async (req: Request, res: Response) => {
  await sql`UPDATE users SET approval_status = 'suspended' WHERE id = ${req.params.id}`;
  setBlocked(Number(req.params.id), true);
  res.json({ ok: true });
});

// ─── Block / Unblock a user (superadmin) ─────────────────────────────────────
// Block = set 'suspended' (prevents login). Unblock = restore to 'approved'.
router.post('/users/:id/block', async (req: Request, res: Response) => {
  if (req.user!.role !== 'superadmin') { res.status(403).json({ error: 'Forbidden' }); return; }
  await sql`UPDATE users SET approval_status = 'suspended' WHERE id = ${req.params.id}`;
  setBlocked(Number(req.params.id), true);
  res.json({ ok: true, status: 'suspended' });
});

router.post('/users/:id/unblock', async (req: Request, res: Response) => {
  if (req.user!.role !== 'superadmin') { res.status(403).json({ error: 'Forbidden' }); return; }
  await sql`UPDATE users SET approval_status = 'approved' WHERE id = ${req.params.id}`;
  setBlocked(Number(req.params.id), false);
  res.json({ ok: true, status: 'approved' });
});

// ─── Analytics ───────────────────────────────────────────────────────────────

// ─── Clinical insights: what is diagnosed and prescribed, de-identified ─────

router.get('/clinical-insights', async (req: Request, res: Response) => {
  const days = Math.min(730, Math.max(7, Number(req.query.days) || 90));
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  // Test and demo accounts are left out so they do not skew the picture.
  const rows = await sql`
    SELECT v.created_at, v.doctor_id,
           v.data->>'diagnosis' AS diagnosis, v.data->>'icdCode' AS icd, v.data->'drugs' AS drugs,
           p.age, p.gender, COALESCE(NULLIF(c.state, ''), NULLIF(oc.state, '')) AS state
    FROM visits v
    LEFT JOIN patients p ON p.id = v.patient_id
    LEFT JOIN clinics c ON c.id = v.clinic_id
    LEFT JOIN LATERAL (SELECT state FROM clinics WHERE owner_id = v.doctor_id AND state <> '' LIMIT 1) oc ON true
    LEFT JOIN users u ON u.id = v.doctor_id
    WHERE v.created_at >= ${since}
      AND (u.email IS NULL OR (u.email NOT LIKE 'claude-%' AND u.email NOT LIKE '%@example.com'))
  `;
  res.json(buildInsights(rows as unknown as InsightRow[], days));
});

// ─── Data health: are all clinical records on the server and linked? ─────────
// Clinical records whose patient row is missing ("orphans") cannot be seen in
// any patient file. GET reports them; POST /data-health/repair recreates the
// missing patients (dry run unless {"apply": true}).

router.get('/data-health', async (_req: Request, res: Response) => {
  const [counts] = await sql`
    SELECT
      (SELECT COUNT(*) FROM visits)::int AS visits,
      (SELECT COUNT(*) FROM visits WHERE created_at > NOW() - INTERVAL '1 day')::int AS visits_24h,
      (SELECT COUNT(*) FROM visits WHERE created_at > NOW() - INTERVAL '7 days')::int AS visits_7d,
      (SELECT COUNT(*) FROM visits v WHERE NOT EXISTS (SELECT 1 FROM patients p WHERE p.id = v.patient_id))::int AS orphan_visits,
      (SELECT COUNT(*) FROM prescriptions r WHERE NOT EXISTS (SELECT 1 FROM patients p WHERE p.id = r.patient_id))::int AS orphan_prescriptions,
      (SELECT COUNT(*) FROM lab_orders l WHERE NOT EXISTS (SELECT 1 FROM patients p WHERE p.id = l.patient_id))::int AS orphan_labs,
      (SELECT COUNT(DISTINCT v.patient_id) FROM visits v WHERE NOT EXISTS (SELECT 1 FROM patients p WHERE p.id = v.patient_id))::int AS orphan_patients,
      (SELECT COUNT(*) FROM visits WHERE doctor_id IS NULL)::int AS visits_without_doctor,
      (SELECT COUNT(*) FROM visits WHERE jsonb_array_length(history) > 0)::int AS edited_visits
  `;
  const perDoctor = await sql`
    SELECT doctor_id, MAX(doctor_name) AS doctor_name, COUNT(*)::int AS visits,
           COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')::int AS visits_7d,
           MAX(created_at) AS last_visit_at,
           COUNT(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM patients p WHERE p.id = visits.patient_id))::int AS orphan_visits
    FROM visits GROUP BY doctor_id ORDER BY last_visit_at DESC NULLS LAST
  `;
  res.json({ ...counts, perDoctor });
});

router.post('/data-health/repair', async (req: Request, res: Response) => {
  const apply = req.body?.apply === true;
  // One row per missing patient, with the best name we can find: an
  // appointment for that patient, else a clearly-marked placeholder.
  const missing = await sql`
    SELECT o.patient_id, MIN(o.clinic_id) AS clinic_id, MIN(o.doctor_id) AS doctor_id, MIN(o.doctor_name) AS doctor_name,
           (SELECT a.patient_name FROM appointments a WHERE a.patient_id = o.patient_id ORDER BY a.created_at DESC LIMIT 1) AS appt_name,
           (SELECT a.patient_age FROM appointments a WHERE a.patient_id = o.patient_id ORDER BY a.created_at DESC LIMIT 1) AS appt_age
    FROM (
      SELECT patient_id, clinic_id, doctor_id, doctor_name FROM visits
      UNION ALL SELECT patient_id, clinic_id, doctor_id, doctor_name FROM prescriptions
      UNION ALL SELECT patient_id, clinic_id, doctor_id, NULL FROM lab_orders
    ) o
    WHERE o.patient_id IS NOT NULL AND o.patient_id <> ''
      AND NOT EXISTS (SELECT 1 FROM patients p WHERE p.id = o.patient_id)
    GROUP BY o.patient_id
  `;
  const plan = missing.map(m => ({
    patientId: m.patient_id as string,
    clinicId: m.clinic_id as string,
    name: (m.appt_name as string | null)?.trim() || `Restored patient ${String(m.patient_id).slice(-6)}`,
    fromAppointment: !!(m.appt_name as string | null)?.trim(),
    doctorId: m.doctor_id as number | null,
    doctorName: m.doctor_name as string | null,
    age: (m.appt_age as number | null) ?? null,
  }));
  if (apply) {
    for (const p of plan) {
      await sql`
        INSERT INTO patients (id, clinic_id, name, age, gender, mrn, status, priority, attending_doctor, attending_doctor_id)
        VALUES (${p.patientId}, ${p.clinicId}, ${maybeEncrypt(p.name)}, ${p.age}, 'M', ${await nextMrn(p.clinicId)}, 'OPD', 'Stable', ${p.doctorName}, ${p.doctorId})
        ON CONFLICT (id) DO NOTHING
      `;
    }
  }
  res.json({ applied: apply, count: plan.length, patients: plan });
});

router.get('/stats', async (_req: Request, res: Response) => {
  const [users] = await sql`
    SELECT COUNT(*) as total,
           SUM(CASE WHEN approval_status='approved' THEN 1 ELSE 0 END) as approved,
           SUM(CASE WHEN approval_status='pending'  THEN 1 ELSE 0 END) as pending,
           SUM(CASE WHEN approval_status='rejected' THEN 1 ELSE 0 END) as rejected,
           SUM(CASE WHEN role IN ('clinic_admin','doctor') THEN 1 ELSE 0 END) as doctors,
           SUM(CASE WHEN created_at > NOW() - INTERVAL '7 days' THEN 1 ELSE 0 END) as new_this_week
    FROM users WHERE role NOT IN ('superadmin', 'patient')`;
  const [patients] = await sql`SELECT COUNT(*) as total FROM patients WHERE deleted_at IS NULL`;
  const [visits] = await sql`SELECT COUNT(*) as total FROM visits`;
  const [bookings] = await sql`
    SELECT COUNT(*) as total,
           SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) as pending,
           SUM(CASE WHEN created_at > NOW() - INTERVAL '7 days' THEN 1 ELSE 0 END) as this_week
    FROM booking_requests`;
  const [logins] = await sql`
    SELECT COUNT(*) as total,
           SUM(CASE WHEN logged_in_at > NOW() - INTERVAL '24 hours' THEN 1 ELSE 0 END) as last_24h
    FROM login_sessions`;
  res.json({ users, patients, visits, bookings, logins });
});

// ─── Patient sign-ups (patient app accounts) ─────────────────────────────────
// How many patients are joining, per day (India time), what they go on to do,
// where they are, and the latest ones. Plain inline SQL (Neon can't nest sql``).
router.get('/patient-enrolment', async (req: Request, res: Response) => {
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  try {
    const [t] = await sql`
      SELECT
        COUNT(*)::int AS accounts,
        COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int AS today,
        COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')::int AS last7,
        COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS last30,
        COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '60 days' AND created_at <= NOW() - INTERVAL '30 days')::int AS prev30
      FROM users WHERE role = 'patient'`;
    const [pr] = await sql`
      SELECT COUNT(*)::int AS profiles, COUNT(*) FILTER (WHERE relation <> 'self')::int AS family
      FROM patient_profiles p JOIN users u ON u.id = p.account_id AND u.role = 'patient'`;
    const byDay = await sql`
      WITH d AS (SELECT generate_series((NOW() AT TIME ZONE 'Asia/Kolkata')::date - ${days - 1}::int, (NOW() AT TIME ZONE 'Asia/Kolkata')::date, '1 day')::date AS day)
      SELECT d.day::text AS day,
        (SELECT COUNT(*)::int FROM users u WHERE u.role = 'patient' AND (u.created_at AT TIME ZONE 'Asia/Kolkata')::date = d.day) AS joined
      FROM d ORDER BY d.day`;
    // What accounts went on to do (ever).
    const [act] = await sql`
      SELECT
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM booking_requests b WHERE b.account_id = u.id)
                            OR EXISTS (SELECT 1 FROM care_requests c WHERE c.account_id = u.id))::int AS booked,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM booking_requests b WHERE b.account_id = u.id AND b.status = 'confirmed'))::int AS confirmed,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM patient_links pl JOIN visits v ON v.patient_id = pl.patient_id
                                        WHERE pl.account_id = u.id AND v.voided_at IS NULL))::int AS prescribed,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM partner_orders o WHERE o.account_id = u.id))::int AS ordered
      FROM users u WHERE u.role = 'patient'`;
    const cities = await sql`
      SELECT INITCAP(LOWER(TRIM(city))) AS city, COUNT(*)::int AS n FROM users
      WHERE role = 'patient' AND COALESCE(TRIM(city), '') <> ''
      GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 8`;
    const [noCity] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE role = 'patient' AND COALESCE(TRIM(city), '') = ''`;
    const recent = await sql`
      SELECT u.id, u.name, u.city, u.created_at,
        (SELECT COUNT(*)::int FROM patient_profiles p WHERE p.account_id = u.id) AS profiles,
        (EXISTS (SELECT 1 FROM booking_requests b WHERE b.account_id = u.id) OR EXISTS (SELECT 1 FROM care_requests c WHERE c.account_id = u.id)) AS booked
      FROM users u WHERE u.role = 'patient' ORDER BY u.created_at DESC LIMIT 20`;
    res.json({
      days,
      totals: { ...t, profiles: pr.profiles, family: pr.family },
      byDay: byDay.map(r => ({ day: r.day, joined: r.joined })),
      activity: act,
      cities: cities.map(c => ({ city: c.city as string, count: c.n as number })), noCity: noCity.n,
      recent: recent.map(r => ({ id: r.id, name: r.name ?? '', city: r.city ?? '', joinedAt: r.created_at, profiles: r.profiles, booked: !!r.booked })),
    });
  } catch (e: any) {
    console.error('[patient-enrolment]', e);
    res.status(500).json({ error: 'Could not load patient sign-ups' });
  }
});

// ─── Audit log (superadmin) ───────────────────────────────────────────────────

router.get('/audit', async (req: Request, res: Response) => {
  const limit = Math.min(Number(req.query.limit ?? 100), 500);
  const offset = Number(req.query.offset ?? 0);
  const clinicId = req.query.clinic_id as string | undefined;
  const actorId = req.query.actor_id as string | undefined;

  const rows = clinicId
    ? await sql`
        SELECT * FROM audit_log
        WHERE clinic_id = ${clinicId}
        ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`
    : actorId
    ? await sql`
        SELECT * FROM audit_log
        WHERE actor_id = ${Number(actorId)}
        ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`
    : await sql`
        SELECT * FROM audit_log
        ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`;

  res.json(rows);
});

// ─── Per-doctor stats overview (all approved doctors) ────────────────────────

router.get('/doctors/overview', async (_req: Request, res: Response) => {
  const rows = await sql`
    SELECT
      u.id, u.name, u.email, u.specialty, u.degrees, u.phone,
      u.reg_number, u.license_number, u.city, u.state, u.profile_slug,
      u.approval_status, u.created_at, u.approved_at,
      u.clinic_id, u.consultation_fee, u.years_experience,
      COALESCE(u.show_in_directory, true) AS show_in_directory,
      c.name AS clinic_name,
      COALESCE(br.total_bookings,     0) AS total_bookings,
      COALESCE(br.confirmed_bookings, 0) AS confirmed_bookings,
      COALESCE(br.pending_bookings,   0) AS pending_bookings,
      COALESCE(v.total_visits,        0) AS total_visits,
      COALESCE(p.total_patients,      0) AS total_patients,
      COALESCE(ls.login_count,        0) AS login_count,
      ls.last_login
    FROM users u
    LEFT JOIN clinics c ON c.id = u.clinic_id
    LEFT JOIN (
      SELECT doctor_id,
        COUNT(*)                                                          AS total_bookings,
        SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END)            AS confirmed_bookings,
        SUM(CASE WHEN status = 'pending'   THEN 1 ELSE 0 END)            AS pending_bookings
      FROM booking_requests GROUP BY doctor_id
    ) br ON br.doctor_id = u.id
    LEFT JOIN LATERAL (
      SELECT COUNT(*) AS total_visits
      FROM visits
      WHERE doctor_id = u.id
         OR (doctor_id IS NULL AND LOWER(doctor_name) = LOWER(u.name))
    ) v ON true
    LEFT JOIN (
      SELECT attending_doctor_id, COUNT(DISTINCT id) AS total_patients
      FROM patients WHERE attending_doctor_id IS NOT NULL AND deleted_at IS NULL
      GROUP BY attending_doctor_id
    ) p ON p.attending_doctor_id = u.id
    LEFT JOIN (
      SELECT user_id, MAX(logged_in_at) AS last_login, COUNT(*) AS login_count
      FROM login_sessions GROUP BY user_id
    ) ls ON ls.user_id = u.id
    -- Solo profiles only. Clinic doctors (role 'doctor') belong to a clinic and
    -- are shown under the Clinics tab, not in solo Doctor/Solo-Profile stats.
    WHERE u.role = 'clinic_admin' AND u.approval_status = 'approved'
    ORDER BY total_bookings DESC, u.name
  `;
  res.json(rows);
});

// ─── Superadmin: toggle show_in_directory for a doctor ───────────────────────

router.patch('/doctors/:id/directory', async (req: Request, res: Response) => {
  if (req.user!.role !== 'superadmin') { res.status(403).json({ error: 'Forbidden' }); return; }
  const { show } = req.body as { show: boolean };
  await sql`UPDATE users SET show_in_directory = ${show} WHERE id = ${req.params.id}`;
  res.json({ ok: true, show });
});

// ─── Login funnel analytics ──────────────────────────────────────────────────

router.get('/funnel', async (_req: Request, res: Response) => {
  const [events, logins] = await Promise.all([
    sql`
      SELECT event_type, COUNT(*) AS count
      FROM page_events
      WHERE created_at > NOW() - INTERVAL '30 days'
      GROUP BY event_type
      ORDER BY count DESC
    `,
    sql`SELECT COUNT(*) AS count FROM login_sessions WHERE logged_in_at > NOW() - INTERVAL '30 days'`,
  ]);
  res.json({ events, successful_logins: Number(logins[0]?.count ?? 0) });
});

router.get('/login-attempts', async (_req: Request, res: Response) => {
  const rows = await sql`
    SELECT
      metadata->>'email' AS email,
      metadata->>'method' AS method,
      metadata->>'status' AS status,
      created_at
    FROM page_events
    WHERE event_type = 'login_attempt'
      AND metadata->>'email' IS NOT NULL
    ORDER BY created_at DESC
    LIMIT 100
  `;
  res.json(rows);
});

router.get('/failed-logins', async (_req: Request, res: Response) => {
  const rows = await sql`
    SELECT
      metadata->>'email' AS email,
      metadata->>'method' AS method,
      metadata->>'reason' AS reason,
      created_at
    FROM page_events
    WHERE event_type = 'login_failed'
      AND metadata->>'email' IS NOT NULL
    ORDER BY created_at DESC
    LIMIT 100
  `;
  res.json(rows);
});

// ─── Recent logins with geo ──────────────────────────────────────────────────

router.get('/recent-logins', async (_req: Request, res: Response) => {
  const rows = await sql`
    SELECT
      u.id, u.name, u.email, u.specialty, u.city, u.state,
      ls.logged_in_at, ls.ip_address, ls.location_label, ls.lat, ls.lng, ls.user_agent
    FROM login_sessions ls
    JOIN users u ON u.id = ls.user_id
    ORDER BY ls.logged_in_at DESC
    LIMIT 100
  `;
  res.json(rows);
});

router.get('/geo-summary', async (_req: Request, res: Response) => {
  const byCityState = await sql`
    SELECT
      COALESCE(NULLIF(ls.location_label, ''), NULLIF(u.city, ''), 'Unknown') AS location,
      COALESCE(NULLIF(u.state, ''), NULLIF(u.reg_state, '')) AS state,
      COUNT(*) AS login_count,
      COUNT(DISTINCT u.id) AS unique_doctors
    FROM login_sessions ls
    JOIN users u ON u.id = ls.user_id
    WHERE u.role IN ('clinic_admin', 'doctor')
    GROUP BY
      COALESCE(NULLIF(ls.location_label, ''), NULLIF(u.city, ''), 'Unknown'),
      COALESCE(NULLIF(u.state, ''), NULLIF(u.reg_state, ''))
    ORDER BY login_count DESC
    LIMIT 20
  `;
  res.json(byCityState);
});

// State-first geography: accurate distinct-doctor count per state, with the
// cities/locations inside each state nested underneath. Powers the grouped
// Geography view in the SuperAdmin panel. Same join semantics as /geo-summary
// so the totals reconcile — just aggregated by state with nested locations.
router.get('/geo-by-state', async (_req: Request, res: Response) => {
  // Only count actual doctors (solo `clinic_admin` + clinic `doctor`), not staff
  // or superadmins who also log in. State resolves from the optional "State of
  // Practice" (u.state) and falls back to the REQUIRED "State of Registration"
  // (u.reg_state) — so doctors who skipped practice-state still land in a state
  // instead of "Unknown". NULLIF guards against empty-string values.
  const states = await sql`
    SELECT
      COALESCE(NULLIF(u.state, ''), NULLIF(u.reg_state, ''), 'Unknown') AS state,
      COUNT(*) AS login_count,
      COUNT(DISTINCT u.id) AS doctors
    FROM login_sessions ls
    JOIN users u ON u.id = ls.user_id
    WHERE u.role IN ('clinic_admin', 'doctor')
    GROUP BY COALESCE(NULLIF(u.state, ''), NULLIF(u.reg_state, ''), 'Unknown')
    ORDER BY doctors DESC, login_count DESC
  `;

  // Per-location breakdown, tagged with its state so we can nest them.
  const locations = await sql`
    SELECT
      COALESCE(NULLIF(u.state, ''), NULLIF(u.reg_state, ''), 'Unknown') AS state,
      COALESCE(NULLIF(ls.location_label, ''), NULLIF(u.city, ''), NULLIF(u.state, ''), NULLIF(u.reg_state, ''), 'Unknown') AS location,
      COUNT(*) AS login_count,
      COUNT(DISTINCT u.id) AS unique_doctors
    FROM login_sessions ls
    JOIN users u ON u.id = ls.user_id
    WHERE u.role IN ('clinic_admin', 'doctor')
    GROUP BY
      COALESCE(NULLIF(u.state, ''), NULLIF(u.reg_state, ''), 'Unknown'),
      COALESCE(NULLIF(ls.location_label, ''), NULLIF(u.city, ''), NULLIF(u.state, ''), NULLIF(u.reg_state, ''), 'Unknown')
    ORDER BY COUNT(*) DESC
  `;

  const byState = states.map(s => ({
    state: s.state as string,
    login_count: Number(s.login_count),
    doctors: Number(s.doctors),
    locations: locations
      .filter(l => l.state === s.state)
      .map(l => ({
        location: l.location as string,
        login_count: Number(l.login_count),
        unique_doctors: Number(l.unique_doctors),
      })),
  }));

  res.json(byState);
});

// ─── Email logs ──────────────────────────────────────────────────────────────

router.post('/email-logs', async (req: Request, res: Response) => {
  const { recipient_id, recipient_email, recipient_name, template_name, subject } = req.body;
  if (!recipient_email || !recipient_name || !template_name || !subject) {
    res.status(400).json({ error: 'Missing required fields' });
    return;
  }
  await sql`
    INSERT INTO email_logs (sent_by, recipient_id, recipient_email, recipient_name, template_name, subject)
    VALUES (${req.user!.userId}, ${recipient_id ?? null}, ${recipient_email}, ${recipient_name}, ${template_name}, ${subject})
  `;
  res.json({ ok: true });
});

// The list below is capped at 500 rows, so its length is not a count. Once
// more than 500 emails had been sent the panel's "emails sent" badge froze at
// 500 and looked as though sending had stopped. Report the real total here.
router.get('/email-logs/count', async (_req: Request, res: Response) => {
  const [r] = await sql`SELECT COUNT(*)::int AS total FROM email_logs`;
  res.json({ total: r?.total ?? 0 });
});

router.get('/email-logs', async (_req: Request, res: Response) => {
  const rows = await sql`
    SELECT id, recipient_id, recipient_email, recipient_name, template_name, subject, sent_at
    FROM email_logs
    ORDER BY sent_at DESC
    LIMIT 500
  `;
  res.json(rows);
});

// ─── Custom email templates (server-persisted, superadmin only) ──────────────

router.get('/email-templates', async (_req: Request, res: Response) => {
  const rows = await sql`
    SELECT id, name, subject, body, updated_at
    FROM email_templates
    ORDER BY updated_at DESC
  `;
  res.json(rows);
});

// Upsert by id — used for both create and edit from the SuperAdmin templates tab
router.post('/email-templates', async (req: Request, res: Response) => {
  const { id, name, subject, body } = req.body as { id?: string; name?: string; subject?: string; body?: string };
  if (!id || !name?.trim() || !subject?.trim() || !body?.trim()) {
    res.status(400).json({ error: 'id, name, subject and body are required' });
    return;
  }
  await sql`
    INSERT INTO email_templates (id, name, subject, body, created_by, updated_at)
    VALUES (${id}, ${name.trim()}, ${subject}, ${body}, ${req.user!.userId}, NOW())
    ON CONFLICT (id) DO UPDATE
      SET name = EXCLUDED.name, subject = EXCLUDED.subject, body = EXCLUDED.body, updated_at = NOW()
  `;
  res.json({ ok: true, id });
});

router.delete('/email-templates/:id', async (req: Request, res: Response) => {
  await sql`DELETE FROM email_templates WHERE id = ${req.params.id}`;
  res.json({ ok: true });
});

// ─── Superadmin: clinics overview (grouped staff per clinic) ─────────────────
// Read-only. Fully wrapped in try/catch so a query issue returns [] instead of
// ever crashing the panel. Groups org members + pending invitees under each clinic.
router.get('/clinics-overview', async (req: Request, res: Response) => {
  if (req.user!.role !== 'superadmin') { res.status(403).json({ error: 'Forbidden' }); return; }
  try {
    const orgs = await sql`
      SELECT o.id, o.name AS org_name, o.type, o.city, o.created_at,
             u.id AS owner_id, u.name AS owner_name, u.email AS owner_email,
             u.specialty AS owner_specialty, u.approval_status AS owner_status
      FROM organizations o
      LEFT JOIN users u ON u.id = o.owner_id
      ORDER BY o.created_at DESC
    `;
    if (!orgs.length) { res.json([]); return; }

    const orgIds = orgs.map((o: any) => o.id as string);
    const ownerIds = orgs.map((o: any) => o.owner_id).filter((x: any) => x != null);

    const members = await sql`
      SELECT om.org_id, om.role AS member_role,
             u.id, u.name, u.email, u.specialty, u.role AS user_role, u.approval_status,
             COALESCE(ls.login_count, 0)::int AS login_count, ls.last_login
      FROM org_members om
      JOIN users u ON u.id = om.user_id
      LEFT JOIN (
        SELECT user_id, MAX(logged_in_at) AS last_login, COUNT(*) AS login_count
        FROM login_sessions GROUP BY user_id
      ) ls ON ls.user_id = u.id
      WHERE om.org_id = ANY(${orgIds}::text[])
    `;

    // Pending invitees linked to a clinic owner but not yet in org_members
    const invited = ownerIds.length ? await sql`
      SELECT u.id, u.name, u.email, u.specialty, u.role AS member_role, u.role AS user_role,
             u.approval_status, u.invited_by_user_id AS owner_id,
             COALESCE(ls.login_count, 0)::int AS login_count, ls.last_login
      FROM users u
      LEFT JOIN (
        SELECT user_id, MAX(logged_in_at) AS last_login, COUNT(*) AS login_count
        FROM login_sessions GROUP BY user_id
      ) ls ON ls.user_id = u.id
      WHERE u.invited_by_user_id = ANY(${ownerIds}::int[])
        AND u.role IN ('doctor','nurse','pharmacist','labtech','lab_technician')
    ` : [];

    const result = orgs.map((o: any) => {
      const mem = members.filter((m: any) => m.org_id === o.id);
      const memIds = new Set(mem.map((m: any) => m.id));
      const pend = invited.filter((iv: any) => iv.owner_id === o.owner_id && !memIds.has(iv.id));
      const all = [...mem, ...pend];
      const counts: Record<string, number> = {};
      for (const m of all) {
        const r = String(m.member_role || m.user_role || 'other').toLowerCase();
        counts[r] = (counts[r] || 0) + 1;
      }
      return { ...o, members: all, counts, staff_total: all.length };
    });
    res.json(result);
  } catch (e) {
    console.error('[clinics-overview]', e);
    res.json([]);
  }
});

// ─── Clinic-scoped audit log (doctor sees their own clinic's log) ─────────────

export async function getClinicAuditLog(req: Request, res: Response) {
  const clinicId = req.user!.clinicId;
  const limit = Math.min(Number(req.query.limit ?? 50), 200);
  const offset = Number(req.query.offset ?? 0);

  const rows = await sql`
    SELECT id, actor_name, actor_role, action, resource_type, resource_id, details, ip_address, created_at
    FROM audit_log
    WHERE clinic_id = ${clinicId}
    ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}
  `;
  res.json(rows);
}

// ═══════════════════════════════════════════════════════════════════════════
//  PRODUCT ANALYTICS — how users actually use the product (page_events based)
//  All endpoints are defensive: any failure returns an empty shape, never 500,
//  so the admin dashboard always renders.
// ═══════════════════════════════════════════════════════════════════════════

// Live pulse — who's active right now + last-hour throughput.
router.get('/analytics/live', async (_req: Request, res: Response) => {
  try {
    const [now] = await sql`
      SELECT
        COUNT(DISTINCT user_id) FILTER (WHERE created_at > NOW() - INTERVAL '5 minutes')  AS online_5m,
        COUNT(DISTINCT user_id) FILTER (WHERE created_at > NOW() - INTERVAL '30 minutes') AS online_30m,
        COUNT(*)               FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')       AS events_1h,
        COUNT(*)               FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')     AS events_24h
      FROM page_events`;
    const online = await sql`
      SELECT user_id, MAX(user_name) AS user_name, MAX(role) AS role,
             MAX(created_at) AS last_seen, COUNT(*) AS events
      FROM page_events
      WHERE user_id IS NOT NULL AND created_at > NOW() - INTERVAL '30 minutes'
      GROUP BY user_id ORDER BY last_seen DESC LIMIT 50`;
    const recent = await sql`
      SELECT event_type, user_name, role, path, metadata, created_at
      FROM page_events ORDER BY created_at DESC LIMIT 40`;
    res.json({ now: now ?? {}, online, recent });
  } catch (e) { console.error('[analytics/live]', e); res.json({ now: {}, online: [], recent: [] }); }
});

// Engagement — DAU/WAU/MAU, stickiness, 30-day active-user trend, new vs returning.
router.get('/analytics/engagement', async (_req: Request, res: Response) => {
  try {
    const [active] = await sql`
      SELECT
        COUNT(DISTINCT user_id) FILTER (WHERE created_at > NOW() - INTERVAL '1 day')   AS dau,
        COUNT(DISTINCT user_id) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')  AS wau,
        COUNT(DISTINCT user_id) FILTER (WHERE created_at > NOW() - INTERVAL '30 days') AS mau
      FROM page_events WHERE user_id IS NOT NULL`;
    const trend = await sql`
      SELECT to_char(d, 'YYYY-MM-DD') AS day,
             COALESCE(c.active, 0)::int AS active_users,
             COALESCE(c.events, 0)::int AS events
      FROM generate_series(CURRENT_DATE - INTERVAL '29 days', CURRENT_DATE, INTERVAL '1 day') d
      LEFT JOIN (
        SELECT date_trunc('day', created_at) AS day,
               COUNT(DISTINCT user_id) AS active, COUNT(*) AS events
        FROM page_events WHERE created_at > NOW() - INTERVAL '30 days'
        GROUP BY 1
      ) c ON c.day = d
      ORDER BY d`;
    const dau = Number(active?.dau ?? 0), mau = Number(active?.mau ?? 0);
    res.json({ ...active, stickiness: mau ? Math.round((dau / mau) * 100) : 0, trend });
  } catch (e) { console.error('[analytics/engagement]', e); res.json({ dau: 0, wau: 0, mau: 0, stickiness: 0, trend: [] }); }
});

// Feature usage — which features get used, over 1d / 7d / 30d.
router.get('/analytics/features', async (_req: Request, res: Response) => {
  try {
    const rows = await sql`
      SELECT event_type,
             COUNT(*)                                                          AS total,
             COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 day')     AS d1,
             COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')    AS d7,
             COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')   AS d30,
             COUNT(DISTINCT user_id)                                           AS users,
             COUNT(DISTINCT user_id) FILTER (WHERE created_at > NOW() - INTERVAL '1 day')   AS users_d1,
             COUNT(DISTINCT user_id) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')  AS users_d7,
             COUNT(DISTINCT user_id) FILTER (WHERE created_at > NOW() - INTERVAL '30 days') AS users_d30
      FROM page_events
      GROUP BY event_type ORDER BY d30 DESC, total DESC LIMIT 80`;
    res.json(rows);
  } catch (e) { console.error('[analytics/features]', e); res.json([]); }
});

// Per-user usage leaderboard — last seen, activity, sessions, favourite feature.
router.get('/analytics/users', async (_req: Request, res: Response) => {
  try {
    const rows = await sql`
      SELECT pe.user_id, MAX(pe.user_name) AS user_name, MAX(pe.role) AS role, MAX(pe.clinic_id) AS clinic_id,
             MAX(pe.created_at) AS last_seen,
             COUNT(*)                                                       AS events_total,
             COUNT(*) FILTER (WHERE pe.created_at > NOW() - INTERVAL '7 days')  AS events_7d,
             COUNT(DISTINCT pe.session_id)                                  AS sessions,
             COUNT(DISTINCT date_trunc('day', pe.created_at))               AS active_days,
             COUNT(*) FILTER (WHERE pe.event_type = 'error')                AS errors,
             (SELECT event_type FROM page_events p2
              WHERE p2.user_id = pe.user_id AND p2.event_type NOT IN ('page_view','error')
              GROUP BY event_type ORDER BY COUNT(*) DESC LIMIT 1)           AS top_feature
      FROM page_events pe
      WHERE pe.user_id IS NOT NULL
      GROUP BY pe.user_id ORDER BY last_seen DESC LIMIT 200`;
    res.json(rows);
  } catch (e) { console.error('[analytics/users]', e); res.json([]); }
});

// One user's full activity timeline — to debug a specific doctor's issue.
router.get('/analytics/user/:id', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const [summary] = await sql`
      SELECT MAX(user_name) AS user_name, MAX(role) AS role, MAX(clinic_id) AS clinic_id,
             MIN(created_at) AS first_seen, MAX(created_at) AS last_seen,
             COUNT(*) AS events_total, COUNT(DISTINCT session_id) AS sessions,
             COUNT(DISTINCT date_trunc('day', created_at)) AS active_days,
             COUNT(*) FILTER (WHERE event_type = 'error') AS errors
      FROM page_events WHERE user_id = ${id}`;
    const features = await sql`
      SELECT event_type, COUNT(*) AS count FROM page_events
      WHERE user_id = ${id} GROUP BY event_type ORDER BY count DESC LIMIT 40`;
    const timeline = await sql`
      SELECT event_type, path, metadata, user_agent, created_at FROM page_events
      WHERE user_id = ${id} ORDER BY created_at DESC LIMIT 200`;
    const sessions = await sql`
      SELECT logged_in_at, ip_address, user_agent, location_label
      FROM login_sessions WHERE user_id = ${id} ORDER BY logged_in_at DESC LIMIT 20`;
    res.json({ summary: summary ?? {}, features, timeline, sessions });
  } catch (e) { console.error('[analytics/user]', e); res.json({ summary: {}, features: [], timeline: [], sessions: [] }); }
});

// Errors / user issues — recent errors grouped by message, plus latest occurrences.
router.get('/analytics/errors', async (_req: Request, res: Response) => {
  try {
    const grouped = await sql`
      SELECT COALESCE(metadata->>'message', 'Unknown error') AS message,
             COUNT(*) AS count, COUNT(DISTINCT user_id) AS users,
             MAX(created_at) AS last_seen
      FROM page_events WHERE event_type = 'error'
      GROUP BY 1 ORDER BY count DESC LIMIT 50`;
    const recent = await sql`
      SELECT user_id, user_name, role, path, metadata, user_agent, created_at
      FROM page_events WHERE event_type = 'error' ORDER BY created_at DESC LIMIT 80`;
    res.json({ grouped, recent });
  } catch (e) { console.error('[analytics/errors]', e); res.json({ grouped: [], recent: [] }); }
});

// Device / browser / OS mix — from user_agent.
router.get('/analytics/devices', async (_req: Request, res: Response) => {
  try {
    const browsers = await sql`
      SELECT CASE
        WHEN user_agent ILIKE '%Edg/%'    THEN 'Edge'
        WHEN user_agent ILIKE '%Chrome/%' THEN 'Chrome'
        WHEN user_agent ILIKE '%Firefox/%'THEN 'Firefox'
        WHEN user_agent ILIKE '%Safari/%' THEN 'Safari'
        ELSE 'Other' END AS browser, COUNT(DISTINCT user_id) AS users, COUNT(*) AS events
      FROM page_events WHERE user_agent IS NOT NULL AND created_at > NOW() - INTERVAL '30 days'
      GROUP BY 1 ORDER BY events DESC`;
    const os = await sql`
      SELECT CASE
        WHEN user_agent ILIKE '%Android%'           THEN 'Android'
        WHEN user_agent ILIKE '%iPhone%' OR user_agent ILIKE '%iPad%' THEN 'iOS'
        WHEN user_agent ILIKE '%Windows%'           THEN 'Windows'
        WHEN user_agent ILIKE '%Mac OS%'            THEN 'macOS'
        WHEN user_agent ILIKE '%Linux%'             THEN 'Linux'
        ELSE 'Other' END AS os, COUNT(DISTINCT user_id) AS users, COUNT(*) AS events
      FROM page_events WHERE user_agent IS NOT NULL AND created_at > NOW() - INTERVAL '30 days'
      GROUP BY 1 ORDER BY events DESC`;
    const device = await sql`
      SELECT CASE WHEN user_agent ILIKE '%Mobi%' OR user_agent ILIKE '%Android%' THEN 'Mobile'
                  ELSE 'Desktop' END AS device, COUNT(DISTINCT user_id) AS users, COUNT(*) AS events
      FROM page_events WHERE user_agent IS NOT NULL AND created_at > NOW() - INTERVAL '30 days'
      GROUP BY 1 ORDER BY events DESC`;
    res.json({ browsers, os, device });
  } catch (e) { console.error('[analytics/devices]', e); res.json({ browsers: [], os: [], device: [] }); }
});

// Growth funnel — signup → approved → activated (first consult).
router.get('/analytics/growth-funnel', async (_req: Request, res: Response) => {
  try {
    const [u] = await sql`
      SELECT
        COUNT(*)                                                          AS signups,
        COUNT(*) FILTER (WHERE approval_status = 'approved')              AS approved,
        COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')    AS signups_7d,
        COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')   AS signups_30d
      FROM users WHERE role NOT IN ('superadmin', 'patient')`;
    const [activated] = await sql`
      SELECT COUNT(DISTINCT doctor_id) AS activated FROM visits`;
    const signupTrend = await sql`
      SELECT to_char(d, 'YYYY-MM-DD') AS day, COALESCE(c.n, 0)::int AS signups
      FROM generate_series(CURRENT_DATE - INTERVAL '29 days', CURRENT_DATE, INTERVAL '1 day') d
      LEFT JOIN (
        SELECT date_trunc('day', created_at) AS day, COUNT(*) AS n
        FROM users WHERE role NOT IN ('superadmin', 'patient') AND created_at > NOW() - INTERVAL '30 days'
        GROUP BY 1
      ) c ON c.day = d ORDER BY d`;
    res.json({ ...u, activated: Number(activated?.activated ?? 0), signupTrend });
  } catch (e) { console.error('[analytics/growth-funnel]', e); res.json({ signups: 0, approved: 0, activated: 0, signupTrend: [] }); }
});

// ─── User feedback (superadmin) ──────────────────────────────────────────────
router.get('/feedback', async (req: Request, res: Response) => {
  try {
    const status = req.query.status as string | undefined;
    const rows = status
      ? await sql`SELECT * FROM feedback WHERE status = ${status} ORDER BY created_at DESC LIMIT 300`
      : await sql`SELECT * FROM feedback ORDER BY created_at DESC LIMIT 300`;
    res.json(rows);
  } catch (e) { console.error('[admin/feedback]', e); res.json([]); }
});

router.patch('/feedback/:id', async (req: Request, res: Response) => {
  try {
    const status = (req.body?.status as string) === 'resolved' ? 'resolved' : 'open';
    const [row] = await sql`
      UPDATE feedback
      SET status = ${status},
          resolved_at = ${status === 'resolved' ? new Date() : null}
      WHERE id = ${Number(req.params.id)}
      RETURNING id, status, resolved_at
    `;
    if (!row) { res.status(404).json({ error: 'Not found' }); return; }
    res.json(row);
  } catch (e: any) { console.error('[admin/feedback patch]', e); res.status(500).json({ error: e.message }); }
});

// ─── Partner applications (superadmin only) ────────────────────────────────
router.get('/partner-applications', async (req: Request, res: Response) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const type = typeof req.query.type === 'string' ? req.query.type : '';
    const validStatuses = ['new', 'reviewing', 'approved', 'rejected'];
    const validTypes = ['lab', 'pharmacy'];
    if (status && !validStatuses.includes(status)) { res.status(400).json({ error: 'Invalid status.' }); return; }
    if (type && !validTypes.includes(type)) { res.status(400).json({ error: 'Invalid partner type.' }); return; }

    const rows = await sql`
      SELECT p.*, u.name AS reviewed_by_name
      FROM partner_applications p
      LEFT JOIN users u ON u.id = p.reviewed_by
      WHERE (${status || null}::text IS NULL OR p.status = ${status || null})
        AND (${type || null}::text IS NULL OR p.partner_type = ${type || null})
      ORDER BY CASE p.status WHEN 'new' THEN 0 WHEN 'reviewing' THEN 1 ELSE 2 END, p.created_at DESC
      LIMIT 500
    `;
    res.json(rows);
  } catch (e: any) {
    console.error('[admin/partner-applications]', e);
    res.status(500).json({ error: e.message });
  }
});

router.patch('/partner-applications/:id', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const status = String(req.body?.status ?? '');
    const reviewerNote = String(req.body?.reviewerNote ?? '').trim();
    if (!Number.isInteger(id) || id < 1) { res.status(400).json({ error: 'Invalid application.' }); return; }
    if (!['new', 'reviewing', 'approved', 'rejected'].includes(status) || reviewerNote.length > 3000) {
      res.status(400).json({ error: 'Invalid application update.' }); return;
    }
    const [row] = await sql`
      UPDATE partner_applications
      SET status = ${status}, reviewer_note = ${reviewerNote}, reviewed_by = ${req.user!.userId}, reviewed_at = NOW()
      WHERE id = ${id}
      RETURNING *
    `;
    if (!row) { res.status(404).json({ error: 'Not found' }); return; }
    res.json(row);
  } catch (e: any) {
    console.error('[admin/partner-applications patch]', e);
    res.status(500).json({ error: e.message });
  }
});

export default router;
