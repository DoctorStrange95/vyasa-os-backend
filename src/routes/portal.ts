import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { createHash, randomInt, randomUUID } from 'crypto';
import sql from '../db';
import { requireAuth, AuthPayload } from '../middleware/auth';
import { makeTokens, logLoginSession } from './auth';
import { maybeEncrypt, maybeDecrypt } from '../lib/crypto';
import { sendMail, emailCodeEmail, newPartnerSignupEmail } from '../lib/mailer';

// Accounts for patients, pharmacies and labs: sign-up with an emailed code,
// password reset (for every account), patient family profiles and the
// pharmacy / lab business details. Clinic staff use /auth as before.
const router = Router();

const KINDS = ['patient', 'pharmacy', 'lab'] as const;
type Kind = (typeof KINDS)[number];
const RELATIONS = ['self', 'spouse', 'child', 'parent', 'sibling', 'other'];
const SEXES = ['M', 'F', 'Other'];
const BLOOD = ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'];
const CODE_MINUTES = 10;
const MAX_PROFILES = 10;

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const digits = (v: unknown) => (typeof v === 'string' ? v.replace(/\D/g, '') : '');
const emailOk = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 160;
const hashCode = (email: string, purpose: string, code: string) =>
  createHash('sha256').update(`${email}|${purpose}|${code}|${process.env.JWT_SECRET}`).digest('hex');

class Invalid extends Error {}
const fail = (msg: string): never => { throw new Invalid(msg); };

/** Checks an emailed code and uses it up. Wrong guesses count; five and the code is dead. */
async function useCode(email: string, purpose: string, code: string): Promise<boolean> {
  if (!/^\d{6}$/.test(code)) return false;
  const [row] = await sql`
    SELECT id, code_hash, attempts FROM email_codes
    WHERE email = ${email} AND purpose = ${purpose} AND used_at IS NULL AND expires_at > NOW()
    ORDER BY created_at DESC LIMIT 1`;
  if (!row || Number(row.attempts) >= 5) return false;
  if (row.code_hash !== hashCode(email, purpose, code)) {
    await sql`UPDATE email_codes SET attempts = attempts + 1 WHERE id = ${row.id}`;
    return false;
  }
  const used = await sql`UPDATE email_codes SET used_at = NOW() WHERE id = ${row.id} AND used_at IS NULL RETURNING id`;
  return used.length === 1;
}

function cleanProfile(b: Record<string, unknown>, partial = false) {
  const out: Record<string, unknown> = {};
  if (!partial || b.name !== undefined) {
    const name = str(b.name, 120);
    if (name.length < 2) fail('Enter the full name');
    out.name = name;
  }
  if (!partial || b.relation !== undefined) {
    const relation = str(b.relation, 20) || 'self';
    if (!RELATIONS.includes(relation)) fail('Choose how they are related to you');
    out.relation = relation;
  }
  if (b.dob !== undefined && b.dob !== '' && b.dob !== null) {
    const dob = str(b.dob, 10);
    const t = Date.parse(`${dob}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || Number.isNaN(t) || t > Date.now() || t < Date.parse('1900-01-01')) fail('Enter a valid date of birth');
    out.dob = dob;
    out.age = Math.floor((Date.now() - t) / (365.25 * 86_400_000));
  } else if (b.age !== undefined && b.age !== '' && b.age !== null) {
    const age = Number(b.age);
    if (!Number.isInteger(age) || age < 0 || age > 120) fail('Enter a valid age');
    out.age = age; out.dob = null;
  } else if (!partial) {
    fail('Enter the date of birth or age');
  }
  if (!partial || b.sex !== undefined) {
    const sex = str(b.sex, 10);
    if (!SEXES.includes(sex)) fail('Choose the sex');
    out.sex = sex;
  }
  if (b.bloodGroup !== undefined) {
    const bg = str(b.bloodGroup, 4);
    if (bg && !BLOOD.includes(bg)) fail('Choose a valid blood group');
    out.blood_group = bg || null;
  }
  if (b.allergies !== undefined) {
    out.allergies = Array.isArray(b.allergies) ? b.allergies.map(a => str(a, 80)).filter(Boolean).slice(0, 30) : [];
  }
  if (b.phone !== undefined) {
    const ph = digits(b.phone);
    if (ph && (ph.length < 10 || ph.length > 13)) fail('Enter a valid mobile number');
    out.phone = ph || null;
  }
  return out;
}

function cleanPartner(kind: 'pharmacy' | 'lab', b: Record<string, unknown>) {
  const name = str(b.name, 160);
  if (name.length < 2) fail(`Enter the ${kind === 'lab' ? 'lab' : 'pharmacy'} name`);
  const contactName = str(b.contactName, 120);
  if (contactName.length < 2) fail(kind === 'lab' ? 'Enter the name of the person in charge' : 'Enter the pharmacist’s name');
  const phone = digits(b.phone);
  if (phone.length < 10 || phone.length > 13) fail('Enter a valid phone number');
  const licenceNo = str(b.licenceNo, 80);
  if (kind === 'pharmacy' && licenceNo.length < 3) fail('Enter the drug licence number');
  const address = str(b.address, 300);
  if (address.length < 5) fail('Enter the address');
  const city = str(b.city, 80);
  if (!city) fail('Enter the city');
  const pincode = digits(b.pincode);
  if (pincode.length !== 6) fail('Enter the 6-digit pincode');
  const gstin = str(b.gstin, 15).toUpperCase();
  if (gstin && !/^[0-9A-Z]{15}$/.test(gstin)) fail('GSTIN has 15 letters and digits');
  const lat = b.lat === null || b.lat === undefined || b.lat === '' ? null : Number(b.lat);
  const lng = b.lng === null || b.lng === undefined || b.lng === '' ? null : Number(b.lng);
  const hasPin = lat !== null && lng !== null && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  const radius = b.radiusKm === undefined || b.radiusKm === '' || b.radiusKm === null ? null : Number(b.radiusKm);
  const tests = kind === 'lab' && Array.isArray(b.tests)
    ? b.tests.slice(0, 500).map((t: any, i: number) => ({
        id: str(t?.id, 60) || `t-${Date.now()}-${i}`,
        name: str(t?.name, 120),
        price: Math.max(0, Math.min(1_000_000, Math.round(Number(t?.price) || 0))),
        tat: str(t?.tat, 40) || undefined,
      })).filter((t: { name: string }) => t.name)
    : [];
  return {
    name, contact_name: contactName, phone, licence_no: licenceNo || null, nabl_no: str(b.nablNo, 80) || null,
    gstin: gstin || null, address, city, state: str(b.state, 60) || null, pincode,
    lat: hasPin ? lat : null, lng: hasPin ? lng : null, hours: str(b.hours, 200) || null,
    home_service: b.homeService === true, radius_km: radius !== null && Number.isFinite(radius) ? Math.max(0, Math.min(100, radius)) : null,
    tests,
  };
}

function profileToApi(p: Record<string, any>) {
  return {
    id: p.id, relation: p.relation, name: maybeDecrypt(p.name) ?? '', dob: p.dob ? new Date(p.dob).toISOString().slice(0, 10) : null,
    age: p.dob ? Math.floor((Date.now() - new Date(p.dob).getTime()) / (365.25 * 86_400_000)) : p.age,
    sex: p.sex, bloodGroup: p.blood_group ?? '', allergies: p.allergies ?? [], phone: maybeDecrypt(p.phone) ?? '',
  };
}

function partnerToApi(p: Record<string, any>) {
  return {
    kind: p.kind, name: p.name, contactName: p.contact_name ?? '', phone: p.phone ?? '', licenceNo: p.licence_no ?? '', nablNo: p.nabl_no ?? '',
    gstin: p.gstin ?? '', address: p.address ?? '', city: p.city ?? '', state: p.state ?? '', pincode: p.pincode ?? '',
    lat: p.lat ?? null, lng: p.lng ?? null, hours: p.hours ?? '', homeService: !!p.home_service,
    radiusKm: p.radius_km === null || p.radius_km === undefined ? null : Number(p.radius_km), tests: p.tests ?? [],
  };
}

function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try { await fn(req, res); } catch (e) {
      if (e instanceof Invalid) { res.status(400).json({ error: e.message }); return; }
      console.error('[portal]', e);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  };
}

// ─── POST /portal/email-code — send a 6-digit code ──────────────────────────
router.post('/email-code', handle(async (req, res) => {
  const email = str(req.body?.email, 160).toLowerCase();
  const purpose = str(req.body?.purpose, 10);
  if (!emailOk(email)) fail('Enter a valid email address');
  if (purpose !== 'signup' && purpose !== 'reset') fail('Unknown request');
  const [user] = await sql`SELECT id FROM users WHERE email = ${email}`;
  if (purpose === 'signup' && user) {
    res.status(409).json({ error: 'This email already has a Vyasa account. Sign in, or use “Forgot password”.' });
    return;
  }
  // For a reset, never reveal whether the email has an account.
  if (purpose === 'reset' && !user) { res.json({ ok: true }); return; }
  const [recent] = await sql`
    SELECT COUNT(*)::int AS n, MAX(created_at) AS last FROM email_codes
    WHERE email = ${email} AND purpose = ${purpose} AND created_at > NOW() - INTERVAL '1 hour'`;
  if (recent?.last && Date.now() - new Date(recent.last).getTime() < 45_000) {
    res.status(429).json({ error: 'A code was just sent. Wait a minute before asking for another.' }); return;
  }
  if (Number(recent?.n) >= 6) { res.status(429).json({ error: 'Too many codes asked for. Try again in an hour.' }); return; }
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await sql`
    INSERT INTO email_codes (email, purpose, code_hash, expires_at)
    VALUES (${email}, ${purpose}, ${hashCode(email, purpose, code)}, NOW() + make_interval(mins => ${CODE_MINUTES}))`;
  const mail = emailCodeEmail(code, purpose as 'signup' | 'reset');
  sendMail(email, mail.subject, mail.html);
  res.json({ ok: true });
}));

// ─── POST /portal/signup — create a patient, pharmacy or lab account ────────
router.post('/signup', handle(async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const kind = str(b.kind, 10) as Kind;
  if (!KINDS.includes(kind)) fail('Choose the kind of account');
  const email = str(b.email, 160).toLowerCase();
  if (!emailOk(email)) fail('Enter a valid email address');
  const password = typeof b.password === 'string' ? b.password : '';
  if (password.length < 8 || password.length > 100) fail('The password needs at least 8 characters');
  // Check everything before using up the code, so a typo doesn't cost a new code.
  const profile = kind === 'patient' ? cleanProfile({ ...b, relation: 'self' }) : null;
  const partner = kind !== 'patient' ? cleanPartner(kind, b) : null;
  const [taken] = await sql`SELECT id FROM users WHERE email = ${email}`;
  if (taken) { res.status(409).json({ error: 'This email already has a Vyasa account. Sign in instead.' }); return; }
  if (!(await useCode(email, 'signup', str(b.code, 6)))) fail('That code is wrong or has expired. Ask for a new one.');

  const passwordHash = await bcrypt.hash(password, 12);
  const name = (profile?.name ?? partner!.name) as string;
  const phone = (profile?.phone ?? partner?.phone ?? null) as string | null;
  const city = partner?.city ?? (str(b.city, 80) || null);
  const state = partner?.state ?? (str(b.state, 60) || null);
  const approval = kind === 'patient' ? 'approved' : 'pending';
  let user: Record<string, any>;
  try {
    [user] = await sql`
      INSERT INTO users (name, email, password_hash, role, phone, city, state, license_number, approval_status,
                         public_profile_enabled, accepting_patients, show_in_directory)
      VALUES (${name}, ${email}, ${passwordHash}, ${kind}, ${phone}, ${city}, ${state},
              ${partner ? (partner.licence_no ?? partner.nabl_no) : null}, ${approval}, false, false, false)
      RETURNING id, name, email, role, approval_status`;
  } catch {
    res.status(409).json({ error: 'This email already has a Vyasa account. Sign in instead.' }); return;
  }

  if (profile) {
    await sql`
      INSERT INTO patient_profiles (id, account_id, relation, name, dob, age, sex, blood_group, allergies, phone)
      VALUES (${`pp-${randomUUID()}`}, ${user.id}, 'self', ${maybeEncrypt(profile.name as string)}, ${(profile.dob as string | null) ?? null},
              ${(profile.age as number | null) ?? null}, ${profile.sex as string}, ${(profile.blood_group as string | null) ?? null},
              ${JSON.stringify(profile.allergies ?? [])}::jsonb, ${maybeEncrypt((profile.phone as string | null) ?? null)})`;
  }
  if (partner) {
    await sql`
      INSERT INTO partners (user_id, kind, name, contact_name, licence_no, nabl_no, gstin, phone, address, city, state, pincode, lat, lng, hours, home_service, radius_km, tests)
      VALUES (${user.id}, ${kind}, ${partner.name}, ${partner.contact_name}, ${partner.licence_no}, ${partner.nabl_no}, ${partner.gstin},
              ${partner.phone}, ${partner.address}, ${partner.city}, ${partner.state}, ${partner.pincode}, ${partner.lat}, ${partner.lng},
              ${partner.hours}, ${partner.home_service}, ${partner.radius_km}, ${JSON.stringify(partner.tests)}::jsonb)`;
    const [sa] = await sql`SELECT email FROM users WHERE role = 'superadmin' LIMIT 1`;
    if (sa?.email) {
      const m = newPartnerSignupEmail({ kind, name: partner.name, contactName: partner.contact_name, email, phone: partner.phone,
        licence: partner.licence_no ?? partner.nabl_no ?? '', address: `${partner.address}, ${partner.city} ${partner.pincode}` });
      sendMail(sa.email as string, m.subject, m.html);
    }
  }

  const payload: AuthPayload = { userId: user.id, email: user.email, role: user.role, clinicId: '', name: user.name, approvalStatus: user.approval_status };
  const { accessToken, refreshToken } = makeTokens(payload);
  await sql`INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (${user.id}, ${refreshToken}, ${new Date(Date.now() + 30 * 86_400_000).toISOString()})`;
  logLoginSession(req, { id: user.id, name: user.name, email: user.email, role: user.role }).catch(() => {});
  res.status(201).json({
    accessToken, refreshToken,
    user: { id: user.id, name: user.name, email: user.email, role: user.role, clinicId: '', approvalStatus: user.approval_status },
  });
}));

// ─── POST /portal/reset-password — for every kind of account ────────────────
router.post('/reset-password', handle(async (req, res) => {
  const email = str(req.body?.email, 160).toLowerCase();
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!emailOk(email)) fail('Enter a valid email address');
  if (password.length < 8 || password.length > 100) fail('The new password needs at least 8 characters');
  const [user] = await sql`SELECT id FROM users WHERE email = ${email}`;
  if (!user || !(await useCode(email, 'reset', str(req.body?.code, 6)))) fail('That code is wrong or has expired. Ask for a new one.');
  await sql`UPDATE users SET password_hash = ${await bcrypt.hash(password, 12)} WHERE id = ${user.id}`;
  // Sign out every device: whoever had the old password is out.
  await sql`DELETE FROM refresh_tokens WHERE user_id = ${user.id}`;
  res.json({ ok: true });
}));

// ─── Signed-in account ───────────────────────────────────────────────────────
router.get('/me', requireAuth, handle(async (req, res) => {
  const { userId, role } = req.user!;
  const [u] = await sql`SELECT id, name, email, role, phone, approval_status FROM users WHERE id = ${userId}`;
  if (!u) { res.status(404).json({ error: 'Account not found' }); return; }
  const account = { id: u.id, name: u.name, email: u.email, role: u.role, phone: u.phone ?? '', approvalStatus: u.approval_status };
  if (role === 'patient') {
    const rows = await sql`SELECT * FROM patient_profiles WHERE account_id = ${userId} ORDER BY (relation = 'self') DESC, created_at ASC`;
    res.json({ account, profiles: rows.map(profileToApi) }); return;
  }
  if (role === 'pharmacy' || role === 'lab') {
    const [p] = await sql`SELECT * FROM partners WHERE user_id = ${userId}`;
    res.json({ account, partner: p ? partnerToApi(p) : null }); return;
  }
  res.status(403).json({ error: 'Not a patient, pharmacy or lab account' });
}));

function patientOnly(req: Request, res: Response): boolean {
  if (req.user?.role === 'patient') return true;
  res.status(403).json({ error: 'Only for patient accounts' });
  return false;
}

router.post('/profiles', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const userId = req.user!.userId;
  const p = cleanProfile(req.body ?? {});
  if (p.relation === 'self') fail('Your own profile already exists — choose how this person is related to you');
  const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM patient_profiles WHERE account_id = ${userId}`;
  if (n >= MAX_PROFILES) fail(`An account can hold up to ${MAX_PROFILES} people`);
  const [row] = await sql`
    INSERT INTO patient_profiles (id, account_id, relation, name, dob, age, sex, blood_group, allergies, phone)
    VALUES (${`pp-${randomUUID()}`}, ${userId}, ${p.relation as string}, ${maybeEncrypt(p.name as string)}, ${(p.dob as string | null) ?? null},
            ${(p.age as number | null) ?? null}, ${p.sex as string}, ${(p.blood_group as string | null) ?? null},
            ${JSON.stringify(p.allergies ?? [])}::jsonb, ${maybeEncrypt((p.phone as string | null) ?? null)})
    RETURNING *`;
  res.status(201).json(profileToApi(row));
}));

router.patch('/profiles/:id', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const userId = req.user!.userId;
  const [cur] = await sql`SELECT * FROM patient_profiles WHERE id = ${req.params.id} AND account_id = ${userId}`;
  if (!cur) { res.status(404).json({ error: 'Profile not found' }); return; }
  const p = cleanProfile(req.body ?? {}, true);
  if (cur.relation === 'self') delete p.relation;
  else if (p.relation === 'self') fail('Only your own profile can be “self”');
  const has = (k: string) => k in p;
  const [row] = await sql`
    UPDATE patient_profiles SET
      name = ${has('name') ? maybeEncrypt(p.name as string) : cur.name},
      relation = ${has('relation') ? (p.relation as string) : cur.relation},
      dob = ${has('dob') ? (p.dob as string | null) : cur.dob},
      age = ${has('age') ? (p.age as number | null) : cur.age},
      sex = ${has('sex') ? (p.sex as string) : cur.sex},
      blood_group = ${has('blood_group') ? (p.blood_group as string | null) : cur.blood_group},
      allergies = ${JSON.stringify(has('allergies') ? p.allergies : cur.allergies ?? [])}::jsonb,
      phone = ${has('phone') ? maybeEncrypt((p.phone as string | null) ?? null) : cur.phone},
      updated_at = NOW()
    WHERE id = ${cur.id} RETURNING *`;
  if (cur.relation === 'self' && has('name')) await sql`UPDATE users SET name = ${p.name as string} WHERE id = ${userId}`;
  if (cur.relation === 'self' && has('phone')) await sql`UPDATE users SET phone = ${(p.phone as string | null) ?? null} WHERE id = ${userId}`;
  res.json(profileToApi(row));
}));

router.delete('/profiles/:id', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const rows = await sql`
    DELETE FROM patient_profiles WHERE id = ${req.params.id} AND account_id = ${req.user!.userId} AND relation <> 'self' RETURNING id`;
  if (!rows.length) { res.status(404).json({ error: 'Profile not found (your own profile cannot be removed)' }); return; }
  res.json({ ok: true });
}));

router.patch('/partner', requireAuth, handle(async (req, res) => {
  const { userId, role } = req.user!;
  if (role !== 'pharmacy' && role !== 'lab') { res.status(403).json({ error: 'Only for pharmacy and lab accounts' }); return; }
  const p = cleanPartner(role, req.body ?? {});
  const [row] = await sql`
    UPDATE partners SET name = ${p.name}, contact_name = ${p.contact_name}, licence_no = ${p.licence_no}, nabl_no = ${p.nabl_no},
      gstin = ${p.gstin}, phone = ${p.phone}, address = ${p.address}, city = ${p.city}, state = ${p.state}, pincode = ${p.pincode},
      lat = ${p.lat}, lng = ${p.lng}, hours = ${p.hours}, home_service = ${p.home_service}, radius_km = ${p.radius_km},
      tests = ${JSON.stringify(p.tests)}::jsonb, updated_at = NOW()
    WHERE user_id = ${userId} RETURNING *`;
  if (!row) { res.status(404).json({ error: 'Business details not found' }); return; }
  await sql`UPDATE users SET name = ${p.name}, phone = ${p.phone}, city = ${p.city}, state = ${p.state},
    license_number = ${p.licence_no ?? p.nabl_no} WHERE id = ${userId}`;
  res.json(partnerToApi(row));
}));

export default router;
