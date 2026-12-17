import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import sql from '../db';
import { requireAuth, setBlocked } from '../middleware/auth';
import { ensureProfileSlug, resolveOrgId } from './org';
import { auditFromReq } from '../lib/audit';
import { loginFor, SetupError } from '../lib/orgSetup';
import { issueLoginLink } from './doctorPartners';

// ─── My Team: the clinic's own CRM ───────────────────────────────────────────
// For the doctor who owns a clinic (clinic_admin) and for clinic / hospital
// managers. One list of everyone who works there — doctors, nurses, reception,
// pharmacist, lab technician, billing — with who is online, what each did
// today, and the controls: access on / off, new password, change role, remove,
// add. Plus the clinic's day at a glance, including its own pharmacy and lab.

const router = Router();
router.use(requireAuth);

const MANAGERS = ['clinic_admin', 'clinic_manager', 'admin'];
/** Roles a clinic can give its people (never owner, manager or super admin). */
const STAFF_ROLES = ['doctor', 'nurse', 'receptionist', 'pharmacist', 'labtech', 'billing', 'admin'];
const TEAM_ROLES = [...STAFF_ROLES, 'clinic_admin', 'clinic_manager'];
const OPEN_ORDER = ['sent', 'quoted', 'confirmed', 'ready', 'out_for_delivery', 'sample_collected'];

/** Midnight in India, as an instant, plus today's date (YYYY-MM-DD). */
function istToday(): { start: string; date: string } {
  const ist = new Date(Date.now() + 5.5 * 3_600_000);
  const date = ist.toISOString().slice(0, 10);
  return { start: new Date(Date.parse(`${date}T00:00:00Z`) - 5.5 * 3_600_000).toISOString(), date };
}

interface Scope { me: number; clinicIds: string[]; orgId: string; clinics: { id: string; name: string; listed: boolean }[] }

/** The clinics this manager runs: ones they own, plus their organisation's. */
async function scopeOf(req: Request): Promise<Scope | null> {
  const me = req.user!.userId;
  if (!MANAGERS.includes(req.user!.role)) return null;
  const orgId = (await resolveOrgId(me)) ?? '';
  const clinics = await sql`
    SELECT id, name, COALESCE(address, '') <> '' AS listed FROM clinics
    WHERE owner_id = ${me}
       OR (${orgId} <> '' AND owner_id = (SELECT owner_id FROM organizations WHERE id = ${orgId}))
    ORDER BY created_at ASC`;
  return { me, orgId, clinicIds: clinics.map(c => String(c.id)), clinics: clinics.map(c => ({ id: String(c.id), name: String(c.name ?? 'Clinic'), listed: !!c.listed })) };
}

/** Everyone in this manager's team (or just one person, when id is given). */
async function teamRows(s: Scope, id: number | null = null) {
  const { start } = istToday();
  return sql`
    SELECT u.id, u.name, u.email, u.phone, u.role, u.approval_status, u.last_seen_at, u.created_at, u.specialty, u.degrees,
           u.show_in_directory, u.public_profile_enabled, u.accepting_patients, u.remote_phone, u.remote_video, u.profile_slug,
           u.clinic_id, c.name AS clinic_name, c.owner_id AS clinic_owner,
           COALESCE(NULLIF(u.department, ''), (SELECT m.department FROM org_members m WHERE m.user_id = u.id AND m.org_id = ${s.orgId} LIMIT 1), '') AS department,
           COALESCE((SELECT array_agg(sc.clinic_id ORDER BY sc.clinic_id) FROM staff_clinics sc
                     WHERE sc.user_id = u.id AND sc.clinic_id = ANY(${s.clinicIds}::text[])), '{}') AS branch_ids,
           (SELECT MAX(s.logged_in_at) FROM login_sessions s WHERE s.user_id = u.id) AS last_login,
           (SELECT COUNT(*)::int FROM visits v WHERE v.doctor_id = u.id AND v.created_at >= ${start}) AS consults,
           (SELECT COUNT(*)::int FROM prescriptions p WHERE p.doctor_id = u.id AND p.created_at >= ${start}) AS rx,
           (SELECT COUNT(*)::int FROM vitals vt WHERE vt.deleted_at IS NULL AND vt.recorded_by = u.name AND vt.clinic_id = ANY(${s.clinicIds}::text[]) AND vt.time >= ${start}) AS vitals,
           (SELECT COUNT(*)::int FROM audit_log a WHERE a.actor_id = u.id AND a.action = 'patient.create' AND a.created_at >= ${start}) AS registered,
           (SELECT COUNT(*)::int FROM audit_log a WHERE a.actor_id = u.id AND a.created_at >= ${start}) AS actions
    FROM users u LEFT JOIN clinics c ON c.id = u.clinic_id
    WHERE u.id <> ${s.me} AND u.role = ANY(${TEAM_ROLES}::text[])
      AND u.approval_status IN ('approved', 'pending', 'suspended')
      AND (${id}::int IS NULL OR u.id = ${id}::int)
      AND (u.invited_by_user_id = ${s.me}
           OR u.clinic_id = ANY(${s.clinicIds}::text[])
           OR (${s.orgId} <> '' AND u.id IN (SELECT m.user_id FROM org_members m WHERE m.org_id = ${s.orgId})))
    ORDER BY CASE u.approval_status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, u.name`;
}

type Row = Record<string, any>;
const toMember = (r: Row, s: Scope) => ({
  id: Number(r.id), name: r.name ?? '', email: r.email ?? '', phone: r.phone ?? '', role: r.role,
  status: r.approval_status as 'approved' | 'pending' | 'suspended',
  specialty: r.specialty ?? '', degrees: r.degrees ?? '', clinicId: r.clinic_id ?? '', clinicName: r.clinic_name ?? '',
  department: r.department ?? '',
  // The branches they work at: their postings, or else the clinic their account belongs to.
  clinicIds: (Array.isArray(r.branch_ids) && r.branch_ids.length ? r.branch_ids.map(String)
    : r.clinic_id && s.clinicIds.includes(String(r.clinic_id)) ? [String(r.clinic_id)] : []) as string[],
  lastSeen: r.last_seen_at ?? null, lastLogin: r.last_login ?? null, joinedAt: r.created_at,
  online: !!r.last_seen_at && Date.now() - new Date(r.last_seen_at).getTime() < 10 * 60_000,
  // How patients can reach a doctor: listed in search, clinic bookings, phone and video consults.
  consult: r.role === 'doctor' ? {
    listed: r.show_in_directory !== false && r.public_profile_enabled !== false,
    booking: r.accepting_patients !== false,
    phone: r.remote_phone !== false,
    video: r.remote_video !== false,
    page: r.profile_slug ? `https://vyasaa.com/dr/${r.profile_slug}` : '',
  } : null,
  today: { consults: Number(r.consults) || 0, rx: Number(r.rx) || 0, vitals: Number(r.vitals) || 0, registered: Number(r.registered) || 0, actions: Number(r.actions) || 0 },
  // Owners and managers are shown but not changed from here; nobody edits themselves.
  canManage: STAFF_ROLES.includes(r.role) && Number(r.clinic_owner) !== Number(r.id) && Number(r.id) !== s.me,
});

router.get('/', async (req: Request, res: Response) => {
  try {
    const s = await scopeOf(req);
    if (!s) { res.status(403).json({ error: 'Only the clinic owner or manager can see the team' }); return; }
    if (!s.clinicIds.length && !s.orgId) { res.json({ needsClinic: true, clinics: [], members: [], summary: null }); return; }
    const members = (await teamRows(s)).map(r => toMember(r, s));
    const { start, date } = istToday();
    const [d] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM appointments a WHERE a.clinic_id = ANY(${s.clinicIds}::text[]) AND a.date = ${date} AND COALESCE(a.status, '') NOT IN ('cancelled')) AS appts,
        (SELECT COUNT(*)::int FROM appointments a WHERE a.clinic_id = ANY(${s.clinicIds}::text[]) AND a.date = ${date} AND a.status = 'checked-in') AS waiting,
        (SELECT COUNT(*)::int FROM appointments a WHERE a.clinic_id = ANY(${s.clinicIds}::text[]) AND a.date = ${date} AND a.status = 'in-consult') AS in_consult,
        (SELECT COUNT(*)::int FROM appointments a WHERE a.clinic_id = ANY(${s.clinicIds}::text[]) AND a.date = ${date} AND a.status = 'completed') AS done,
        (SELECT COALESCE(SUM(a.amount_paid), 0)::int FROM appointments a WHERE a.clinic_id = ANY(${s.clinicIds}::text[]) AND a.date = ${date}) AS collected,
        (SELECT COUNT(*)::int FROM visits v WHERE v.clinic_id = ANY(${s.clinicIds}::text[]) AND v.created_at >= ${start}) AS consults,
        (SELECT COUNT(*)::int FROM patients p WHERE p.clinic_id = ANY(${s.clinicIds}::text[]) AND p.created_at >= ${start} AND p.deleted_at IS NULL) AS new_patients,
        (SELECT COUNT(*)::int FROM booking_requests b WHERE (b.clinic_id = ANY(${s.clinicIds}::text[]) OR b.doctor_id = ${s.me}) AND b.status = 'pending') AS bookings_pending`;
    const partners = await sql`
      SELECT p.user_id, p.kind, p.name, u.approval_status,
        (SELECT COUNT(*)::int FROM partner_orders o WHERE o.partner_id = p.user_id AND o.created_at >= ${start}) AS today,
        (SELECT COUNT(*)::int FROM partner_orders o WHERE o.partner_id = p.user_id AND o.status = ANY(${OPEN_ORDER}::text[])) AS open,
        (SELECT COUNT(*)::int FROM partner_orders o WHERE o.partner_id = p.user_id AND o.status = 'sent') AS waiting,
        (SELECT COALESCE(SUM(o.quote_total), 0)::int FROM partner_orders o WHERE o.partner_id = p.user_id AND o.completed_at >= ${start}) AS sales
      FROM partners p JOIN users u ON u.id = p.user_id WHERE p.clinic_id = ANY(${s.clinicIds}::text[]) ORDER BY p.kind`;
    res.json({
      needsClinic: false, clinics: s.clinics, members,
      summary: {
        appointments: Number(d.appts) || 0, waiting: Number(d.waiting) || 0, inConsult: Number(d.in_consult) || 0, done: Number(d.done) || 0,
        collected: Number(d.collected) || 0, consults: Number(d.consults) || 0, newPatients: Number(d.new_patients) || 0,
        bookingsPending: Number(d.bookings_pending) || 0,
        online: members.filter(m => m.online && m.status === 'approved').length,
        waitingApproval: members.filter(m => m.status === 'pending').length,
        partners: partners.map(p => ({ id: Number(p.user_id), kind: p.kind, name: p.name ?? '', status: p.approval_status,
          today: Number(p.today) || 0, open: Number(p.open) || 0, waiting: Number(p.waiting) || 0, sales: Number(p.sales) || 0 })),
      },
    });
  } catch (e) { console.error('[team]', e); res.status(500).json({ error: 'Could not load your team' }); }
});

/** Look up one team member this manager may change. */
async function manageable(req: Request, res: Response): Promise<{ s: Scope; m: ReturnType<typeof toMember> } | null> {
  const s = await scopeOf(req);
  if (!s) { res.status(403).json({ error: 'Only the clinic owner or manager can do this' }); return null; }
  const [r] = await teamRows(s, Number(req.params.id));
  if (!r) { res.status(404).json({ error: 'Not in your team' }); return null; }
  const m = toMember(r, s);
  if (!m.canManage) { res.status(403).json({ error: "This person's account is managed by the clinic owner" }); return null; }
  return { s, m };
}

/** Turn someone's access off (signed out everywhere at once) or back on. */
router.post('/:id/access', async (req: Request, res: Response) => {
  try {
    const t = await manageable(req, res); if (!t) return;
    const on = req.body?.on === true;
    if (t.m.status === 'pending') { res.status(400).json({ error: 'Approve or decline their request first' }); return; }
    await sql`UPDATE users SET approval_status = ${on ? 'approved' : 'suspended'} WHERE id = ${t.m.id}`;
    if (!on) await sql`DELETE FROM refresh_tokens WHERE user_id = ${t.m.id}`;
    setBlocked(t.m.id, !on);
    auditFromReq(req, 'settings.update', 'user', String(t.m.id), { access: on ? 'on' : 'off' });
    res.json({ ok: true, status: on ? 'approved' : 'suspended' });
  } catch (e) { console.error('[team access]', e); res.status(500).json({ error: 'Could not change access' }); }
});

/** A new temporary password, shown once to the manager. Signs them out everywhere. */
router.post('/:id/reset-password', async (req: Request, res: Response) => {
  try {
    const t = await manageable(req, res); if (!t) return;
    const password = randomBytes(6).toString('base64url');
    await sql`UPDATE users SET password_hash = ${await bcrypt.hash(password, 10)}, password_set = false WHERE id = ${t.m.id}`; // asked to change it at sign-in
    await sql`DELETE FROM refresh_tokens WHERE user_id = ${t.m.id}`;
    auditFromReq(req, 'settings.update', 'user', String(t.m.id), { passwordReset: true });
    // Phone-only accounts have a placeholder email: they sign in with the mobile number.
    res.json({ ok: true, tempPassword: password, email: /\.invalid$/i.test(String(t.m.email ?? '')) ? String((t.m as { phone?: string }).phone ?? t.m.email) : t.m.email });
  } catch (e) { console.error('[team reset]', e); res.status(500).json({ error: 'Could not reset the password' }); }
});

/** The admin turns on (or off) how patients can reach one of the hospital's doctors. The doctor can change these too. */
router.patch('/:id/consult', async (req: Request, res: Response) => {
  try {
    const t = await manageable(req, res); if (!t) return;
    if (t.m.role !== 'doctor') { res.status(400).json({ error: 'Only for doctors' }); return; }
    const b = req.body ?? {};
    const flag = (k: string, cur: boolean) => (typeof b[k] === 'boolean' ? b[k] as boolean : cur);
    const c = t.m.consult!;
    const next = { listed: flag('listed', c.listed), booking: flag('booking', c.booking), phone: flag('phone', c.phone), video: flag('video', c.video) };
    await sql`
      UPDATE users SET show_in_directory = ${next.listed}, public_profile_enabled = ${next.listed || next.booking},
        accepting_patients = ${next.booking}, remote_phone = ${next.phone}, remote_video = ${next.video}
      WHERE id = ${t.m.id}`;
    if (next.listed || next.booking) await ensureProfileSlug(t.m.id);
    const turnedOn = (['booking', 'phone', 'video'] as const).filter(k => next[k] && !c[k]);
    if (turnedOn.length) {
      const words = { booking: 'clinic bookings', phone: 'phone consults', video: 'video consults' };
      await sql`INSERT INTO notifications (user_id, type, title, message, link)
        VALUES (${t.m.id}, 'team', 'Patients can now reach you', ${`Your clinic turned on ${turnedOn.map(k => words[k]).join(', ')} for you. Set your fee and hours in My Profile.`}, '/app/profile')`;
    }
    auditFromReq(req, 'settings.update', 'user', String(t.m.id), { consult: next });
    res.json({ ok: true, consult: { ...c, ...next } });
  } catch (e) { console.error('[team consult]', e); res.status(500).json({ error: 'Could not save' }); }
});

/** A one-time sign-in link for a team member (14 days), to send on WhatsApp — no email or password needed. */
router.post('/:id/login-link', async (req: Request, res: Response) => {
  try {
    const t = await manageable(req, res); if (!t) return;
    const url = await issueLoginLink(t.m.id);
    auditFromReq(req, 'settings.update', 'user', String(t.m.id), { loginLink: true });
    res.json({ url, name: t.m.name, phone: String(t.m.phone ?? '').replace(/\D/g, '').slice(-10) });
  } catch (e) { console.error('[team link]', e); res.status(500).json({ error: 'Could not make a link' }); }
});

/** Change role (staff roles only). They are signed out so the new role takes effect. */
router.patch('/:id', async (req: Request, res: Response) => {
  const role = typeof req.body?.role === 'string' ? req.body.role : '';
  if (!STAFF_ROLES.includes(role)) { res.status(400).json({ error: 'Choose a role' }); return; }
  try {
    const t = await manageable(req, res); if (!t) return;
    if (role === t.m.role) { res.json({ ok: true }); return; }
    let name = t.m.name;
    if (role === 'doctor' && !/^dr\.?\s/i.test(name)) name = `Dr. ${name}`;
    await sql`UPDATE users SET role = ${role}, name = ${name} WHERE id = ${t.m.id}`;
    if (t.s.orgId) await sql`UPDATE org_members SET role = ${role} WHERE org_id = ${t.s.orgId} AND user_id = ${t.m.id}`;
    await sql`DELETE FROM refresh_tokens WHERE user_id = ${t.m.id}`;
    if (role === 'doctor') await ensureProfileSlug(t.m.id);
    auditFromReq(req, 'settings.update', 'user', String(t.m.id), { role: { from: t.m.role, to: role } });
    res.json({ ok: true });
  } catch (e) { console.error('[team role]', e); res.status(500).json({ error: 'Could not change the role' }); }
});

/** Put someone's postings in place: the branches they work at (at least one). */
async function postAt(s: Scope, userId: number, clinicIds: string[]): Promise<void> {
  await sql`DELETE FROM staff_clinics WHERE user_id = ${userId} AND clinic_id = ANY(${s.clinicIds}::text[])`;
  for (const c of clinicIds) await sql`INSERT INTO staff_clinics (user_id, clinic_id) VALUES (${userId}, ${c}) ON CONFLICT DO NOTHING`;
  await sql`UPDATE users SET clinic_id = ${clinicIds[0]} WHERE id = ${userId} AND (clinic_id IS NULL OR NOT (clinic_id = ANY(${clinicIds}::text[])))`;
}
const branchesFrom = (s: Scope, v: unknown): string[] =>
  [...new Set(Array.isArray(v) ? v.filter((c): c is string => typeof c === 'string' && s.clinicIds.includes(c)) : [])];

/** Department (e.g. OPD, ICU, Ward 2) and the branches someone works at. */
router.patch('/:id/details', async (req: Request, res: Response) => {
  try {
    const t = await manageable(req, res); if (!t) return;
    const b = req.body ?? {};
    const changes: Record<string, unknown> = {};
    if (typeof b.department === 'string') {
      const department = b.department.trim().slice(0, 60);
      await sql`UPDATE users SET department = ${department} WHERE id = ${t.m.id}`;
      if (t.s.orgId) await sql`UPDATE org_members SET department = ${department} WHERE org_id = ${t.s.orgId} AND user_id = ${t.m.id}`;
      changes.department = { from: t.m.department, to: department };
    }
    if (b.clinicIds !== undefined) {
      const chosen = branchesFrom(t.s, b.clinicIds);
      if (!chosen.length) { res.status(400).json({ error: 'Choose at least one branch they work at' }); return; }
      await postAt(t.s, t.m.id, chosen);
      changes.branches = { from: t.m.clinicIds, to: chosen };
    }
    auditFromReq(req, 'settings.update', 'user', String(t.m.id), changes);
    const [r] = await teamRows(t.s, t.m.id);
    res.json({ ok: true, member: toMember(r, t.s) });
  } catch (e) { console.error('[team details]', e); res.status(500).json({ error: 'Could not save' }); }
});

/** Remove from the clinic: they lose access to its patients at once. */
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const t = await manageable(req, res); if (!t) return;
    await sql`
      UPDATE users SET approval_status = 'rejected', rejection_reason = 'Removed by the clinic', org_id = NULL,
        clinic_id = CASE WHEN clinic_id = ANY(${t.s.clinicIds}::text[]) THEN NULL ELSE clinic_id END
      WHERE id = ${t.m.id}`;
    if (t.s.orgId) await sql`DELETE FROM org_members WHERE org_id = ${t.s.orgId} AND user_id = ${t.m.id}`;
    await sql`DELETE FROM refresh_tokens WHERE user_id = ${t.m.id}`;
    setBlocked(t.m.id, true);
    // Added by mistake (never signed in): free the email and mobile so they can be added again correctly.
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM login_sessions WHERE user_id = ${t.m.id}`;
    let freed = false;
    if (!n && !t.m.lastSeen) {
      await sql`UPDATE users SET email = ${`removed-${t.m.id}-${randomBytes(3).toString('hex')}@removed.invalid`}, phone = NULL WHERE id = ${t.m.id}`;
      freed = true;
    }
    auditFromReq(req, 'staff.remove', 'user', String(t.m.id), { freed });
    res.json({ ok: true, freed });
  } catch (e) { console.error('[team remove]', e); res.status(500).json({ error: 'Could not remove them' }); }
});

/** Add someone directly: their account is ready, with a temporary password shown once.
 *  They sign in with an email or a mobile number. A doctor is added with the
 *  name and registration number from their certificate. */
router.post('/', async (req: Request, res: Response) => {
  const b = req.body ?? {};
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  let name = str(b.name, 120);
  const role = str(b.role, 20);
  const regNo = str(b.regNo, 40);
  if (name.length < 2) { res.status(400).json({ error: role === 'doctor' ? 'Enter the doctor’s name as on the certificate' : 'Enter their name' }); return; }
  if (!STAFF_ROLES.includes(role)) { res.status(400).json({ error: 'Choose a role' }); return; }
  if (role === 'doctor' && !regNo) { res.status(400).json({ error: 'Enter the registration number from the doctor’s certificate' }); return; }
  if (role === 'doctor' && !/^dr\.?\s/i.test(name)) name = `Dr. ${name}`;
  try {
    const s = await scopeOf(req);
    if (!s) { res.status(403).json({ error: 'Only the clinic owner or manager can add people' }); return; }
    // The branches they work at: several can be chosen; the first is their main one.
    const branches = branchesFrom(s, b.clinicIds);
    const clinicId = branches[0] ?? (s.clinicIds.includes(str(b.clinicId, 80)) ? str(b.clinicId, 80) : s.clinicIds[0]);
    const department = str(b.department, 60);
    if (!clinicId) { res.status(400).json({ error: 'Add your clinic first (My Clinic → Clinics & branches)' }); return; }
    let login: { email: string; phone: string };
    try { login = await loginFor(b.email, b.phone); }
    catch (e) {
      if (e instanceof SetupError) { res.status(e.status).json({ error: e.status === 409 ? `${e.message}. Send them your invite link instead, or use another email / number.` : e.message }); return; }
      throw e;
    }
    const password = randomBytes(6).toString('base64url');
    const [u] = await sql`
      INSERT INTO users (name, email, password_hash, role, phone, clinic_id, invited_by_user_id, approval_status, approved_at, org_id, password_set,
                         license_number, medical_council, reg_state, department)
      VALUES (${name}, ${login.email}, ${await bcrypt.hash(password, 10)}, ${role}, ${login.phone || str(b.phone, 20)}, ${clinicId}, ${s.me}, 'approved', NOW(), ${s.orgId || null}, false,
              ${role === 'doctor' ? regNo : null}, ${role === 'doctor' ? str(b.council, 120) || null : null}, ${role === 'doctor' ? str(b.regState, 80) || null : null}, ${department})
      RETURNING id`;
    if (s.orgId) {
      await sql`INSERT INTO org_members (org_id, user_id, role, department) VALUES (${s.orgId}, ${u.id}, ${role}, ${department}) ON CONFLICT (org_id, user_id) DO NOTHING`;
    }
    if (branches.length) await postAt(s, Number(u.id), branches);
    // A doctor gets a public page (vyasaa.com/dr/…) and shows in the doctor list with this clinic's name.
    if (role === 'doctor') await ensureProfileSlug(Number(u.id));
    auditFromReq(req, 'staff.create', 'user', String(u.id), { role, clinicId, branches, department });
    const signInWith = login.email.endsWith('.invalid') ? login.phone : login.email;
    res.status(201).json({ id: Number(u.id), name, email: signInWith, login: signInWith, tempPassword: password });
  } catch (e) { console.error('[team add]', e); res.status(500).json({ error: 'Could not add them' }); }
});

export default router;
