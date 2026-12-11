import { Router, Request, Response } from 'express';
import { createHash } from 'crypto';
import sql from '../db';
import { requireAuth, PORTAL_ROLES } from '../middleware/auth';
import { cleanCode, ensureRefCode } from '../lib/referrals';
import { publicClinics } from '../lib/clinicInfo';
import { colleagueInviteEmail, sendReplyableMail } from '../lib/mailer';

// ─── Invite & Recommend ──────────────────────────────────────────────────────
const APP = 'https://app.vyasaa.com';
const EMAIL_CAP = 20;
const emailOk = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
const DOCTOR_ROLES = ['doctor', 'clinic_admin'];

/** Your own code, links, and who joined through you. Every signed-in user. */
export const invites = Router();
invites.use(requireAuth);

invites.get('/me', async (req: Request, res: Response) => {
  const me = req.user!.userId;
  try {
    const code = await ensureRefCode(me);
    const [u] = await sql`SELECT name, role, degrees, specialty, city, profile_slug, public_profile_enabled, approval_status FROM users WHERE id = ${me}`;
    const [{ opens }] = await sql`SELECT COALESCE(SUM(opens), 0)::int AS opens FROM referral_opens WHERE user_id = ${me}`;
    const joined = await sql`
      SELECT u.id, u.name, u.role, u.approval_status, u.created_at, u.referred_source,
             (EXISTS (SELECT 1 FROM booking_requests b WHERE b.account_id = u.id)
              OR EXISTS (SELECT 1 FROM care_requests c WHERE c.account_id = u.id)) AS booked
      FROM users u WHERE u.referred_by = ${me} ORDER BY u.created_at DESC`;
    const patients = joined.filter(j => j.role === 'patient');
    const pros = joined.filter(j => j.role !== 'patient');
    const portal = PORTAL_ROLES.includes(String(u.role));
    let emailsLeft = 0;
    if (!portal) {
      const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM referral_emails WHERE user_id = ${me} AND sent_at > NOW() - INTERVAL '1 day'`;
      emailsLeft = Math.max(0, EMAIL_CAP - n);
    }
    res.json({
      code,
      joinUrl: `${APP}/r/${code}`,
      bookingUrl: DOCTOR_ROLES.includes(String(u.role)) && u.profile_slug && u.public_profile_enabled !== false && u.approval_status === 'approved'
        ? `https://vyasaa.com/dr/${u.profile_slug}` : '',
      stats: {
        opens,
        joined: joined.length,
        patientsJoined: patients.length,
        patientsBooked: patients.filter(p => p.booked).length,
        patientsFromPrescriptions: patients.filter(p => p.referred_source === 'rx').length,
        colleaguesJoined: pros.length,
        colleaguesApproved: pros.filter(p => p.approval_status === 'approved').length,
      },
      // Patients who joined are never named — joining a health app can be private.
      colleagues: pros.map(p => ({ name: p.name ?? '', role: p.role, status: p.approval_status, joinedAt: p.created_at })),
      // For the ready-made messages: "Dr X (MBBS, MD · Family Medicine)".
      me: { name: u.name ?? '', degrees: u.degrees ?? '', specialty: u.specialty ?? '', city: u.city ?? '' },
      // Where patients can find them — goes into the "book me" message.
      clinics: DOCTOR_ROLES.includes(String(u.role)) ? await publicClinics(me).catch(() => []) : [],
      canEmail: !portal,
      emailsLeft,
    });
  } catch (e) { console.error('[invites me]', e); res.status(500).json({ error: 'Could not load your invites' }); }
});

/** For the doctor's dashboard: how many of their patients use Vyasa, and what Vyasa brought them. */
invites.get('/practice', async (req: Request, res: Response) => {
  const me = req.user!.userId;
  if (!DOCTOR_ROLES.includes(req.user!.role)) { res.status(403).json({ error: 'For doctors' }); return; }
  try {
    const [r] = await sql`
      SELECT
        (SELECT COUNT(DISTINCT v.patient_id)::int FROM visits v WHERE v.doctor_id = ${me} AND v.voided_at IS NULL) AS patients_seen,
        (SELECT COUNT(DISTINCT pl.patient_id)::int FROM patient_links pl
           WHERE pl.patient_id IN (SELECT v.patient_id FROM visits v WHERE v.doctor_id = ${me} AND v.voided_at IS NULL)) AS patients_on_vyasa,
        (SELECT COUNT(*)::int FROM users u WHERE u.referred_by = ${me} AND u.role = 'patient' AND u.referred_source = 'rx') AS from_prescriptions,
        (SELECT COUNT(*)::int FROM users u WHERE u.referred_by = ${me} AND u.role = 'patient') AS patients_invited,
        (SELECT COUNT(*)::int FROM booking_requests b WHERE b.doctor_id = ${me} AND b.created_at > NOW() - INTERVAL '30 days') AS booked_online_30d,
        (SELECT COUNT(*)::int FROM care_requests c WHERE c.accepted_by = ${me} AND c.created_at > NOW() - INTERVAL '30 days') AS accepted_requests_30d,
        (SELECT COUNT(*)::int FROM followup_reminders f WHERE f.doctor_id = ${me} AND f.sent_at > NOW() - INTERVAL '30 days') AS reminders_30d`;
    res.json({
      patientsSeen: r.patients_seen, patientsOnVyasa: r.patients_on_vyasa, fromPrescriptions: r.from_prescriptions,
      patientsInvited: r.patients_invited, bookedOnline30d: r.booked_online_30d + r.accepted_requests_30d, reminders30d: r.reminders_30d,
    });
  } catch (e) { console.error('[invites practice]', e); res.status(500).json({ error: 'Could not load' }); }
});

/** Vyasa emails one colleague an invitation from you (doctors and clinic teams). */
invites.post('/email', async (req: Request, res: Response) => {
  const me = req.user!.userId;
  if (PORTAL_ROLES.includes(req.user!.role)) { res.status(403).json({ error: 'Share your link instead' }); return; }
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 160) : '';
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 400) : '';
  if (!emailOk(email)) { res.status(400).json({ error: 'Enter a valid email address' }); return; }
  try {
    const [u] = await sql`SELECT name, email, specialty, role FROM users WHERE id = ${me}`;
    if (String(u.email).toLowerCase() === email) { res.status(400).json({ error: "That's your own email" }); return; }
    const [already] = await sql`SELECT 1 FROM users WHERE lower(email) = ${email}`;
    if (already) { res.status(409).json({ error: 'They are already on Vyasa' }); return; }
    const [{ today }] = await sql`SELECT COUNT(*)::int AS today FROM referral_emails WHERE user_id = ${me} AND sent_at > NOW() - INTERVAL '1 day'`;
    if (today >= EMAIL_CAP) { res.status(429).json({ error: `You can send ${EMAIL_CAP} invites a day — share your link for more` }); return; }
    const [recent] = await sql`SELECT 1 FROM referral_emails WHERE lower(email) = ${email} AND sent_at > NOW() - INTERVAL '30 days'`;
    if (recent) { res.status(409).json({ error: 'They were invited recently — try WhatsApp instead' }); return; }

    const code = await ensureRefCode(me);
    const name = String(u.name ?? '');
    const inviter = DOCTOR_ROLES.includes(String(u.role)) && !/^\s*dr\b/i.test(name) ? `Dr ${name}` : name;
    const m = colleagueInviteEmail({ inviter, specialty: String(u.specialty ?? ''), note, link: `${APP}/r/${code}` });
    // Replies go to the doctor who invited them.
    await sendReplyableMail(email, m.subject, m.html, String(u.email));
    await sql`INSERT INTO referral_emails (user_id, email) VALUES (${me}, ${email})`;
    res.status(201).json({ ok: true, emailsLeft: EMAIL_CAP - today - 1 });
  } catch (e) {
    console.error('[invites email]', e);
    res.status(502).json({ error: 'The invite could not be sent — share your link instead' });
  }
});

/** Who invited you — for the page an invite link opens. No sign-in. */
export const invitePublic = Router();

invitePublic.get('/:code', async (req: Request, res: Response) => {
  const code = cleanCode(req.params.code);
  try {
    const [u] = code.length >= 4 ? await sql`
      SELECT u.name, u.role, u.specialty, u.degrees, u.city, u.profile_photo_url, u.profile_slug, u.public_profile_enabled, u.approval_status,
             p.name AS business
      FROM users u LEFT JOIN partners p ON p.user_id = u.id
      WHERE u.ref_code = ${code} AND u.approval_status NOT IN ('rejected', 'suspended')` : [];
    if (!u) { res.status(404).json({ error: 'This invite link is not valid' }); return; }
    const role = String(u.role);
    const doctor = DOCTOR_ROLES.includes(role);
    const name = String(u.name ?? '');
    const shown = role === 'patient'
      ? (name.trim().split(/\s+/)[0] || 'A friend') // patients: first name only
      : role === 'pharmacy' || role === 'lab' ? String(u.business || name)
        : doctor && !/^\s*dr\b/i.test(name) ? `Dr ${name}` : name;
    const isPublic = doctor && u.approval_status === 'approved' && u.public_profile_enabled !== false;
    res.json({
      code, name: shown,
      kind: doctor ? 'doctor' : role === 'patient' || role === 'pharmacy' || role === 'lab' ? role : 'staff',
      specialty: doctor ? (u.specialty ?? '') : '',
      degrees: doctor ? (u.degrees ?? '') : '',
      // Changes when anything on the share picture changes, so previews refresh.
      v: createHash('md5').update([shown, u.degrees, u.specialty, u.city, isPublic ? u.profile_photo_url : ''].map(x => String(x ?? '')).join('|')).digest('hex').slice(0, 10),
      city: role === 'patient' ? '' : (u.city ?? ''),
      photoUrl: isPublic ? (u.profile_photo_url ?? '') : '',
      profileUrl: isPublic && u.profile_slug ? `https://vyasaa.com/dr/${u.profile_slug}` : '',
    });
  } catch (e) { console.error('[invite public]', e); res.status(500).json({ error: 'Could not open this invite' }); }
});

/** Count one open of an invite link (the page calls this once per visitor). */
invitePublic.post('/:code/open', async (req: Request, res: Response) => {
  const code = cleanCode(req.params.code);
  try {
    if (code.length >= 4) {
      await sql`
        INSERT INTO referral_opens (user_id, day, opens)
        SELECT id, (NOW() AT TIME ZONE 'Asia/Kolkata')::date, 1 FROM users WHERE ref_code = ${code}
        ON CONFLICT (user_id, day) DO UPDATE SET opens = referral_opens.opens + 1`;
    }
    res.json({ ok: true });
  } catch (e) { console.error('[invite open]', e); res.json({ ok: true }); }
});
