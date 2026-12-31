import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes, randomInt, randomUUID } from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import sql from '../db';
import { requireAuth, AuthPayload } from '../middleware/auth';
import { makeTokens, logLoginSession } from './auth';
import { maybeEncrypt, maybeDecrypt } from '../lib/crypto';
import { sendMail, emailCodeEmail, newPartnerSignupEmail, newBookingDoctorEmail } from '../lib/mailer';
import { waNewBookingDoctor } from '../lib/whatsapp';
import { callPath } from '../lib/calls';
import { findNearbyDoctors, findRemoteDoctors, requestExpiry, windowEnd, type NearbyDoctor } from '../lib/careMatch';
import { addRemotePair, firstCallWave, sendToDoctors, widenRequest, fallbackAfterMin, WIDEN_EVERY_SEC, CARE_MODES, CARE_WINDOWS } from '../lib/careFlow';
import { notifyUser } from '../lib/realtime';
import { photoUrl } from '../lib/doctorPhoto';
import { addNotification, notifyClinicDesk } from '../lib/notify';
import { newPartnerOrderEmail, partnerOrderUpdateEmail } from '../lib/mailer';
import { findNearbyPartners, splitTests, matchTests } from '../lib/partnerMatch';
import { creditSignup } from '../lib/referrals';
import { sendPush } from '../lib/push';
import { alertClinicTeam } from './clinicPartners';
import { fileLink, putFile, sniffType, storageReady } from '../lib/storage';
import { istDateStr } from './appointments';
import { openConsultOrder, testNames } from '../lib/consultTests';
import { cleanRows, summary, saveFormat, nextReportNo, nextSampleNo, loadBench, headerOf, benchFor, type LabRow } from '../lib/labBench';
import { sameName } from '../lib/names';

// Accounts for patients, pharmacies and labs: sign-up with an emailed code,
// password reset (for every account), patient family profiles and the
// pharmacy / lab business details. Clinic staff use /auth as before.
const router = Router();

const KINDS = ['patient', 'pharmacy', 'lab'] as const;
type Kind = (typeof KINDS)[number];
const RELATIONS = ['self', 'spouse', 'child', 'parent', 'sibling', 'other'];
/**
 * Clearly two different people: both names known and the first names differ.
 * "Ravi Das" / "R. Das" / "Ravindra Das" are NOT clearly different (an initial or a
 * shorter form of the same first name), nor is an empty or "Walk-in Patient" name.
 */
function clearlyDifferent(a: string, b: string): boolean {
  const first = (x: string) => x.toLowerCase().replace(/\b(mr|mrs|ms|miss|smt|shri|sri|dr|master|baby|late)\b\.?/g, ' ')
    .replace(/[^a-zऀ-෿ ]+/g, ' ').split(/\s+/).filter(Boolean)[0] ?? '';
  const x = first(a), y = first(b);
  if (x.length < 3 || y.length < 3) return false;
  if (['patient', 'walk', 'unknown', 'baby'].includes(x) || ['patient', 'walk', 'unknown', 'baby'].includes(y)) return false;
  return !x.startsWith(y) && !y.startsWith(x);
}

/**
 * Until 15 Dec 2026 (02:40 IST) a prescription link opened on a shared family mobile
 * filed the record under the account holder's own profile, even when it was someone
 * else's. Put those back: each such record goes to the family member with that name,
 * made if they aren't in the account yet. Only records that came in through a link
 * before the fix, under the account holder's own profile, with a clearly different
 * name; never a record the patient placed by hand. Returns who got records.
 */
const LINK_FIX_AT = '2026-12-14T21:30:00Z';
async function refileMisfiled(accountId: number): Promise<{ profileId: string; name: string; isNew: boolean }[]> {
  const rows = await sql`
    SELECT pl.patient_id, pp.id AS self_id, pp.name AS self_name,
           p.name AS rec_name, p.age, p.gender, p.blood_group, p.allergies, p.phone
    FROM patient_links pl
    JOIN patient_profiles pp ON pp.id = pl.profile_id AND pp.account_id = pl.account_id AND pp.relation = 'self'
    JOIN patients p ON p.id = pl.patient_id AND p.deleted_at IS NULL
    WHERE pl.account_id = ${accountId} AND pl.moved_by_hand = false
      AND EXISTS (SELECT 1 FROM patient_login_links l
                  WHERE l.account_id = pl.account_id AND l.patient_id = pl.patient_id
                    AND l.used_at IS NOT NULL AND l.used_at < ${LINK_FIX_AT}::timestamptz)`;
  const misfiled = rows.filter(r => clearlyDifferent(maybeDecrypt(r.self_name as string | null) ?? '', maybeDecrypt(r.rec_name as string | null) ?? ''));
  if (!misfiled.length) return [];
  const profiles = (await sql`SELECT id, relation, name FROM patient_profiles WHERE account_id = ${accountId}`)
    .map(pr => ({ id: String(pr.id), relation: String(pr.relation), name: maybeDecrypt(pr.name as string | null) ?? '' }));
  const moved: { profileId: string; name: string; isNew: boolean }[] = [];
  for (const r of misfiled) {
    const name = maybeDecrypt(r.rec_name as string | null) ?? '';
    let target = profiles.find(pr => pr.relation !== 'self' && sameName(pr.name, name));
    let isNew = false;
    if (!target) {
      if (profiles.length >= MAX_PROFILES) continue;   // account full: leave it for the patient to place by hand
      const id = `pp-${randomUUID()}`;
      const sex = SEXES.includes(String(r.gender)) ? String(r.gender) : null;
      await sql`
        INSERT INTO patient_profiles (id, account_id, relation, name, age, sex, blood_group, allergies, phone)
        VALUES (${id}, ${accountId}, 'other', ${maybeEncrypt(name)}, ${r.age == null ? null : Number(r.age)}, ${sex},
                ${(r.blood_group as string | null) ?? null}, ${JSON.stringify(Array.isArray(r.allergies) ? r.allergies : [])}::jsonb,
                ${maybeEncrypt(maybeDecrypt(r.phone as string | null) ?? null)})`;
      target = { id, relation: 'other', name };
      profiles.push(target);
      isNew = true;
    }
    // Only if it is still where the old link put it (another request may have moved it meanwhile).
    const done = await sql`
      UPDATE patient_links SET profile_id = ${target.id}
      WHERE account_id = ${accountId} AND patient_id = ${r.patient_id} AND profile_id = ${r.self_id} AND moved_by_hand = false
      RETURNING patient_id`;
    if (done.length && !moved.some(m => m.profileId === target!.id)) moved.push({ profileId: target.id, name: target.name, isNew });
  }
  return moved;
}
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
  // Health card: long-term conditions, someone to call, and what the QR's emergency page shows.
  if (b.conditions !== undefined) {
    out.conditions = Array.isArray(b.conditions) ? [...new Set(b.conditions.map(a => str(a, 80)).filter(Boolean))].slice(0, 20) : [];
  }
  if (b.emergencyName !== undefined) out.emergency_name = str(b.emergencyName, 80) || null;
  if (b.emergencyPhone !== undefined) {
    const ph = digits(b.emergencyPhone);
    if (ph && (ph.length < 10 || ph.length > 13)) fail('Enter a valid mobile number for the emergency contact');
    out.emergency_phone = ph || null;
  }
  if (b.cardMeds !== undefined) out.card_meds = b.cardMeds === true;
  if (b.cardOff !== undefined) out.card_off = b.cardOff === true;
  return out;
}

/** A pharmacy / lab's details. The map pin is required, except for a clinic's own shop (it uses the clinic's address). */
export function cleanPartner(kind: 'pharmacy' | 'lab', b: Record<string, unknown>, opts: { pinOptional?: boolean } = {}) {
  const name = str(b.name, 160);
  if (name.length < 2) fail(`Enter the ${kind === 'lab' ? 'lab' : 'pharmacy'} name`);
  const contactName = str(b.contactName, 120);
  if (contactName.length < 2) fail(kind === 'lab' ? 'Enter the name of the person in charge' : 'Enter the pharmacist’s name');
  const phone = digits(b.phone);
  if (phone.length < 10 || phone.length > 13) fail('Enter a valid phone number');
  const licenceNo = str(b.licenceNo, 80);
  // The licence is not required to start (shown as Unverified until added and checked) — a clinic's own pharmacy still needs it.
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
  if (!hasPin && !opts.pinOptional) fail(`Set the ${kind === 'lab' ? 'lab' : 'shop'}'s location — tap "Use my current location" while you are there`);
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

export function profileToApi(p: Record<string, any>) {
  return {
    id: p.id, relation: p.relation, name: maybeDecrypt(p.name) ?? '', dob: p.dob ? new Date(p.dob).toISOString().slice(0, 10) : null,
    age: p.dob ? Math.floor((Date.now() - new Date(p.dob).getTime()) / (365.25 * 86_400_000)) : p.age,
    sex: p.sex, bloodGroup: p.blood_group ?? '', allergies: p.allergies ?? [], phone: maybeDecrypt(p.phone) ?? '',
    healthId: p.health_id ?? '',
    conditions: Array.isArray(p.conditions) ? p.conditions : [],
    emergencyName: maybeDecrypt(p.emergency_name) ?? '', emergencyPhone: maybeDecrypt(p.emergency_phone) ?? '',
    cardMeds: p.card_meds !== false, cardOff: p.card_off === true,
  };
}

function partnerToApi(p: Record<string, any>) {
  return {
    kind: p.kind, name: p.name, contactName: p.contact_name ?? '', phone: p.phone ?? '', licenceNo: p.licence_no ?? '', nablNo: p.nabl_no ?? '',
    gstin: p.gstin ?? '', address: p.address ?? '', city: p.city ?? '', state: p.state ?? '', pincode: p.pincode ?? '',
    lat: p.lat ?? null, lng: p.lng ?? null, hours: p.hours ?? '', homeService: !!p.home_service,
    radiusKm: p.radius_km === null || p.radius_km === undefined ? null : Number(p.radius_km), tests: p.tests ?? [],
    // A clinic's own pharmacy / lab: uses the clinic's address (no map pin asked).
    inClinic: !!p.clinic_id,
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

// ─── Easier for patients: Google in one tap, and the hospital card ──────────
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
/** The Google account behind a sign-in (ID token or access token), verified with Google. */
async function googleIdentity(b: Record<string, unknown>): Promise<{ email: string; name: string } | null> {
  if (typeof b.idToken === 'string' && b.idToken) {
    try {
      const t = await googleClient.verifyIdToken({ idToken: b.idToken, audience: process.env.GOOGLE_CLIENT_ID });
      const p = t.getPayload();
      if (p?.email && p.email_verified !== false) return { email: p.email.toLowerCase(), name: p.name ?? '' };
    } catch { /* try the access token */ }
  }
  if (typeof b.accessToken === 'string' && b.accessToken) {
    try {
      const r = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: `Bearer ${b.accessToken}` } });
      if (r.ok) {
        const i = await r.json() as { email?: string; name?: string; email_verified?: boolean };
        if (i.email && i.email_verified !== false) return { email: i.email.toLowerCase(), name: i.name ?? '' };
      }
    } catch { /* not valid */ }
  }
  return null;
}

/**
 * Hospital records with this MRN, whatever its format: "MRN-0042", "BK1234",
 * "bk-1234" (spaces, dashes and letter case don't matter). Only a number typed
 * ("42") matches any MRN with that number. A second detail always picks the record.
 */
async function recordsByMrn(raw: string) {
  const norm = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!norm || norm.length > 24) fail('Enter the MRN on your hospital card, e.g. MRN-0042 or BK1234');
  // Letters then a number ("MRN1", "BK01234", "42"): the same letters and the same number, leading zeros aside.
  const m = /^([A-Z]*)(\d+)$/.exec(norm);
  const prefix = m ? m[1] : '';
  const num = m ? (m[2].replace(/^0+/, '') || '0') : '';
  return sql`
    SELECT p.id, p.clinic_id, p.name, p.phone, p.email, p.age, p.gender, p.blood_group, p.allergies, c.name AS clinic_name, o.name AS org_name
    FROM patients p LEFT JOIN clinics c ON c.id = p.clinic_id LEFT JOIN organizations o ON o.owner_id = c.owner_id
    WHERE p.deleted_at IS NULL AND p.mrn IS NOT NULL
      AND (UPPER(REGEXP_REPLACE(p.mrn, '[^A-Za-z0-9]', '', 'g')) = ${norm}
           OR (${!!m} AND UPPER(p.mrn) ~ '^[A-Z]*[^A-Z0-9]*[0-9]+$'
               AND (${prefix} = '' OR UPPER(REGEXP_REPLACE(p.mrn, '[^A-Za-z]', '', 'g')) = ${prefix})
               AND COALESCE(NULLIF(LTRIM(REGEXP_REPLACE(p.mrn, '[^0-9]', '', 'g'), '0'), ''), '0') = ${num}))
    LIMIT 300`;
}

/**
 * Link the hospital's records of this patient to the account: the MRN on the
 * card plus the mobile number the hospital has on file. The family member's
 * profile takes what it is missing (age, sex, phone, blood group, allergies)
 * from the record, so nobody types it twice.
 */
async function claimRecords(accountId: number, profileId: string, mrnRaw: string, phoneRaw: string) {
  const phone = digits(phoneRaw).slice(-10);
  if (phone.length !== 10) fail('Enter the 10-digit mobile number you gave the hospital');
  const rows = await recordsByMrn(mrnRaw);
  const mine = rows.filter(r => digits(maybeDecrypt(r.phone as string | null) ?? '').endsWith(phone));
  if (!mine.length) fail('No hospital record has that MRN and mobile number. Check the number on your card, or ask the hospital which mobile number they have.');
  for (const r of mine) {
    await sql`INSERT INTO patient_links (account_id, patient_id, profile_id, clinic_id) VALUES (${accountId}, ${r.id}, ${profileId}, ${r.clinic_id}) ON CONFLICT DO NOTHING`;
  }
  const r0 = mine[0];
  const sex = ['M', 'F', 'Other'].includes(String(r0.gender)) ? String(r0.gender) : null;
  const allergies = Array.isArray(r0.allergies) ? r0.allergies : [];
  await sql`
    UPDATE patient_profiles SET
      age = COALESCE(age, ${r0.age == null ? null : Number(r0.age)}),
      sex = COALESCE(NULLIF(sex, ''), ${sex}),
      blood_group = COALESCE(NULLIF(blood_group, ''), ${(r0.blood_group as string | null) ?? null}),
      phone = COALESCE(phone, ${maybeEncrypt(phone)}),
      allergies = CASE WHEN allergies = '[]'::jsonb THEN ${JSON.stringify(allergies)}::jsonb ELSE allergies END,
      updated_at = NOW()
    WHERE id = ${profileId} AND account_id = ${accountId}`;
  await sql`UPDATE users SET phone = COALESCE(NULLIF(phone, ''), ${phone}) WHERE id = ${accountId}`;
  return { linked: mine.length, hospitals: [...new Set(mine.map(r => (r.org_name as string) || (r.clinic_name as string) || 'Hospital'))] };
}

/** A new patient account from their Google account: no form, no code. Optionally opens their hospital records too. */
router.post('/google-signup', handle(async (req, res) => {
  const b = req.body ?? {};
  const g = await googleIdentity(b);
  if (!g) { res.status(401).json({ error: 'Google sign-in did not work. Please try again.' }); return; }
  const [taken] = await sql`SELECT id FROM users WHERE email = ${g.email}`;
  if (taken) { res.status(409).json({ error: 'This Google account already has a Vyasa account — use Continue with Google to sign in.', exists: true }); return; }
  const name = str(g.name, 120) || g.email.split('@')[0];
  const phone = digits(b.phone).slice(-10);
  const [user] = await sql`
    INSERT INTO users (name, email, password_hash, role, phone, approval_status, public_profile_enabled, accepting_patients, show_in_directory, password_set)
    VALUES (${name}, ${g.email}, ${await bcrypt.hash(randomUUID(), 10)}, 'patient', ${phone || null}, 'approved', false, false, false, false)
    RETURNING id, name, email, role, approval_status`;
  await creditSignup(Number(user.id), b.refCode, b.refSource);
  const profileId = `pp-${randomUUID()}`;
  await sql`
    INSERT INTO patient_profiles (id, account_id, relation, name, phone)
    VALUES (${profileId}, ${user.id}, 'self', ${maybeEncrypt(name)}, ${maybeEncrypt(phone || null)})`;
  // Came with a hospital card: open those records now (a wrong number just skips this).
  let records: { linked: number; hospitals: string[] } | null = null;
  if (b.mrn && phone) { try { records = await claimRecords(Number(user.id), profileId, String(b.mrn), phone); } catch { records = null; } }
  const payload: AuthPayload = { userId: user.id, email: user.email, role: 'patient', clinicId: '', name: user.name, approvalStatus: user.approval_status };
  const { accessToken, refreshToken } = makeTokens(payload);
  await sql`INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (${user.id}, ${refreshToken}, ${new Date(Date.now() + 30 * 86_400_000).toISOString()})`;
  logLoginSession(req, { id: user.id, name: user.name, email: user.email, role: 'patient' }).catch(() => {});
  res.status(201).json({ accessToken, refreshToken, records,
    user: { id: user.id, name: user.name, email: user.email, role: 'patient', clinicId: '', approvalStatus: user.approval_status } });
}));

/**
 * The clinic's sign-in link (sent with the prescription): signs the patient in
 * and opens their records. No account yet? One is made from the hospital record
 * (or the patient account with the same mobile is used). Works once, 30 days.
 */
/** What a prescription link is for, without using it up: lets a signed-in patient add this person to their family. */
router.get('/link/:token/peek', handle(async (req, res) => {
  const hash = createHash('sha256').update(String(req.params.token ?? '')).digest('hex');
  const [l] = await sql`SELECT patient_id, used_at, expires_at FROM patient_login_links WHERE token_hash = ${hash}`;
  if (!l) { res.json({ status: 'invalid' }); return; }
  if (l.used_at) { res.json({ status: 'used' }); return; }
  if (new Date(l.expires_at).getTime() < Date.now()) { res.json({ status: 'expired' }); return; }
  const [p] = await sql`
    SELECT p.name, p.age, p.gender, c.name AS clinic_name FROM patients p LEFT JOIN clinics c ON c.id = p.clinic_id
    WHERE p.id = ${l.patient_id} AND p.deleted_at IS NULL`;
  if (!p) { res.json({ status: 'invalid' }); return; }
  res.json({ status: 'ok', name: maybeDecrypt(p.name as string | null) ?? 'Patient', age: p.age == null ? null : Number(p.age),
    sex: p.gender ?? null, clinicName: (p.clinic_name as string) ?? '' });
}));

/**
 * A signed-in patient opens a family member's prescription link: the record joins THEIR account
 * (an existing family member, or a new one) instead of signing them into a separate account.
 */
router.post('/link/:token/add-to-family', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const me = req.user!.userId;
  const hash = createHash('sha256').update(String(req.params.token ?? '')).digest('hex');
  const [l] = await sql`SELECT * FROM patient_login_links WHERE token_hash = ${hash}`;
  if (!l) { res.status(404).json({ error: 'This link is not valid. Ask the clinic to send it again.' }); return; }
  if (l.used_at) { res.status(410).json({ error: 'This link was already used. Ask the clinic to send a new one.', used: true }); return; }
  if (new Date(l.expires_at).getTime() < Date.now()) { res.status(410).json({ error: 'This link has expired. Ask the clinic to send a new one.' }); return; }
  const [p] = await sql`SELECT id, clinic_id, name, phone, age, gender, blood_group, allergies FROM patients WHERE id = ${l.patient_id} AND deleted_at IS NULL`;
  if (!p) { res.status(404).json({ error: 'This record is no longer available.' }); return; }
  const name = maybeDecrypt(p.name as string | null) ?? 'Patient';
  const b = (req.body ?? {}) as Record<string, unknown>;
  // Already in this account: just open it.
  const [have] = await sql`SELECT profile_id FROM patient_links WHERE account_id = ${me} AND patient_id = ${p.id}`;
  let profileId = (have?.profile_id as string | null) ?? null;
  let isNew = false;
  if (!profileId) {
    const wanted = str(b.profileId, 80);
    if (wanted) {
      const [pr] = await sql`SELECT id FROM patient_profiles WHERE id = ${wanted} AND account_id = ${me}`;
      if (!pr) fail('Choose someone in your family');
      profileId = String(pr.id);
    } else {
      const relation = RELATIONS.includes(str(b.relation, 20)) && str(b.relation, 20) !== 'self' ? str(b.relation, 20) : 'other';
      const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM patient_profiles WHERE account_id = ${me}`;
      if (n >= MAX_PROFILES) fail(`An account can hold up to ${MAX_PROFILES} people`);
      profileId = `pp-${randomUUID()}`;
      isNew = true;
      const sex = ['M', 'F', 'Other'].includes(String(p.gender)) ? String(p.gender) : null;
      const phone = digits(maybeDecrypt(p.phone as string | null) ?? '').slice(-10);
      await sql`
        INSERT INTO patient_profiles (id, account_id, relation, name, age, sex, blood_group, allergies, phone)
        VALUES (${profileId}, ${me}, ${relation}, ${maybeEncrypt(name)}, ${p.age == null ? null : Number(p.age)}, ${sex},
                ${(p.blood_group as string | null) ?? null}, ${JSON.stringify(Array.isArray(p.allergies) ? p.allergies : [])}::jsonb, ${maybeEncrypt(phone || null)})`;
    }
    await sql`
      INSERT INTO patient_links (account_id, patient_id, profile_id, clinic_id, moved_by_hand)
      VALUES (${me}, ${p.id}, ${profileId}, ${p.clinic_id}, true) ON CONFLICT DO NOTHING`;
  }
  const used = await sql`UPDATE patient_login_links SET used_at = NOW(), account_id = ${me} WHERE token_hash = ${hash} AND used_at IS NULL RETURNING token_hash`;
  if (!used.length) { res.status(410).json({ error: 'This link was already used.', used: true }); return; }
  const [pr] = await sql`SELECT id, relation, name FROM patient_profiles WHERE id = ${profileId}`;
  res.json({ profile: { id: String(pr.id), name: maybeDecrypt(pr.name as string | null) ?? name, relation: String(pr.relation), isNew } });
}));

router.post('/link/:token', handle(async (req, res) => {
  const hash = createHash('sha256').update(String(req.params.token ?? '')).digest('hex');
  const [l] = await sql`SELECT * FROM patient_login_links WHERE token_hash = ${hash}`;
  if (!l) { res.status(404).json({ error: 'This link is not valid. Ask the clinic to send it again.' }); return; }
  if (l.used_at) { res.status(410).json({ error: 'This link was already used. Sign in with your mobile number and password, or ask the clinic for a new link.', used: true }); return; }
  if (new Date(l.expires_at).getTime() < Date.now()) { res.status(410).json({ error: 'This link has expired. Ask the clinic to send a new one.' }); return; }
  const [p] = await sql`SELECT id, clinic_id, name, phone, age, gender, blood_group, allergies, email FROM patients WHERE id = ${l.patient_id} AND deleted_at IS NULL`;
  if (!p) { res.status(404).json({ error: 'This record is no longer available.' }); return; }
  const phone = digits(maybeDecrypt(p.phone as string | null) ?? '').slice(-10);
  const name = maybeDecrypt(p.name as string | null) ?? 'Patient';
  // Already linked to an account? Else a patient account with this mobile? Else a new one.
  let [acct] = await sql`
    SELECT u.id, u.name, u.email, u.approval_status, u.password_set, pl.profile_id FROM patient_links pl JOIN users u ON u.id = pl.account_id
    WHERE pl.patient_id = ${p.id} AND u.role = 'patient' AND u.approval_status = 'approved' ORDER BY pl.created_at ASC LIMIT 1`;
  if (!acct && phone.length === 10) {
    [acct] = await sql`
      SELECT id, name, email, approval_status, password_set, NULL AS profile_id FROM users
      WHERE role = 'patient' AND approval_status = 'approved' AND REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ${'%' + phone}
      ORDER BY created_at ASC LIMIT 1`;
  }
  let profileId = (acct?.profile_id as string | null) ?? null;
  if (!acct) {
    const email = `p${phone || randomUUID().slice(0, 8)}-${randomUUID().slice(0, 6)}@phone.vyasa.invalid`;
    [acct] = await sql`
      INSERT INTO users (name, email, password_hash, role, phone, approval_status, public_profile_enabled, accepting_patients, show_in_directory, password_set)
      VALUES (${name}, ${email}, ${await bcrypt.hash(randomUUID(), 10)}, 'patient', ${phone || null}, 'approved', false, false, false, false)
      RETURNING id, name, email, approval_status, password_set`;
  }
  // Which person in the account is this record? Families often share one mobile, so the
  // record goes to the profile with the same name — the account holder's own, or a family
  // member's — and a new family profile is made for someone not there yet. Never silently
  // into the account holder's own profile under someone else's name.
  let profileNote: { id: string; name: string; relation: string; isNew: boolean } | null = null;
  if (profileId) {
    // Already linked — by an old link, perhaps under the wrong person: put it right first.
    try {
      await refileMisfiled(Number(acct.id));
      const [now] = await sql`SELECT profile_id FROM patient_links WHERE account_id = ${acct.id} AND patient_id = ${p.id}`;
      if (now?.profile_id) profileId = String(now.profile_id);
    } catch (e) { console.error('[portal link refile]', e); }
    // Say whose record it is, so the app opens that family member.
    const [pr] = await sql`SELECT id, relation, name FROM patient_profiles WHERE id = ${profileId} AND account_id = ${acct.id}`;
    if (pr) profileNote = { id: String(pr.id), name: maybeDecrypt(pr.name as string | null) ?? name, relation: String(pr.relation), isNew: false };
  }
  if (!profileId) {
    const profiles = await sql`SELECT id, relation, name FROM patient_profiles WHERE account_id = ${acct.id} ORDER BY (relation = 'self') DESC, created_at ASC`;
    const same = profiles.find(pr => sameName(maybeDecrypt(pr.name as string | null) ?? '', name));
    const self = profiles.find(pr => pr.relation === 'self');
    if (same) {
      profileId = String(same.id);
      profileNote = { id: profileId, name: maybeDecrypt(same.name as string | null) ?? name, relation: String(same.relation), isNew: false };
    } else {
      const relation = self ? 'other' : 'self';
      profileId = `pp-${randomUUID()}`;
      const sex = ['M', 'F', 'Other'].includes(String(p.gender)) ? String(p.gender) : null;
      await sql`
        INSERT INTO patient_profiles (id, account_id, relation, name, age, sex, blood_group, allergies, phone)
        VALUES (${profileId}, ${acct.id}, ${relation}, ${maybeEncrypt(name)}, ${p.age == null ? null : Number(p.age)}, ${sex},
                ${(p.blood_group as string | null) ?? null}, ${JSON.stringify(Array.isArray(p.allergies) ? p.allergies : [])}::jsonb, ${maybeEncrypt(phone || null)})`;
      profileNote = { id: profileId, name, relation, isNew: true };
    }
  }
  await sql`INSERT INTO patient_links (account_id, patient_id, profile_id, clinic_id) VALUES (${acct.id}, ${p.id}, ${profileId}, ${p.clinic_id}) ON CONFLICT DO NOTHING`;
  const used = await sql`UPDATE patient_login_links SET used_at = NOW(), account_id = ${acct.id} WHERE token_hash = ${hash} AND used_at IS NULL RETURNING token_hash`;
  if (!used.length) { res.status(410).json({ error: 'This link was already used.', used: true }); return; }
  const email = String(acct.email);
  const payload: AuthPayload = { userId: Number(acct.id), email, role: 'patient', clinicId: '', name: acct.name as string, approvalStatus: 'approved' };
  const { accessToken, refreshToken } = makeTokens(payload);
  await sql`INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (${acct.id}, ${refreshToken}, ${new Date(Date.now() + 30 * 86_400_000).toISOString()})`;
  logLoginSession(req, { id: Number(acct.id), name: acct.name as string, email, role: 'patient' }).catch(() => {});
  res.json({
    accessToken, refreshToken, passwordSet: acct.password_set !== false, phone: phone || null,
    // Whose record this is in the account (a family member's, when the mobile is shared).
    profile: profileNote,
    signInWith: /\.invalid$/i.test(email) ? (phone || null) : email,
    user: { id: Number(acct.id), name: acct.name, email, role: 'patient', clinicId: '', approvalStatus: 'approved' },
  });
}));

/** A patient chooses a password (and their mobile number) to sign in next time. */
router.post('/password', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const me = req.user!.userId;
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (password.length < 6 || password.length > 100) fail('Choose a password of at least 6 characters');
  const [u] = await sql`SELECT password_hash, password_set, phone FROM users WHERE id = ${me}`;
  // Changing an existing password needs the current one; a first password does not.
  if (u.password_set !== false) {
    const current = typeof req.body?.current === 'string' ? req.body.current : '';
    if (!current || !(await bcrypt.compare(current, u.password_hash as string))) fail('Your current password is not right');
  }
  const phone = digits(req.body?.phone).slice(-10);
  if (phone && phone.length !== 10) fail('Enter a 10-digit mobile number');
  if (phone) {
    const [other] = await sql`SELECT id FROM users WHERE id <> ${me} AND REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ${'%' + phone} AND approval_status <> 'deleted' LIMIT 1`;
    if (other) fail('That mobile number is used by another account. Use your email to sign in instead, or ask us for help.');
  }
  await sql`UPDATE users SET password_hash = ${await bcrypt.hash(password, 12)}, password_set = true, phone = COALESCE(${phone || null}, phone) WHERE id = ${me}`;
  res.json({ ok: true });
}));

/** A signed-in patient adds their hospital records: MRN + the mobile number the hospital has. */
router.post('/claim-record', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const me = req.user!.userId;
  const b = req.body ?? {};
  let [profile] = typeof b.profileId === 'string' && b.profileId
    ? await sql`SELECT id FROM patient_profiles WHERE id = ${b.profileId} AND account_id = ${me}`
    : await sql`SELECT id FROM patient_profiles WHERE account_id = ${me} AND relation = 'self' ORDER BY created_at ASC LIMIT 1`;
  if (!profile && typeof b.profileId === 'string' && b.profileId) fail('Choose whose records these are');
  if (!profile) {
    // An account without its own profile yet: make it from the account's name.
    const [u] = await sql`SELECT name FROM users WHERE id = ${me}`;
    [profile] = await sql`INSERT INTO patient_profiles (id, account_id, relation, name) VALUES (${`pp-${randomUUID()}`}, ${me}, 'self', ${maybeEncrypt(String(u?.name ?? 'Me'))}) RETURNING id`;
  }
  res.json(await claimRecords(me, profile.id as string, str(b.mrn, 20), str(b.phone, 20)));
}));

/** A pharmacy / lab whose verification failed fixes its licence and sends it for review again. */
router.post('/partner/resubmit', requireAuth, handle(async (req, res) => {
  const { userId, role } = req.user!;
  if (role !== 'pharmacy' && role !== 'lab') { res.status(403).json({ error: 'For pharmacies and labs' }); return; }
  const [p] = await sql`SELECT p.name, p.licence_no, p.nabl_no, u.approval_status FROM partners p JOIN users u ON u.id = p.user_id WHERE p.user_id = ${userId}`;
  if (!p) fail('Shop not found');
  if (p.approval_status !== 'rejected') { res.json({ ok: true, approvalStatus: p.approval_status }); return; }
  if (!p.licence_no && !p.nabl_no) fail('Add your licence number first');
  const [doc] = await sql`SELECT 1 AS x FROM doctor_documents WHERE user_id = ${userId} AND kind = 'registration' LIMIT 1`;
  if (!doc) fail('Upload your licence first');
  await sql`UPDATE users SET approval_status = 'pending', rejection_reason = NULL WHERE id = ${userId}`;
  const admins = await sql`SELECT id FROM users WHERE role = 'superadmin'`;
  for (const a of admins) {
    await sql`INSERT INTO notifications (user_id, type, title, message, link) VALUES (${a.id}, 'approval', 'Applied again', ${`${p.name} corrected its licence and applied again.`}, '/crm/approvals')`.catch(() => {});
  }
  res.json({ ok: true, approvalStatus: 'pending' });
}));

// ─── POST /portal/mrn-login — sign in with the MRN from the hospital card ────
// The patient gives the MRN number and one more detail on the hospital's
// record: last name, phone or email. A health record is private, so that
// alone never opens the account: a one-time code goes to the account's email
// (or the patient types their password). MRNs repeat across hospitals, so the
// second detail is what picks the record.
const MRN_MASK = (e: string) => e.replace(/^(.)(.*)(.@.*)$/, (_m, a: string, mid: string, b: string) => `${a}${'•'.repeat(Math.min(6, mid.length))}${b}`);
router.post('/mrn-login', handle(async (req, res) => {
  const b = req.body ?? {};
  const who = str(b.who, 160).toLowerCase();
  if (who.length < 2) fail('Enter your last name, phone number or email');
  const whoDigits = digits(who);
  const rows = await recordsByMrn(str(b.mrn, 30));
  const matched = rows.filter(r => {
    if (who.includes('@')) return String(r.email ?? '').toLowerCase() === who;
    if (whoDigits.length >= 10) return digits(maybeDecrypt(r.phone as string | null) ?? '').endsWith(whoDigits.slice(-10));
    const name = (maybeDecrypt(r.name as string | null) ?? '').toLowerCase().replace(/[^a-z\s]/g, ' ').trim().split(/\s+/);
    return name.length > 0 && name[name.length - 1] === who.replace(/[^a-z]/g, '');
  });
  if (!matched.length) { res.status(404).json({ error: 'No patient record matches that MRN and detail. Check the number on your hospital card.' }); return; }
  // The person's own account first: a relative may also have added this record to their family list.
  const linkedAccounts = await sql`
    SELECT DISTINCT u.id, u.name, u.email, u.role, u.password_hash, u.approval_status, (pp.relation = 'self') AS own
    FROM patient_links pl JOIN users u ON u.id = pl.account_id LEFT JOIN patient_profiles pp ON pp.id = pl.profile_id
    WHERE pl.patient_id = ANY(${matched.map(m => m.id as string)}::text[]) AND u.role = 'patient' AND u.approval_status = 'approved'`;
  const own = linkedAccounts.filter(a => a.own);
  const accounts = [...new Map((own.length ? own : linkedAccounts).map(a => [a.id, a])).values()];
  if (!accounts.length) {
    res.json({ noAccount: true, message: 'We found your hospital record. Create your free account in one tap with Google and your records open straight away.' });
    return;
  }
  if (accounts.length > 1) { res.status(409).json({ error: 'More than one account matches. Sign in with your email and password instead.' }); return; }
  const u = accounts[0];
  const email = String(u.email ?? '');
  const realEmail = !!email && !/\.invalid$/i.test(email);
  const issue = async () => {
    const payload: AuthPayload = { userId: Number(u.id), email, role: 'patient', clinicId: '', name: u.name as string, approvalStatus: u.approval_status as string };
    const { accessToken, refreshToken } = makeTokens(payload);
    await sql`INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (${u.id}, ${refreshToken}, ${new Date(Date.now() + 30 * 86_400_000).toISOString()})`;
    logLoginSession(req, { id: Number(u.id), name: u.name as string, email, role: 'patient' }).catch(() => {});
    res.json({ accessToken, refreshToken, user: { id: Number(u.id), name: u.name, email, role: 'patient', clinicId: '', approvalStatus: u.approval_status } });
  };
  if (typeof b.password === 'string' && b.password) {
    if (!u.password_hash || !(await bcrypt.compare(b.password, u.password_hash as string))) fail('That password is not right');
    return issue();
  }
  if (typeof b.code === 'string' && b.code) {
    if (!realEmail || !(await useCode(email, 'login', str(b.code, 6)))) fail('That code is wrong or has expired. Ask for a new one.');
    return issue();
  }
  if (!realEmail) { res.json({ needPassword: true }); return; }
  const [recent] = await sql`SELECT MAX(created_at) AS last, COUNT(*)::int AS n FROM email_codes WHERE email = ${email} AND purpose = 'login' AND created_at > NOW() - INTERVAL '1 hour'`;
  if (recent?.last && Date.now() - new Date(recent.last).getTime() < 45_000) { res.json({ codeSent: true, to: MRN_MASK(email) }); return; }
  if (Number(recent?.n) >= 6) { res.status(429).json({ error: 'Too many codes asked for. Try again in an hour, or use your password.' }); return; }
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await sql`INSERT INTO email_codes (email, purpose, code_hash, expires_at) VALUES (${email}, 'login', ${hashCode(email, 'login', code)}, NOW() + make_interval(mins => ${CODE_MINUTES}))`;
  const mail = emailCodeEmail(code, 'login', 'mrn');
  sendMail(email, mail.subject, mail.html);
  res.json({ codeSent: true, to: MRN_MASK(email) });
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

  await creditSignup(Number(user.id), b.refCode, b.refSource);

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

// ─── Patients by email code only: no password to make up ────────────────────
// Used by the consult form's last step (a signed-out visitor) and "Email me a sign-in code".
// The code proves the email is theirs; a password can be chosen later ("Forgot password").
// Patient accounts only: a doctor's, clinic's or partner's email never signs in this way.

/** POST /portal/quick-code — { email, intent?: 'signin' } → a 6-digit code: sign-in if the account exists, sign-up if not. */
router.post('/quick-code', handle(async (req, res) => {
  const email = str(req.body?.email, 160).toLowerCase();
  if (!emailOk(email)) fail('Enter a valid email address');
  const [user] = await sql`SELECT id, role FROM users WHERE email = ${email}`;
  if (user && user.role !== 'patient') {
    res.status(409).json({ error: 'This email is used for a doctor, clinic or partner account on Vyasa. Use another email for your patient account.' });
    return;
  }
  if (!user && req.body?.intent === 'signin') { res.status(404).json({ error: 'No Vyasa account uses this email yet.', noAccount: true }); return; }
  const purpose = user ? 'login' : 'signup';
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
  const mail = emailCodeEmail(code, purpose, 'email');
  sendMail(email, mail.subject, mail.html);
  res.json({ ok: true, existing: !!user });
}));

/**
 * POST /portal/quick-verify — { email, code, name?, phone?, age?, sex? } → signed in.
 * An existing patient is signed in (their details are left as they are). A new email makes the
 * account: the name is needed; mobile, age and sex fill their own profile when given.
 */
router.post('/quick-verify', handle(async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const email = str(b.email, 160).toLowerCase();
  if (!emailOk(email)) fail('Enter a valid email address');
  const code = str(b.code, 6);
  const signIn = async (u: Record<string, any>, isNew: boolean) => {
    const payload: AuthPayload = { userId: Number(u.id), email: u.email, role: 'patient', clinicId: '', name: u.name, approvalStatus: u.approval_status };
    const { accessToken, refreshToken } = makeTokens(payload);
    await sql`INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (${u.id}, ${refreshToken}, ${new Date(Date.now() + 30 * 86_400_000).toISOString()})`;
    logLoginSession(req, { id: Number(u.id), name: u.name, email: u.email, role: 'patient' }).catch(() => {});
    res.status(isNew ? 201 : 200).json({ accessToken, refreshToken, isNew,
      user: { id: u.id, name: u.name, email: u.email, role: 'patient', clinicId: '', approvalStatus: u.approval_status } });
  };
  const [user] = await sql`SELECT id, name, email, role, approval_status FROM users WHERE email = ${email}`;
  if (user) {
    if (user.role !== 'patient') fail('This email is used for a doctor, clinic or partner account on Vyasa. Use another email for your patient account.');
    if (user.approval_status === 'suspended') { res.status(403).json({ error: 'This account has been blocked. Please contact support@vyasaa.com.' }); return; }
    if (!(await useCode(email, 'login', code))) fail('That code is wrong or has expired. Ask for a new one.');
    return signIn(user, false);
  }
  // A new patient: check the details before using up the code, so a typo doesn't cost a new code.
  const details = cleanProfile({ name: b.name, phone: b.phone, ...(b.age !== undefined && b.age !== '' ? { age: b.age } : {}), ...(b.sex ? { sex: b.sex } : {}) }, true);
  if (!details.name) fail('Enter your full name');
  if (!(await useCode(email, 'signup', code))) fail('That code is wrong or has expired. Ask for a new one.');
  const name = details.name as string;
  const phone = (details.phone as string | null | undefined) ?? null;
  let created: Record<string, any>;
  try {
    [created] = await sql`
      INSERT INTO users (name, email, password_hash, role, phone, approval_status, public_profile_enabled, accepting_patients, show_in_directory, password_set)
      VALUES (${name}, ${email}, ${await bcrypt.hash(randomUUID(), 10)}, 'patient', ${phone}, 'approved', false, false, false, false)
      RETURNING id, name, email, role, approval_status`;
  } catch {
    res.status(409).json({ error: 'This email already has a Vyasa account. Ask for a new code to sign in.' }); return;
  }
  await creditSignup(Number(created.id), b.refCode, b.refSource);
  await sql`
    INSERT INTO patient_profiles (id, account_id, relation, name, age, sex, phone)
    VALUES (${`pp-${randomUUID()}`}, ${created.id}, 'self', ${maybeEncrypt(name)}, ${(details.age as number | undefined) ?? null},
            ${(details.sex as string | undefined) ?? null}, ${maybeEncrypt(phone)})`;
  return signIn(created, true);
}));

// ─── POST /portal/reset-password — for every kind of account ────────────────
// ─── Unfinished consult forms (signed-out visitors) ──────────────────────────
// Saved when the visitor agrees and taps "Yes, send", and again when they give an email at the last step.
// The token is the only key: it opens the form again from the reminder email.
const DRAFT_TOKEN = /^[A-Za-z0-9_-]{24,64}$/;

/** POST /portal/consult-draft — { token?, form, email? } → { token } */
router.post('/consult-draft', handle(async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const form = b.form && typeof b.form === 'object' && !Array.isArray(b.form) ? JSON.stringify(b.form) : '';
  if (!form || form.length > 6000) fail('Nothing to save');
  const email = str(b.email, 160).toLowerCase();
  const mail = emailOk(email) ? email : null;
  const g = (b.form as { g?: { phone?: unknown } }).g;
  const hasPhone = String(g?.phone ?? '').replace(/\D/g, '').length >= 10;
  const given = typeof b.token === 'string' && DRAFT_TOKEN.test(b.token) ? b.token : '';
  if (given) {
    const [row] = await sql`
      UPDATE consult_drafts SET form = ${maybeEncrypt(form)}, email = COALESCE(${mail}, email), has_phone = ${hasPhone}, updated_at = NOW()
      WHERE token = ${given} AND done_at IS NULL RETURNING token`;
    if (row) { res.json({ token: given }); return; }
  }
  const token = randomBytes(24).toString('base64url');
  await sql`INSERT INTO consult_drafts (token, form, email, has_phone) VALUES (${token}, ${maybeEncrypt(form)}, ${mail}, ${hasPhone})`;
  res.json({ token });
}));

/** GET /portal/consult-draft/:token — the saved form, to continue it (from the reminder email). */
router.get('/consult-draft/:token', handle(async (req, res) => {
  const token = String(req.params.token ?? '');
  const [row] = DRAFT_TOKEN.test(token) ? await sql`
    SELECT form FROM consult_drafts cd WHERE cd.token = ${token} AND cd.done_at IS NULL
      AND cd.created_at > NOW() - INTERVAL '30 days'
      -- Sent since from that email's account (any way): the link is used up, so it can never send twice.
      AND NOT EXISTS (
        SELECT 1 FROM care_requests cr JOIN users u ON u.id = cr.account_id
        WHERE cd.email IS NOT NULL AND lower(u.email) = cd.email AND cr.created_at >= cd.created_at)` : [];
  if (!row) { res.status(404).json({ error: 'This link has expired, or the request was already sent.' }); return; }
  let form: unknown = null;
  try { form = JSON.parse(maybeDecrypt(row.form as string) ?? 'null'); } catch { form = null; }
  if (!form) { res.status(404).json({ error: 'This link has expired, or the request was already sent.' }); return; }
  res.json({ form });
}));

/** POST /portal/consult-draft/:token/done — the request went to doctors: never remind. */
router.post('/consult-draft/:token/done', handle(async (req, res) => {
  const token = String(req.params.token ?? '');
  if (DRAFT_TOKEN.test(token)) await sql`UPDATE consult_drafts SET done_at = NOW() WHERE token = ${token} AND done_at IS NULL`;
  res.json({ ok: true });
}));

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
  const [u] = await sql`SELECT id, name, email, role, phone, approval_status, password_set, rejection_reason FROM users WHERE id = ${userId}`;
  if (!u) { res.status(404).json({ error: 'Account not found' }); return; }
  const account = { id: u.id, name: u.name, email: u.email, role: u.role, phone: u.phone ?? '', approvalStatus: u.approval_status,
    rejectionReason: u.approval_status === 'rejected' ? (u.rejection_reason ?? '') : '',
    // Opened from a doctor's login link: no password chosen yet.
    passwordSet: u.password_set !== false };
  if (role === 'patient') {
    // A family member's prescriptions filed under the account holder by an old link go to their own profile.
    let refiled: Awaited<ReturnType<typeof refileMisfiled>> = [];
    try { refiled = await refileMisfiled(Number(userId)); } catch (e) { console.error('[portal refile]', e); }
    const rows = await sql`SELECT * FROM patient_profiles WHERE account_id = ${userId} ORDER BY (relation = 'self') DESC, created_at ASC`;
    res.json({ account, profiles: rows.map(profileToApi), refiled }); return;
  }
  if (role === 'pharmacy' || role === 'lab') {
    const [p] = await sql`SELECT * FROM partners WHERE user_id = ${userId}`;
    // Opened from a clinic account: who is working, and whether they're staff (day-to-day work only) or a manager.
    const actingAs = req.user!.actorId ? { name: req.user!.actorName ?? '', level: req.user!.actorLevel ?? 'staff' } : null;
    res.json({ account, partner: p ? partnerToApi(p) : null, actingAs }); return;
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
      conditions = ${JSON.stringify(has('conditions') ? p.conditions : cur.conditions ?? [])}::jsonb,
      emergency_name = ${has('emergency_name') ? maybeEncrypt((p.emergency_name as string | null) ?? null) : cur.emergency_name},
      emergency_phone = ${has('emergency_phone') ? maybeEncrypt((p.emergency_phone as string | null) ?? null) : cur.emergency_phone},
      card_meds = ${has('card_meds') ? (p.card_meds as boolean) : cur.card_meds},
      card_off = ${has('card_off') ? (p.card_off as boolean) : cur.card_off},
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
  const [own] = await sql`SELECT clinic_id FROM partners WHERE user_id = ${userId}`;
  const p = cleanPartner(role, req.body ?? {}, { pinOptional: !!own?.clinic_id });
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

// ─── Bookings from the patient's account ─────────────────────────────────────
const todayIST = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);

function bookingToApi(b: Record<string, any>) {
  return {
    id: Number(b.id), status: b.status, date: b.preferred_date, time: b.preferred_time, reason: b.reason ?? '', notes: b.notes ?? '',
    patientName: b.patient_name, profileId: b.profile_id ?? null, createdAt: b.created_at,
    doctorName: b.doctor_name ?? '', specialty: b.specialty ?? '', doctorSlug: b.profile_slug ?? '',
    clinicName: b.org_name && b.org_name !== b.clinic_name ? `${b.org_name} — ${b.clinic_name}` : (b.clinic_name ?? ''),
    clinicAddress: b.clinic_address ?? '', clinicPhone: b.clinic_phone ?? '', fee: b.clinic_fee != null ? Number(b.clinic_fee) : null,
    consultationType: b.consultation_type ?? 'offline',
    // The call stays open until the doctor writes the prescription; then the consultation is done.
    // (A call in progress stays open even if the prescription is written meanwhile.)
    meetingLink: b.status === 'confirmed' && (!b.pay_pending || b.call_live) && (b.appt_status !== 'completed' || b.call_live) ? (b.meeting_link ?? '') : '',
    // The phone / video call inside Vyasa (no numbers shared) — once confirmed and paid if asked.
    callLink: b.status === 'confirmed' && (!b.pay_pending || b.call_live) && (b.appt_status !== 'completed' || b.call_live) && b.call_room ? callPath(String(b.call_room)) : '',
    // Consulted: the doctor wrote the prescription. Call ended: both were on the call, prescription to come.
    consulted: b.appt_status === 'completed',
    callEnded: Number(b.call_secs) > 0 && b.appt_status !== 'completed',
    // The doctor wants payment before the visit and hasn't marked it received yet.
    payPending: !!b.pay_pending,
  };
}

router.post('/bookings', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const accountId = req.user!.userId;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const slug = str(b.doctorSlug, 120);
  const date = str(b.date, 10), time = str(b.time, 5);
  const reason = str(b.reason, 300);
  // The doctor sees the problem on the booking, in the OPD and as the consultation's chief complaint.
  if (!reason) fail('Write the problem in a few words — the doctor sees it before the visit');
  // At the clinic, or a phone / video call at that time (only what the doctor takes).
  const consultType = b.consultationType === 'phone' ? 'phone' : b.consultationType === 'video' ? 'video' : 'offline';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) fail('Choose a date and time');
  if (date < todayIST()) fail('That date has passed — choose another');
  const [profile] = await sql`SELECT * FROM patient_profiles WHERE id = ${str(b.profileId, 80)} AND account_id = ${accountId}`;
  if (!profile) fail('Choose who the visit is for');
  const [doctor] = await sql`
    SELECT id, name, email, phone, remote_phone, remote_video FROM users
    WHERE profile_slug = ${slug} AND public_profile_enabled = true AND accepting_patients = true AND approval_status = 'approved'`;
  if (!doctor) { res.status(404).json({ error: 'This doctor is not taking bookings right now' }); return; }
  if ((consultType === 'phone' && doctor.remote_phone === false) || (consultType === 'video' && doctor.remote_video === false)) {
    fail(`This doctor isn't taking ${consultType} consults right now. Please book a clinic visit.`);
  }
  let clinicId: string | null = null;
  const wanted = str(b.clinicId, 80);
  if (wanted) {
    const [ok] = await sql`SELECT id FROM clinics WHERE id = ${wanted} AND id IN (SELECT doctor_clinics(${doctor.id}::int))`;
    if (!ok) fail('Choose one of the doctor’s clinics');
    clinicId = wanted;
  }
  const [taken] = await sql`
    SELECT id FROM booking_requests WHERE doctor_id = ${doctor.id} AND preferred_date = ${date} AND preferred_time = ${time}
      AND status IN ('pending', 'confirmed')`;
  if (taken) { res.status(409).json({ error: 'This time was just booked by someone else. Please choose another.' }); return; }
  const [twice] = await sql`
    SELECT id FROM booking_requests WHERE account_id = ${accountId} AND profile_id = ${profile.id} AND doctor_id = ${doctor.id}
      AND preferred_date = ${date} AND status IN ('pending', 'confirmed')`;
  if (twice) { res.status(409).json({ error: 'There is already a booking for this person with this doctor that day.' }); return; }
  const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM booking_requests WHERE account_id = ${accountId} AND status = 'pending'`;
  if (n >= 5) fail('You have 5 bookings waiting for confirmation. Wait for the clinics to reply before booking more.');

  const [acct] = await sql`SELECT email, phone FROM users WHERE id = ${accountId}`;
  const name = maybeDecrypt(profile.name as string) ?? '';
  const phone = maybeDecrypt(profile.phone as string | null) || (acct?.phone as string | null) || '';
  const age = profile.dob ? Math.floor((Date.now() - new Date(profile.dob).getTime()) / (365.25 * 86_400_000)) : (profile.age ?? null);
  const [row] = await sql`
    INSERT INTO booking_requests (doctor_id, clinic_id, patient_name, patient_phone, patient_email, patient_age, patient_gender,
                                  reason, preferred_date, preferred_time, account_id, profile_id, consultation_type)
    VALUES (${doctor.id}, ${clinicId}, ${name}, ${phone.replace(/\D/g, '').slice(-10)}, ${acct?.email ?? ''}, ${age},
            ${profile.sex ?? 'M'}, ${reason}, ${date}, ${time}, ${accountId}, ${profile.id}, ${consultType})
    RETURNING *`;
  try {
    const [c] = clinicId ? await sql`SELECT name FROM clinics WHERE id = ${clinicId}` : [];
    if (doctor.email) {
      const mail = newBookingDoctorEmail({ doctorName: doctor.name, patientName: name, patientPhone: phone, date, time,
        clinicName: (c?.name as string) || undefined, reason: reason || undefined, consultType });
      sendMail(doctor.email as string, mail.subject, mail.html);
    }
    if (doctor.phone) waNewBookingDoctor(doctor.phone as string, { patientName: name, patientPhone: phone, date, time });
  } catch (e) { console.error('[portal booking notify]', e); }
  await addNotification(Number(doctor.id), {
    type: 'booking_request', title: `New ${consultType === 'phone' ? 'phone consult' : consultType === 'video' ? 'video consult' : 'booking'} — ${name}`, message: `${date} at ${time}${reason ? ` · ${reason}` : ''}`,
    entityType: 'booking', entityId: String(row.id), link: '/app/bookings',
  });
  await notifyClinicDesk(clinicId, Number(doctor.id), {
    type: 'booking_request', title: `New booking — ${name}`, message: `${date} at ${time}`,
    entityType: 'booking', entityId: String(row.id), link: '/app/bookings',
  });
  res.status(201).json(bookingToApi({ ...row, doctor_name: doctor.name }));
}));

router.get('/bookings', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const rows = await sql`
    SELECT br.*, u.name AS doctor_name, u.specialty, u.profile_slug, c.name AS clinic_name, c.address AS clinic_address,
           c.phone AS clinic_phone, c.fee AS clinic_fee, o.name AS org_name,
           (SELECT a.payment_status IN ('requested', 'reported') AND a.pay_first_amount IS NOT NULL
              FROM appointments a WHERE a.id = br.appointment_id) AS pay_pending,
           (SELECT a.status FROM appointments a WHERE a.id = br.appointment_id) AS appt_status,
           (SELECT (b.call_live_at IS NOT NULL AND b.call_live_at > NOW() - INTERVAL '3 hours' AND (b.call_ended_at IS NULL OR b.call_ended_at < b.call_live_at)) FROM booking_requests b WHERE b.id = br.id) AS call_live
    FROM booking_requests br
    JOIN users u ON u.id = br.doctor_id
    LEFT JOIN clinics c ON c.id = br.clinic_id
    LEFT JOIN organizations o ON o.owner_id = c.owner_id
    WHERE br.account_id = ${req.user!.userId}
    ORDER BY br.preferred_date DESC, br.preferred_time DESC LIMIT 200`;
  res.json(rows.map(bookingToApi));
}));

router.post('/bookings/:id/cancel', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const [row] = await sql`
    UPDATE booking_requests SET status = 'cancelled',
      notes = TRIM(BOTH ' ' FROM CONCAT(COALESCE(notes, ''), ' (cancelled by patient)'))
    WHERE id = ${Number(req.params.id)} AND account_id = ${req.user!.userId}
      AND status IN ('pending', 'confirmed') AND preferred_date >= ${todayIST()}
    RETURNING *`;
  if (!row) { res.status(404).json({ error: 'This booking can no longer be cancelled here — please call the clinic.' }); return; }
  if (row.appointment_id) await sql`UPDATE appointments SET status = 'cancelled' WHERE id = ${row.appointment_id} AND status = 'scheduled'`;
  // The doctor and the front desk see it in their bell, so the slot can be given to someone else.
  const kind = row.consultation_type === 'phone' ? 'phone consult' : row.consultation_type === 'video' ? 'video consult' : 'booking';
  const note = { type: 'booking_cancelled', title: `Cancelled by patient — ${row.patient_name as string}`,
    message: `${kind[0].toUpperCase()}${kind.slice(1)} on ${row.preferred_date as string} at ${row.preferred_time as string}`,
    entityType: 'booking', entityId: String(row.id), link: '/app/bookings' };
  await addNotification(Number(row.doctor_id), note);
  await notifyClinicDesk(row.clinic_id as string | null, Number(row.doctor_id), note);
  res.json({ ok: true });
}));

// ─── The patient's records: only clinic records tied to this account ─────────
// ─── Prescriptions as the patient (and their pharmacy) receive them ─────────
// What the prescription pad prints. Private notes, attachments and the edit
// trail stay with the clinic.
const PRINTED = ['chiefComplaint', 'hopi', 'diagnosis', 'icdCode', 'secondaryDx', 'drugs', 'vitalsSnapshot', 'investigation', 'advice',
  'followUp', 'referral', 'generalExam', 'systemicExam', 'specialtyExam', 'bodyNotes', 'bodySigns', 'bodyFindings', 'spineTests',
  'comorbidities', 'pastMedical', 'pastSurgical', 'familyHistory', 'socialHistory', 'allergiesNote', 'currentMeds', 'consultationType',
  'vaccines', 'procedures'];
const placeName = (r: Record<string, any>) => (r.org_name && r.org_name !== r.clinic_name ? `${r.org_name} — ${r.clinic_name}` : (r.clinic_name ?? ''));

/** The patient's own released visits (all, or one), with what's needed to print them. */
async function accountVisits(accountId: number, visitId: string | null = null) {
  return sql`
    SELECT v.id, v.patient_id, v.clinic_id, v.date, v.doctor_name, v.doctor_id, v.data, v.created_at, v.updated_at,
           jsonb_array_length(COALESCE(v.history, '[]'::jsonb)) AS edits, pl.profile_id,
           c.name AS clinic_name, c.address AS clinic_address, c.phone AS clinic_phone, o.name AS org_name,
           u.degrees, u.reg_number, u.specialty,
           p.name AS p_name, p.age AS p_age, p.gender AS p_gender, p.mrn AS p_mrn, p.allergies AS p_allergies
    FROM visits v
    JOIN patient_links pl ON pl.patient_id = v.patient_id AND pl.account_id = ${accountId}
    LEFT JOIN patients p ON p.id = v.patient_id
    LEFT JOIN clinics c ON c.id = COALESCE(NULLIF(v.data->>'atClinicId', ''), v.clinic_id)
    LEFT JOIN organizations o ON o.owner_id = c.owner_id
    LEFT JOIN users u ON u.id = v.doctor_id
    WHERE NOT v.held_for_payment AND v.voided_at IS NULL AND (${visitId}::text IS NULL OR v.id = ${visitId}::text)
    ORDER BY v.date DESC, v.created_at DESC LIMIT 300`;
}

/**
 * The doctors who wrote these prescriptions: their prescription pad, clinic
 * letterhead, signature and booking link — so the copy is the same paper the
 * doctor printed.
 */
export async function issuersFor(doctorIds: number[]): Promise<Record<string, unknown>> {
  const ids = [...new Set(doctorIds.filter(n => Number.isInteger(n) && n > 0))];
  const issuers: Record<string, unknown> = {};
  if (!ids.length) return issuers;
  const docs = await sql`
    SELECT u.id AS uid, u.profile_slug, u.ref_code, u.org_id AS user_org, ps.*,
           u.name AS u_name, u.degrees AS u_degrees, u.specialty AS u_specialty, u.reg_number AS u_reg
    FROM users u LEFT JOIN pad_settings ps ON ps.user_id = u.id
    WHERE u.id = ANY(${ids}::int[])`;
  const orgs = await sql`
    SELECT o.* FROM organizations o
    WHERE o.id IN (SELECT org_id FROM users WHERE id = ANY(${ids}::int[]) AND org_id IS NOT NULL)
       OR o.owner_id = ANY(${ids}::int[])`;
  for (const d of docs) {
    const org = orgs.find(o => o.id === d.user_org) ?? orgs.find(o => Number(o.owner_id) === Number(d.uid)) ?? null;
    let customFields: unknown = d.custom_fields ?? [];
    if (typeof customFields === 'string') { try { customFields = JSON.parse(customFields); } catch { customFields = []; } }
    issuers[String(d.uid)] = {
      pad: {
        doctorName: d.doctor_name || d.u_name || '', degrees: d.degrees || d.u_degrees || '', specialty: d.specialty || d.u_specialty || '', regNumber: d.reg_number || d.u_reg || '',
        address: d.address ?? '', phone: d.phone ?? '', email: d.email ?? '', timings: d.timings ?? '', clinicName: d.clinic_name ?? '',
        footerNote: d.footer_note ?? '', quote: d.quote ?? '', showQuote: d.show_quote ?? undefined, showTimings: d.show_timings ?? undefined,
        showEmail: d.show_email ?? undefined, theme: d.theme ?? undefined, customFields,
        noteLines: d.note_lines ?? undefined, headings: d.headings ?? undefined,
      },
      eSignUrl: d.e_sign_url ?? '',
      // The prescription QR: the doctor's booking page, credited to them (src=rx).
      bookingUrl: d.profile_slug ? `https://vyasaa.com/dr/${d.profile_slug}${d.ref_code ? `?r=${d.ref_code}&src=rx` : ''}` : '',
      org: org ? {
        id: org.id, name: org.name ?? '', type: org.type ?? 'clinic', address: org.address ?? '', city: org.city ?? '', state: org.state ?? '',
        phone: org.phone ?? '', email: org.email ?? '', gstin: org.gstin ?? '', reg_number: org.reg_number ?? '', logo_url: org.logo_url ?? '',
        owner_id: org.owner_id ?? null, membership: null, owner: null, counts: { doctors: 0, members: 0 },
      } : null,
    };
  }
  return issuers;
}

/** One visit as the patient sees it: only what is printed — never the doctor's private notes. */
export function recordVisit(v: Record<string, any>) {
  const d = (v.data ?? {}) as Record<string, any>;
  return {
    id: v.id, profileId: v.profile_id, date: v.date, doctorName: v.doctor_name, degrees: v.degrees ?? '', regNumber: v.reg_number ?? '',
    specialty: v.specialty ?? '', clinicName: d.atClinicName || placeName(v), clinicAddress: v.clinic_address ?? '', clinicPhone: v.clinic_phone ?? '',
    chiefComplaint: d.chiefComplaint ?? '', diagnosis: d.diagnosis ?? '', secondaryDx: d.secondaryDx ?? '',
    vitals: d.vitalsSnapshot ?? null, drugs: Array.isArray(d.drugs) ? d.drugs.filter((x: any) => x?.drug) : [],
    investigation: d.investigation ?? '', advice: d.advice ?? '', followUp: d.followUp ?? '',
    referral: d.referral ? { specialty: d.referral.specialty ?? '', doctorName: d.referral.doctorName ?? '' } : null,
    consultationType: d.consultationType ?? 'offline',
    // The same paper the doctor printed
    doctorId: v.doctor_id ?? null,
    printed: Object.fromEntries(PRINTED.filter(k => d[k] !== undefined).map(k => [k, d[k]])),
    patient: {
      name: maybeDecrypt(v.p_name as string | null) ?? '', age: v.p_age ?? null, gender: v.p_gender ?? '',
      mrn: v.p_mrn ?? '', allergies: Array.isArray(v.p_allergies) ? v.p_allergies : [],
    },
    printClinicName: v.clinic_name ?? '', revisedAt: Number(v.edits) > 0 ? v.updated_at : null,
  };
}

router.get('/records', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  res.json(await accountRecords(req.user!.userId));
}));

/**
 * Everything on record for this account's people (or one person): prescriptions, lab results,
 * discharge summaries and the documents the doctor shared with the patient. The patient's own
 * Health records, and what a share link they make shows.
 */
export async function accountRecords(me: number, onlyProfile: string | null = null) {
  const visits = await accountVisits(me);
  const labs = await sql`
    SELECT l.id, l.patient_id, l.test_name, l.ordered_at, l.status, l.result, l.unit, l.ref_range, l.params, l.result_time,
           l.report_date, l.lab_name, (l.report_data_url IS NOT NULL) AS has_report, pl.profile_id,
           (l.released_at IS NOT NULL AND l.bench_key IS NOT NULL) AS lab_report
    FROM lab_orders l
    JOIN patient_links pl ON pl.patient_id = l.patient_id AND pl.account_id = ${me}
    ORDER BY l.ordered_at DESC LIMIT 300`;
  const records = await sql`
    SELECT pl.patient_id, pl.profile_id, p.mrn, p.name AS p_name, c.name AS clinic_name, o.name AS org_name
    FROM patient_links pl
    JOIN patients p ON p.id = pl.patient_id AND p.deleted_at IS NULL
    LEFT JOIN clinics c ON c.id = p.clinic_id
    LEFT JOIN organizations o ON o.owner_id = c.owner_id
    WHERE pl.account_id = ${me}`;
  const issuers = await issuersFor(visits.filter(v => !onlyProfile || v.profile_id === onlyProfile).map(v => Number(v.doctor_id)));
  // Discharge summaries from hospital stays, ready to view and print.
  const discharges = await sql`
    SELECT d.id, d.patient_id, d.discharge_date, d.admit_date, d.final_diagnosis, d.data, pl.profile_id
    FROM discharge_summaries d
    JOIN patient_links pl ON pl.patient_id = d.patient_id AND pl.account_id = ${me}
    ORDER BY d.discharge_date DESC LIMIT 50`;
  // Documents the doctor added to the record and chose to show the patient.
  const docs = await sql`
    SELECT f.id, f.title, f.file_name, f.kind, f.mime, f.doc_date, f.created_at, f.uploaded_by, pl.profile_id
    FROM visit_files f
    JOIN patient_links pl ON pl.patient_id = f.patient_id AND pl.account_id = ${me}
    WHERE f.for_patient AND f.deleted_at IS NULL
    ORDER BY f.created_at DESC LIMIT 200`;

  const keep = <T extends { profile_id?: unknown }>(xs: T[]) => (onlyProfile ? xs.filter(x => x.profile_id === onlyProfile) : xs);
  return {
    issuers,
    documents: keep(docs).map(d => ({
      id: String(d.id), profileId: d.profile_id, title: d.title || d.file_name, kind: d.kind || 'other', mime: d.mime,
      docDate: d.doc_date ?? '', uploadedAt: d.created_at, uploadedBy: d.uploaded_by ?? '',
    })),
    discharges: keep(discharges).filter(d => d.data?.doc).map(d => ({
      id: d.id, profileId: d.profile_id, admitDate: d.admit_date ?? '', dischargeDate: d.discharge_date, finalDiagnosis: d.final_diagnosis ?? '', doc: d.data.doc,
    })),
    visits: keep(visits).map(recordVisit),
    labs: keep(labs).map(l => ({
      id: l.id, profileId: l.profile_id, testName: l.test_name, orderedAt: l.ordered_at, status: l.status, result: l.result ?? '',
      unit: l.unit ?? '', refRange: l.ref_range ?? '', params: l.params ?? null, resultTime: l.result_time ?? l.report_date ?? null,
      labName: l.lab_name ?? '', hasReport: !!l.has_report, labReport: !!l.lab_report,
    })),
    clinics: keep(records).map(r => ({ patientId: r.patient_id, profileId: r.profile_id, mrn: r.mrn ?? '', clinicName: placeName(r), name: maybeDecrypt(r.p_name as string | null) ?? '' })),
  };
}

/**
 * "Whose record is this?": the patient moves one hospital record (its prescriptions,
 * reports and discharge papers) to another person in the account, or to a new family
 * member. A record placed by hand is never moved automatically again.
 */
router.post('/records/:patientId/owner', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const me = req.user!.userId;
  const b = req.body ?? {};
  const [link] = await sql`SELECT patient_id FROM patient_links WHERE account_id = ${me} AND patient_id = ${String(req.params.patientId)}`;
  if (!link) { res.status(404).json({ error: 'Record not found in your account' }); return; }
  let profileId = str(b.profileId, 80);
  if (profileId) {
    const [pr] = await sql`SELECT id FROM patient_profiles WHERE id = ${profileId} AND account_id = ${me}`;
    if (!pr) { res.status(404).json({ error: 'Choose someone in your account' }); return; }
  } else {
    const name = str(b.newName, 120);
    if (name.length < 2) fail('Enter the full name');
    const relation = RELATIONS.includes(str(b.relation, 20)) && str(b.relation, 20) !== 'self' ? str(b.relation, 20) : 'other';
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM patient_profiles WHERE account_id = ${me}`;
    if (n >= MAX_PROFILES) fail(`An account can hold up to ${MAX_PROFILES} people`);
    const [p] = await sql`SELECT age, gender, blood_group, allergies, phone FROM patients WHERE id = ${link.patient_id}`;
    profileId = `pp-${randomUUID()}`;
    const sex = SEXES.includes(String(p?.gender)) ? String(p?.gender) : null;
    await sql`
      INSERT INTO patient_profiles (id, account_id, relation, name, age, sex, blood_group, allergies, phone)
      VALUES (${profileId}, ${me}, ${relation}, ${maybeEncrypt(name)}, ${p?.age == null ? null : Number(p.age)}, ${sex},
              ${(p?.blood_group as string | null) ?? null}, ${JSON.stringify(Array.isArray(p?.allergies) ? p.allergies : [])}::jsonb,
              ${maybeEncrypt(maybeDecrypt((p?.phone as string | null) ?? null) ?? null)})`;
  }
  await sql`UPDATE patient_links SET profile_id = ${profileId}, moved_by_hand = true WHERE account_id = ${me} AND patient_id = ${link.patient_id}`;
  const [row] = await sql`SELECT * FROM patient_profiles WHERE id = ${profileId}`;
  res.json({ ok: true, profile: profileToApi(row) });
}));

/** Open a document the doctor shared: a short-lived link to the file. */
router.get('/records/documents/:id/link', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const [f] = await sql`
    SELECT f.file_key, f.file_name, f.mime FROM visit_files f
    JOIN patient_links pl ON pl.patient_id = f.patient_id AND pl.account_id = ${req.user!.userId}
    WHERE f.id = ${req.params.id} AND f.for_patient AND f.deleted_at IS NULL`;
  if (!f) { res.status(404).json({ error: 'Document not found' }); return; }
  res.json({ url: await fileLink(String(f.file_key), String(f.file_name), String(f.mime), 600) });
}));

router.get('/records/labs/:id/report', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const [row] = await sql`
    SELECT l.report_data_url FROM lab_orders l
    JOIN patient_links pl ON pl.patient_id = l.patient_id AND pl.account_id = ${req.user!.userId}
    WHERE l.id = ${req.params.id}`;
  if (!row?.report_data_url) { res.status(404).json({ error: 'No report uploaded' }); return; }
  res.json({ reportDataUrl: row.report_data_url });
}));

// ─── Ask nearby doctors (in person) ─────────────────────────────────────────
const WINDOWS = CARE_WINDOWS;
const MODES = CARE_MODES;

function careToApi(r: Record<string, any>) {
  return {
    id: Number(r.id), status: r.status, specialty: r.specialty ?? '', complaint: r.complaint ?? '', date: r.pref_date, window: r.time_window,
    patientName: r.patient_name, profileId: r.profile_id ?? null, createdAt: r.created_at, expiresAt: r.expires_at,
    mode: r.mode ?? 'clinic',
    // The call stays open until the doctor writes the prescription (appt completed); then it's done.
    meetingLink: r.status === 'accepted' && (!r.pay_pending || r.call_live) && (r.appt_status !== 'completed' || r.call_live) ? (r.meeting_link ?? '') : '',
    callLink: r.status === 'accepted' && (!r.pay_pending || r.call_live) && (r.appt_status !== 'completed' || r.call_live) && r.call_room ? callPath(String(r.call_room)) : '',
    callEnded: Number(r.call_secs) > 0 && r.appt_status !== 'completed',
    // The doctor wants payment before the consult and hasn't marked it received yet.
    payPending: !!r.pay_pending,
    // Asked from one doctor's page: that doctor's name (others only if the patient widens).
    directDoctor: r.direct_doctor_id ? (r.direct_doctor_name ?? '') : null,
    // Linked request (clinic visit + video/phone "too"), and whether this one closed because the other was accepted.
    pairId: r.pair_id == null ? null : Number(r.pair_id), pairAccepted: r.closed_note === 'pair_accepted', stoppedByTeam: r.closed_note === 'stopped_by_team',
    // The appointment it became (to send reports to the doctor who accepted).
    bookingId: r.status === 'accepted' && r.booking_id != null ? Number(r.booking_id) : null,
    // The doctor has finished this consultation (the visit was saved).
    done: r.status === 'accepted' && r.appt_status === 'completed',
    sentTo: Number(r.sent_to ?? 0), seenBy: Number(r.seen_by ?? 0), declinedBy: Number(r.declined_by ?? 0),
    radiusKm: r.radius_km == null ? null : Number(r.radius_km), byDistance: r.lat != null, area: r.city || r.pincode || '',
    // The patient's own details, so "Search again" needs nothing typed again.
    lat: r.lat == null ? null : Number(r.lat), lng: r.lng == null ? null : Number(r.lng), city: r.city ?? '', pincode: r.pincode ?? '',
    maxFee: r.max_fee == null ? null : Number(r.max_fee),
    // The server keeps searching while the patient is away: when it next widens, and whether it can go further.
    nextWidenAt: r.status === 'open' && !r.widen_done && !r.direct_doctor_id
      ? new Date(new Date(r.widened_at ?? r.created_at).getTime() + WIDEN_EVERY_SEC * 1000).toISOString() : null,
    widenDone: !!r.widen_done,
    // A clinic visit: phone / video doctors are asked too (the patient agreed) if no one accepts by this time.
    fallbackMode: r.fallback_mode === 'phone' || r.fallback_mode === 'video' ? r.fallback_mode : null,
    fallbackAt: (r.fallback_mode === 'phone' || r.fallback_mode === 'video') && r.created_at
      ? new Date(new Date(r.created_at).getTime() + fallbackAfterMin(r.time_window) * 60_000).toISOString() : null,
    accepted: r.status === 'accepted' ? {
      doctorName: r.doctor_name ?? '', specialty: r.doctor_specialty ?? '', degrees: r.doctor_degrees ?? '', photoUrl: r.doctor_photo ?? '', clinicName: r.clinic_name ?? '', clinicAddress: r.clinic_address ?? '',
      clinicPhone: r.clinic_phone ?? '', time: r.accepted_time ?? '', lat: r.clinic_lat ?? null, lng: r.clinic_lng ?? null,
    } : null,
  };
}

router.post('/care-requests', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const accountId = req.user!.userId;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const [profile] = await sql`SELECT * FROM patient_profiles WHERE id = ${str(b.profileId, 80)} AND account_id = ${accountId}`;
  if (!profile) fail('Choose who needs to see the doctor');
  const complaint = str(b.complaint, 300);
  if (complaint.length < 3) fail('Write the problem in a few words');
  const specialty = str(b.specialty, 120);
  const mode = MODES[str(b.mode, 10)] ? str(b.mode, 10) : 'clinic';
  const remote = mode !== 'clinic';
  // Telemedicine Practice Guidelines (2020): the patient agrees to a remote consult.
  if (remote && b.teleConsent !== true) fail('Please agree to a phone / video consultation');
  // A clinic visit: "if no clinic doctor accepts in time, ask phone / video doctors too" — with the same consent.
  const fallbackMode = !remote && (b.fallbackMode === 'phone' || b.fallbackMode === 'video') ? b.fallbackMode : null;
  if (fallbackMode && b.teleConsent !== true) fail('Please agree to a phone / video consultation if no clinic doctor accepts');
  const date = str(b.date, 10);
  const today = todayIST();
  const week = new Date(Date.now() + 5.5 * 3_600_000 + 7 * 86_400_000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today || date > week) fail('Choose a day within the next week');
  const window = WINDOWS[str(b.window, 12)] ? str(b.window, 12) : 'any';
  const expires = requestExpiry(date, window);
  if (window !== 'now' && windowEnd(date, window).getTime() < Date.now() + 30 * 60_000) fail('That part of the day is nearly over — choose Now, a later time or tomorrow');
  if (window === 'now' && date !== today) fail('"Now" is for today');
  const lat = typeof b.lat === 'number' && Math.abs(b.lat) <= 90 ? b.lat : null;
  const lng = typeof b.lng === 'number' && Math.abs(b.lng) <= 180 ? b.lng : null;
  const city = str(b.city, 80);
  const pincode = digits(b.pincode).slice(0, 6);
  if (!remote && (lat === null || lng === null) && !city && pincode.length !== 6) fail('Share your location, or enter your city or pincode');
  const [acct] = await sql`SELECT state FROM users WHERE id = ${accountId}`;
  const state = str(b.state, 60) || ((acct?.state as string | null) ?? '');
  // A clinic visit: within 20 km at most (careFlow MAX_RADIUS_KM) — further than that, a call is better.
  const radiusKm = Math.max(1, Math.min(20, Number(b.radiusKm) || 10));
  const maxFee = b.maxFee === undefined || b.maxFee === null || b.maxFee === '' ? null : Math.max(0, Math.round(Number(b.maxFee) || 0));
  const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM care_requests WHERE account_id = ${accountId} AND status = 'open' AND expires_at > NOW()`;
  if (n >= 2) fail('You already have 2 requests waiting. Cancel one, or wait for a doctor to accept.');

  // From a doctor's page: phone / video with that doctor only.
  const doctorSlug = str(b.doctorSlug, 120);
  let direct: { id: number; name: string; specialty: string } | null = null;
  let doctors: NearbyDoctor[];
  if (doctorSlug) {
    if (!remote) fail('Choose a phone or video consultation');
    const [d] = await sql`
      SELECT u.id, COALESCE(NULLIF(p.doctor_name, ''), u.name) AS name, u.email, COALESCE(u.specialty, '') AS specialty,
             (SELECT c.id FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) ORDER BY c.created_at ASC LIMIT 1) AS clinic_id
      FROM users u LEFT JOIN pad_settings p ON p.user_id = u.id
      WHERE u.profile_slug = ${doctorSlug} AND u.role IN ('doctor', 'clinic_admin') AND u.approval_status = 'approved'
        AND u.public_profile_enabled = true AND u.accepting_patients IS NOT FALSE
        AND (${mode} <> 'phone' OR u.remote_phone IS NOT FALSE) AND (${mode} <> 'video' OR u.remote_video IS NOT FALSE)`;
    if (!d || !d.clinic_id) {
      res.status(404).json({ error: `This doctor isn't taking ${mode === 'phone' ? 'phone' : 'video'} consults right now. You can ask other doctors instead.` });
      return;
    }
    direct = { id: Number(d.id), name: d.name as string, specialty: d.specialty as string };
    doctors = [{ doctor_id: direct.id, name: direct.name, email: (d.email as string | null) ?? null, clinic_id: d.clinic_id as string, clinic_name: '', km: null }];
  } else {
    // At the clinic: doctors nearby. Phone / video: doctors across India who take them,
    // the most active first (the watcher adds the rest in waves, lib/careFlow).
    doctors = remote
      ? await firstCallWave({ specialty, mode: mode as 'phone' | 'video', accountId, lat, lng, anyIfNone: false })
      : await findNearbyDoctors({ specialty, lat, lng, radiusKm, city, pincode, maxFee });
  }
  if (!doctors.length) {
    res.status(404).json({ error: remote
      ? `No ${specialty ? `${specialty} ` : ''}doctors are taking ${mode === 'phone' ? 'phone' : 'video'} consults on Vyasa yet. Try another speciality, or a clinic visit.`
      : `No ${specialty ? `${specialty} ` : ''}doctors near you are on Vyasa yet. Try a larger distance, another speciality, or book a doctor from the list.` });
    return;
  }
  const name = maybeDecrypt(profile.name as string) ?? '';
  const age = profile.dob ? Math.floor((Date.now() - new Date(profile.dob).getTime()) / (365.25 * 86_400_000)) : (profile.age ?? null);
  const [row] = await sql`
    INSERT INTO care_requests (account_id, profile_id, patient_name, patient_age, patient_sex, specialty, complaint, pref_date, time_window,
                               lat, lng, city, pincode, radius_km, max_fee, expires_at, mode, direct_doctor_id, fallback_mode)
    VALUES (${accountId}, ${profile.id}, ${name}, ${age}, ${profile.sex ?? null}, ${specialty || direct?.specialty || ''}, ${complaint}, ${date}, ${window},
            ${lat}, ${lng}, ${city || state || null}, ${pincode || null}, ${remote ? null : radiusKm}, ${maxFee}, ${expires.toISOString()}, ${mode}, ${direct?.id ?? null}, ${fallbackMode})
    RETURNING *`;
  await sendToDoctors(row, doctors);
  res.status(201).json(careToApi({ ...row, sent_to: doctors.length, direct_doctor_name: direct?.name ?? null }));
}));

// Few doctors nearby: ask phone / video doctors too, with the same details.
// The two requests are linked — whichever is accepted first, the other closes.
router.post('/care-requests/:id/also-remote', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const me = req.user!.userId;
  const m = str(req.body?.mode, 10);
  const mode: 'phone' | 'video' = m === 'phone' ? 'phone' : m === 'video' ? 'video' : fail('Choose phone or video');
  if (req.body?.teleConsent !== true) fail('Please agree to a phone / video consultation');
  const [orig] = await sql`
    SELECT * FROM care_requests WHERE id = ${Number(req.params.id)} AND account_id = ${me}
      AND status = 'open' AND expires_at > NOW() AND mode = 'clinic' AND pair_id IS NULL`;
  if (!orig) { res.status(404).json({ error: 'This request is no longer open' }); return; }
  const r = await addRemotePair(orig, mode);
  if ('error' in r) { res.status(r.status).json({ error: r.error }); return; }
  res.status(201).json(careToApi({ ...r.row, sent_to: r.sentTo }));
}));

// Search wider: a larger distance (up to 50 km), plus doctors who became
// available since. Doctors already asked are not asked again.
router.post('/care-requests/:id/widen', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const [row] = await sql`
    SELECT * FROM care_requests WHERE id = ${Number(req.params.id)} AND account_id = ${req.user!.userId}
      AND status = 'open' AND expires_at > NOW()`;
  if (!row) { res.status(404).json({ error: 'This request is no longer open' }); return; }
  res.json(await widenRequest(row, { byPatient: true }));
}));

// No one has accepted yet: clinics near the patient they can call or book themselves,
// nearest first — the doctors asked first, then any doctor if few match the speciality.
router.get('/care-requests/:id/options', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const [row] = await sql`SELECT * FROM care_requests WHERE id = ${Number(req.params.id)} AND account_id = ${req.user!.userId}`;
  if (!row) { res.status(404).json({ error: 'Request not found' }); return; }
  const near = { lat: row.lat ?? null, lng: row.lng ?? null, radiusKm: 50, city: row.city ?? '', pincode: row.pincode ?? '', maxFee: null };
  let found = await findNearbyDoctors({ specialty: row.specialty ?? '', ...near });
  if (found.length < 3 && row.specialty) {
    const seen = new Set(found.map(d => d.doctor_id));
    found = [...found, ...(await findNearbyDoctors({ specialty: '', ...near })).filter(d => !seen.has(d.doctor_id))];
  }
  found = found.slice(0, 8);
  if (!found.length) { res.json({ clinics: [] }); return; }
  const info = await sql`
    SELECT u.id, COALESCE(NULLIF(p.doctor_name, ''), u.name) AS name, u.specialty, u.profile_slug,
           c.id AS clinic_id, c.name AS clinic_name, c.address, c.city, c.phone, c.fee, c.lat, c.lng,
           EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(c.schedule, '[]'::jsonb)) d WHERE (d->>'open')::boolean) AS has_schedule
    FROM unnest(${found.map(d => d.doctor_id)}::int[], ${found.map(d => d.clinic_id)}::text[]) AS f(doctor_id, clinic_id)
    JOIN users u ON u.id = f.doctor_id
    LEFT JOIN pad_settings p ON p.user_id = u.id
    JOIN clinics c ON c.id = f.clinic_id`;
  const byId = new Map(info.map(i => [Number(i.id), i]));
  res.json({
    clinics: found.map(d => {
      const i = byId.get(d.doctor_id);
      if (!i) return null;
      return {
        doctorName: String(i.name ?? ''), specialty: i.specialty ?? '', slug: i.profile_slug ?? '',
        clinicName: i.clinic_name ?? '', address: [i.address, i.city].filter(Boolean).join(', '), phone: i.phone ?? '',
        fee: i.fee == null ? null : Number(i.fee), km: d.km, lat: i.lat ?? null, lng: i.lng ?? null,
        // Book a time on the doctor's own timetable (the clinic still confirms).
        canBook: !!i.profile_slug && i.has_schedule === true,
      };
    }).filter(Boolean),
  });
}));

router.get('/care-requests', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const me = req.user!.userId;
  await sql`UPDATE care_requests SET status = 'expired' WHERE account_id = ${me} AND status = 'open' AND expires_at <= NOW()`;
  const rows = await sql`
    SELECT cr.*, (SELECT COUNT(*) FROM care_request_targets t WHERE t.request_id = cr.id)::int AS sent_to,
           (SELECT COUNT(*) FROM care_request_targets t WHERE t.request_id = cr.id AND t.seen_at IS NOT NULL)::int AS seen_by,
           (SELECT COUNT(*) FROM care_request_targets t WHERE t.request_id = cr.id AND t.declined)::int AS declined_by,
           u.name AS doctor_name, u.specialty AS doctor_specialty, u.degrees AS doctor_degrees,
           CASE WHEN u.profile_photo_url LIKE 'data:%' THEN 'data:' ELSE u.profile_photo_url END AS doctor_photo,
           CASE WHEN u.profile_photo_url LIKE 'data:%' THEN left(md5(u.profile_photo_url), 10) END AS doctor_photo_v,
           c.name AS clinic_name, c.address AS clinic_address, c.phone AS clinic_phone, c.lat AS clinic_lat, c.lng AS clinic_lng,
           -- The consultation it led to: once the visit is done, the request is history.
           (SELECT a.status FROM booking_requests b JOIN appointments a ON a.id = b.appointment_id WHERE b.id = cr.booking_id LIMIT 1) AS appt_status,
           (SELECT a.payment_status IN ('requested', 'reported') AND a.pay_first_amount IS NOT NULL
              FROM booking_requests b JOIN appointments a ON a.id = b.appointment_id WHERE b.id = cr.booking_id LIMIT 1) AS pay_pending,
           (SELECT b.call_room FROM booking_requests b WHERE b.id = cr.booking_id) AS call_room,
           (SELECT b.call_secs FROM booking_requests b WHERE b.id = cr.booking_id) AS call_secs,
           (SELECT (b.call_live_at IS NOT NULL AND b.call_live_at > NOW() - INTERVAL '3 hours' AND (b.call_ended_at IS NULL OR b.call_ended_at < b.call_live_at)) FROM booking_requests b WHERE b.id = cr.booking_id) AS call_live,
           (SELECT COALESCE(NULLIF(p.doctor_name, ''), d.name) FROM users d LEFT JOIN pad_settings p ON p.user_id = d.id WHERE d.id = cr.direct_doctor_id) AS direct_doctor_name
    FROM care_requests cr
    LEFT JOIN users u ON u.id = cr.accepted_by
    LEFT JOIN clinics c ON c.id = cr.accepted_clinic_id
    WHERE cr.account_id = ${me}
    ORDER BY cr.created_at DESC LIMIT 50`;
  res.json(rows.map(r => careToApi({ ...r, doctor_photo: photoUrl(req, r, 'accepted_by', 'doctor_photo_v', 'doctor_photo') })));
}));

router.post('/care-requests/:id/cancel', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const rows = await sql`
    UPDATE care_requests SET status = 'cancelled'
    WHERE id = ${Number(req.params.id)} AND account_id = ${req.user!.userId} AND status = 'open' RETURNING id`;
  if (!rows.length) { res.status(404).json({ error: 'This request is no longer open — a doctor may have accepted it. Check My appointments.' }); return; }
  // Withdrawing stops the linked phone/video (or clinic) request too.
  const closed = await sql`
    UPDATE care_requests SET status = 'cancelled'
    WHERE id = (SELECT pair_id FROM care_requests WHERE id = ${rows[0].id}) AND account_id = ${req.user!.userId} AND status = 'open'
    RETURNING id`;
  const ids = [Number(rows[0].id), ...closed.map(c => Number(c.id))];
  const targets = await sql`SELECT request_id, doctor_id FROM care_request_targets WHERE request_id = ANY(${ids}::int[])`;
  for (const t of targets) notifyUser(Number(t.doctor_id), 'care_request_closed', { id: Number(t.request_id) });
  res.json({ ok: true });
}));

// ─── Paying for a phone / video consult ──────────────────────────────────────
router.get('/payments', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const rows = await sql`
    SELECT a.id, a.date, a.time, a.status AS apt_status, a.consultation_fee, a.amount_paid, a.pay_first_amount, a.payment_status, a.payment_ref,
           a.consultation_type, a.patient_name, u.name AS doctor_name, u.upi_id, u.payment_qr_url, pl.profile_id
    FROM appointments a
    JOIN patient_links pl ON pl.patient_id = a.patient_id AND pl.account_id = ${req.user!.userId}
    LEFT JOIN users u ON u.id = a.doctor_id
    WHERE a.payment_status IN ('requested', 'reported') AND a.status <> 'cancelled'
    ORDER BY a.date DESC LIMIT 20`;
  res.json(rows.map(r => ({
    appointmentId: r.id, date: r.date, time: r.time ?? '',
    amount: Math.max(0, Number(r.pay_first_amount ?? r.consultation_fee ?? 0) - Number(r.amount_paid || 0)),
    // Asked when the booking was confirmed: pay before the visit (not after it).
    beforeVisit: r.pay_first_amount != null && r.apt_status !== 'completed',
    status: r.payment_status, ref: r.payment_ref ?? '', mode: r.consultation_type, patientName: r.patient_name, profileId: r.profile_id ?? null,
    doctorName: r.doctor_name ?? '', upiId: r.upi_id ?? '', qrUrl: r.payment_qr_url ?? '',
  })));
}));

router.post('/payments/:id/paid', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const ref = str(req.body?.ref, 60);
  const [a] = await sql`
    UPDATE appointments a SET payment_status = 'reported', payment_ref = ${ref || null}, paid_reported_at = NOW()
    FROM patient_links pl
    WHERE a.id = ${req.params.id} AND pl.patient_id = a.patient_id AND pl.account_id = ${req.user!.userId}
      AND a.payment_status IN ('requested', 'reported')
    RETURNING a.id, a.doctor_id, a.patient_name, a.consultation_fee`;
  if (!a) { res.status(404).json({ error: 'No payment is due for this consultation' }); return; }
  // The doctor sees it at once: "<patient> says they paid".
  notifyUser(Number(a.doctor_id), 'payment_reported', { appointmentId: a.id, patientName: a.patient_name, amount: Number(a.consultation_fee) || 0, ref });
  await addNotification(Number(a.doctor_id), {
    type: 'payment_reported', title: `${a.patient_name} says they paid ₹${Number(a.consultation_fee) || 0}`,
    message: ref ? `Reference: ${ref} — check and confirm to release the prescription` : 'Check and confirm to release the prescription',
    entityType: 'appointment', entityId: String(a.id), link: '/app/bookings?view=schedule',
  });
  res.json({ ok: true });
}));

// ─── Orders to pharmacies and labs ───────────────────────────────────────────
// The patient sends a prescription's medicines to a pharmacy, or its tests to
// a lab. The business replies with a price (and, for labs, a time), the
// patient confirms, and the order moves on to pickup/delivery or sample
// collection and a report. A lab's report also lands in the patient's clinic
// record, so the doctor sees it in the Labs tab.
export const ORDER_OPEN = ['sent', 'quoted', 'confirmed', 'ready', 'out_for_delivery', 'sample_collected'];
export const FULFIL: Record<string, string[]> = { pharmacy: ['pickup', 'delivery'], lab: ['visit', 'home_collection'] };
export const FULFIL_LABEL: Record<string, string> = {
  pickup: 'pickup from the pharmacy', delivery: 'home delivery', visit: 'visit to the lab', home_collection: 'sample collection at home',
};

export async function orderById(id: string) {
  const [o] = await sql`
    SELECT o.id, o.kind, o.account_id, o.profile_id, o.partner_id, o.visit_id, o.patient_record_id, o.clinic_id, o.doctor_id, o.doctor_name,
           o.visit_date, o.patient_name, o.patient_age, o.patient_sex, o.phone, o.address, o.fulfilment, o.note, o.items, o.rx, o.status,
           o.quote_total, o.partner_note, o.slot, o.report_name, (o.report_data_url IS NOT NULL) AS has_report, o.picked,
           o.group_id, o.group_size, o.quote_items, o.created_at, o.updated_at, o.completed_at, o.source, o.sent_by, o.consent_at, o.consent_how, o.upload_name, (o.upload_key IS NOT NULL) AS has_upload, o.delivery_lat, o.delivery_lng,
           o.lab_values, o.lab_notes, o.sample_id, o.collected_at, o.processing_at, o.released_at, o.released_by, o.report_no,
           p.name AS partner_name, p.phone AS partner_phone, p.address AS partner_address, p.city AS partner_city, p.hours AS partner_hours
    FROM partner_orders o LEFT JOIN partners p ON p.user_id = o.partner_id
    WHERE o.id = ${id}`;
  return o ?? null;
}

/** The map pin for a home delivery / collection, if the patient gave one. */
function cleanPin(v: unknown): { lat: number; lng: number } | null {
  const p = v as { lat?: unknown; lng?: unknown } | null;
  const lat = Number(p?.lat), lng = Number(p?.lng);
  if (!p || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
}
async function savePin(ids: string[], v: unknown, atHome: boolean) {
  const pin = atHome ? cleanPin(v) : null;
  if (pin && ids.length) await sql`UPDATE partner_orders SET delivery_lat = ${pin.lat}, delivery_lng = ${pin.lng} WHERE id = ANY(${ids}::text[])`;
}

export function orderToApi(o: Record<string, any>, view: 'patient' | 'partner') {
  return {
    id: o.id, kind: o.kind, status: o.status, createdAt: o.created_at, updatedAt: o.updated_at, completedAt: o.completed_at ?? null,
    visitId: o.visit_id, profileId: o.profile_id ?? null, visitDate: o.visit_date ?? '', doctorName: o.doctor_name ?? '',
    items: Array.isArray(o.items) ? o.items : [], fulfilment: o.fulfilment, note: o.note ?? '',
    address: maybeDecrypt(o.address as string | null) ?? '', phone: maybeDecrypt(o.phone as string | null) ?? '',
    quoteTotal: o.quote_total == null ? null : Number(o.quote_total), partnerNote: o.partner_note ?? '', slot: o.slot ?? '',
    hasReport: !!o.has_report, reportName: o.report_name ?? '',
    // A lab's report made on Vyasa (values approved by the lab), printable by the lab and the patient.
    releasedAt: o.released_at ?? null, reportNo: o.report_no ?? '',
    // Sent by the doctor (the patient agreed in the clinic): no quote to confirm, the doctor follows each step.
    source: o.source === 'doctor' ? 'doctor' : o.source === 'upload' ? 'upload' : o.source === 'self' ? 'self' : o.source === 'written' ? 'written' : 'patient',
    // A prescription the patient uploaded (opened through a short-lived link).
    hasUpload: !!o.has_upload, uploadName: o.upload_name ?? '',
    // Home delivery / collection: the spot the patient pinned on the map (shared like the address).
    pin: o.delivery_lat != null && o.delivery_lng != null ? { lat: Number(o.delivery_lat), lng: Number(o.delivery_lng) } : null,
    // How and when the patient agreed to the doctor sending it.
    consent: o.source === 'doctor' && o.consent_at ? { at: o.consent_at, how: o.consent_how ?? 'in_clinic' } : null,
    // Compare quotes: orders sent together share a group. quoteItems: has / hasn't, per line.
    groupId: o.group_id ?? null, groupSize: o.group_size == null ? 1 : Number(o.group_size),
    quoteItems: Array.isArray(o.quote_items) ? o.quote_items.map((x: unknown) => x === true) : null,
    patient: { name: maybeDecrypt(o.patient_name as string | null) ?? '', age: o.patient_age ?? null, sex: o.patient_sex ?? '' },
    partner: { id: Number(o.partner_id), name: o.partner_name ?? '', phone: o.partner_phone ?? '', address: o.partner_address ?? '', city: o.partner_city ?? '', hours: o.partner_hours ?? '' },
    // The pharmacy works from the prescription itself, exactly as the doctor printed it.
    ...(view === 'partner' ? {
      rx: o.rx ?? null, picked: o.picked ?? null,
      // The lab's work on it: sample number, when collected / processing, and the values it has entered.
      sampleId: o.sample_id ?? '', collectedAt: o.collected_at ?? null, processingAt: o.processing_at ?? null,
      labValues: Array.isArray(o.lab_values) ? o.lab_values : [],
    } : {}),
  };
}

/** The doctor who sent an order hears each step (bell + push). */
const DOCTOR_NEWS: Record<string, [string, string]> = {
  confirmed: ['accepted the prescription', 'accepted the test order'],
  ready: ['medicines ready for pickup', ''],
  out_for_delivery: ['medicines out for delivery', ''],
  completed: ['medicines dispensed / delivered', 'report uploaded — it is in the patient’s record'],
  sample_collected: ['', 'sample collected'],
  declined: ['could not take the prescription', 'could not take the test order'],
};
async function tellDoctor(o: Record<string, any>, fallback: string) {
  const headline = DOCTOR_NEWS[o.status]?.[o.kind === 'lab' ? 1 : 0] || fallback;
  const ids = [...new Set([o.sent_by, o.doctor_id].filter(Boolean).map(Number))];
  const patient = maybeDecrypt(o.patient_name as string | null) ?? 'your patient';
  for (const id of ids) {
    await addNotification(id, {
      type: 'partner_update', title: `${o.partner_name ?? (o.kind === 'lab' ? 'Lab' : 'Pharmacy')}: ${headline}`.slice(0, 120),
      message: `For ${patient}`, entityType: 'partner_order', entityId: String(o.id), link: '/app/partners',
    }).catch(() => {});
  }
}

/** Tell the patient (live and by email) that their order moved on. */
async function tellPatient(o: Record<string, any>, headline: string, detail: string) {
  if (o.source === 'doctor') await tellDoctor(o, headline);
  if (!o.account_id) return; // sent by the doctor for a patient without a Vyasa account
  notifyUser(Number(o.account_id), 'order_update', { id: o.id, status: o.status });
  // In their bell (and a phone alert): declined, quoted, ready …
  await addNotification(Number(o.account_id), { type: 'order_update',
    title: `${o.partner_name ?? (o.kind === 'lab' ? 'Your lab' : 'Your pharmacy')} — ${headline}`.slice(0, 80), message: detail,
    entityType: 'order', entityId: String(o.id), link: '/patient/orders' });
  try {
    const [u] = await sql`SELECT email, name FROM users WHERE id = ${o.account_id}`;
    if (u?.email) {
      const m = partnerOrderUpdateEmail({ patientName: (u.name as string) || 'there', partnerName: o.partner_name ?? 'Your pharmacy', headline, detail });
      sendMail(u.email as string, m.subject, m.html);
    }
  } catch (e) { console.error('[order email]', e); }
}

function partnerOnly(req: Request, res: Response): boolean {
  const r = req.user?.role;
  if (r === 'pharmacy' || r === 'lab') return true;
  res.status(403).json({ error: 'Only for pharmacy and lab accounts' });
  return false;
}

// ─── Notifications for patients, pharmacies and labs (their bell) ────────────
// Same notifications table as clinic staff; portal accounts reach it here.
router.get('/notifications', requireAuth, handle(async (req, res) => {
  const rows = await sql`
    SELECT id, type, title, message, link, read, created_at FROM notifications
    WHERE user_id = ${req.user!.userId} AND cleared_at IS NULL ORDER BY created_at DESC LIMIT 50`;
  res.json(rows.map(r => ({ id: Number(r.id), type: r.type, title: r.title, message: r.message, link: r.link ?? '', read: !!r.read, createdAt: r.created_at })));
}));
router.patch('/notifications/read-all', requireAuth, handle(async (req, res) => {
  await sql`UPDATE notifications SET read = true WHERE user_id = ${req.user!.userId} AND read = false`;
  res.json({ ok: true });
}));
router.patch('/notifications/clear-all', requireAuth, handle(async (req, res) => {
  await sql`UPDATE notifications SET cleared_at = NOW(), read = true WHERE user_id = ${req.user!.userId} AND cleared_at IS NULL`;
  res.json({ ok: true });
}));
router.patch('/notifications/:id/clear', requireAuth, handle(async (req, res) => {
  await sql`UPDATE notifications SET cleared_at = NOW(), read = true WHERE id = ${Number(req.params.id)} AND user_id = ${req.user!.userId}`;
  res.json({ ok: true });
}));

/** "Notify me": none near the patient yet — email them when one is approved nearby. */
router.post('/waitlist', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const b = req.body ?? {};
  const kind = b.kind === 'lab' ? 'lab' : b.kind === 'pharmacy' ? 'pharmacy' : fail('Choose a pharmacy or a lab');
  const ok = (n: unknown, max: number) => (typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= max ? n : null);
  let lat = ok(b.lat, 90), lng = ok(b.lng, 180);
  if (lat == null || lng == null) { lat = null; lng = null; }
  const [u] = await sql`SELECT city FROM users WHERE id = ${req.user!.userId}`;
  const city = str(b.city, 80) || (u?.city as string | null) || '';
  const pincode = digits(b.pincode).slice(0, 6);
  if (lat == null && !city && pincode.length !== 6) fail('Share your location, or enter your city or pincode');
  await sql`
    INSERT INTO service_waitlist (account_id, kind, city, pincode, lat, lng)
    VALUES (${req.user!.userId}, ${kind}, ${city || null}, ${pincode || null}, ${lat}, ${lng})
    ON CONFLICT (account_id, kind) DO UPDATE
      SET city = EXCLUDED.city, pincode = EXCLUDED.pincode, lat = EXCLUDED.lat, lng = EXCLUDED.lng, created_at = NOW(), notified_at = NULL`;
  res.json({ ok: true });
}));

/** Verified pharmacies / labs near the patient. For labs, the price of each test on the prescription. */
router.get('/partners/nearby', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const me = req.user!.userId;
  const kind = req.query.kind === 'lab' ? 'lab' : req.query.kind === 'pharmacy' ? 'pharmacy' : fail('Choose a pharmacy or a lab');
  const num = (v: unknown) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) ? n : null; };
  let lat = num(req.query.lat), lng = num(req.query.lng);
  if (lat == null || lng == null || Math.abs(lat) > 90 || Math.abs(lng) > 180) { lat = null; lng = null; }
  const [u] = await sql`SELECT city FROM users WHERE id = ${me}`;
  const city = str(req.query.city, 80) || (u?.city as string | null) || '';
  const pincode = digits(req.query.pincode).slice(0, 6);
  let tests: string[] = [];
  const visitId = str(req.query.visitId, 100);
  if (kind === 'lab' && visitId) {
    const [v] = await accountVisits(me, visitId);
    if (v) tests = splitTests(recordVisit(v).investigation);
  }
  const found = await findNearbyPartners({ kind, lat, lng, city, pincode });
  res.json({
    requestedTests: tests,
    // Where we looked, to say "coming soon to <place>" when there's nobody yet.
    place: lat != null ? '' : (city || pincode),
    partners: found.map(p => {
      const matches = kind === 'lab' ? matchTests(tests, p.tests) : [];
      return {
        id: p.userId, name: p.name, phone: p.phone, address: p.address, city: p.city, hours: p.hours, homeService: p.homeService, verified: p.verified, far: p.far,
        km: p.km == null ? null : Math.round(p.km * 10) / 10,
        matches, knownTotal: matches.reduce((t, m) => t + (m.price ?? 0), 0), missing: matches.filter(m => m.price == null).length,
      };
    }),
  });
}));

router.post('/orders', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const me = req.user!.userId;
  const b = req.body ?? {};
  const kind = b.kind === 'lab' ? 'lab' : b.kind === 'pharmacy' ? 'pharmacy' : fail('Choose a pharmacy or a lab');
  const [v] = await accountVisits(me, str(b.visitId, 100) || '-');
  if (!v) { res.status(404).json({ error: 'Prescription not found' }); return; }
  const rec = recordVisit(v);
  const tests = splitTests(rec.investigation);
  if (kind === 'pharmacy' && !rec.drugs.length) fail('This prescription has no medicines');
  if (kind === 'lab' && !tests.length) fail('The doctor did not write any tests on this prescription');
  // One business, or up to 3 to compare quotes (partnerIds).
  const many = Array.isArray(b.partnerIds);
  const ids = [...new Set((many ? b.partnerIds : [b.partnerId]).map((x: unknown) => Number(x)).filter((n: number) => Number.isInteger(n) && n > 0))] as number[];
  if (!ids.length) fail(`Choose a ${kind}`);
  if (ids.length > 3) fail(`Choose up to 3 ${kind === 'pharmacy' ? 'pharmacies' : 'labs'}`);
  const partners = await sql`
    SELECT p.*, u.email FROM partners p JOIN users u ON u.id = p.user_id
    WHERE p.user_id = ANY(${ids}::int[]) AND p.kind = ${kind} AND u.role = ${kind} AND u.approval_status IN ('approved', 'pending')
      AND (p.clinic_id IS NULL OR p.patient_orders IS NOT FALSE)`;
  if (partners.length !== ids.length) {
    res.status(404).json({ error: ids.length > 1 ? `One of those ${kind === 'pharmacy' ? 'pharmacies' : 'labs'} is not available on Vyasa any more — choose again` : `That ${kind} is not available on Vyasa` });
    return;
  }
  const fulfilment = str(b.fulfilment, 20);
  if (!FULFIL[kind].includes(fulfilment)) fail('Choose how you want it');
  const atHome = fulfilment === 'delivery' || fulfilment === 'home_collection';
  const noHome = partners.find(p => !p.home_service);
  if (atHome && noHome) fail(`${noHome.name} does not offer ${FULFIL_LABEL[fulfilment]}`);
  const address = str(b.address, 300);
  if (atHome && address.length < 8) fail('Enter the full address');
  const phone = digits(b.phone).slice(-10);
  if (phone.length !== 10) fail('Enter a 10-digit mobile number');
  const [dup] = await sql`
    SELECT id FROM partner_orders
    WHERE account_id = ${me} AND visit_id = ${v.id} AND kind = ${kind} AND status = ANY(${ORDER_OPEN}::text[])`;
  if (dup) fail(kind === 'pharmacy'
    ? 'These medicines are already ordered. Cancel that order first to send them elsewhere.'
    : 'These tests are already booked. Cancel that booking first to send them elsewhere.');

  const medicines = kind === 'pharmacy'
    ? rec.drugs.map((d: Record<string, any>) => ({
        drug: d.drug ?? '', form: d.form ?? '', strength: d.strength ?? '', dose: d.dose ?? '', route: d.route ?? '',
        frequency: d.frequency ?? '', duration: d.duration ?? '', instructions: d.instructions ?? '',
      }))
    : [];
  const rx = kind === 'pharmacy'
    ? { visit: rec, issuer: (await issuersFor([Number(v.doctor_id)]))[String(v.doctor_id)] ?? null }
    : null;
  const groupId = ids.length > 1 ? `pg-${randomUUID()}` : null;
  const made = partners.map(p => ({
    p, id: `po-${randomUUID()}`,
    // Each lab with its own list prices for the tests.
    items: kind === 'pharmacy' ? medicines : matchTests(tests, Array.isArray(p.tests) ? p.tests : []).map(m => ({ name: m.requested, labTest: m.name, price: m.price })),
  }));
  await sql.transaction(made.map(({ p, id, items }) => sql`
    INSERT INTO partner_orders (id, kind, account_id, profile_id, partner_id, visit_id, patient_record_id, clinic_id, doctor_id, doctor_name,
      visit_date, patient_name, patient_age, patient_sex, phone, address, fulfilment, note, items, rx, group_id, group_size)
    VALUES (${id}, ${kind}, ${me}, ${v.profile_id ?? null}, ${Number(p.user_id)}, ${v.id}, ${v.patient_id}, ${v.clinic_id ?? null},
      ${v.doctor_id ?? null}, ${v.doctor_name ?? null}, ${v.date ?? null}, ${maybeEncrypt(rec.patient.name || null)},
      ${rec.patient.age == null ? null : Number(rec.patient.age) || null}, ${rec.patient.gender || null},
      ${maybeEncrypt(phone)}, ${maybeEncrypt(address || null)}, ${fulfilment}, ${str(b.note, 300) || null},
      ${JSON.stringify(items)}::jsonb, ${rx ? JSON.stringify(rx) : null}::jsonb, ${groupId}, ${groupId ? ids.length : null})`));
  for (const { p, id, items } of made) {
    notifyUser(Number(p.user_id), 'partner_order', { id, kind });
    void sendPush(Number(p.user_id), { title: kind === 'lab' ? 'New test booking' : 'New prescription order', body: 'Tap to send your quote', link: '/partner/orders', tag: `order:${id}`, urgent: true });
    void alertClinicTeam(Number(p.user_id), id); // a clinic's own pharmacy / lab: its staff get it
    try {
      if (p.email) {
        const m = newPartnerOrderEmail({ partnerName: p.name, kind, patientName: rec.patient.name || 'A patient', count: items.length, fulfilment: FULFIL_LABEL[fulfilment], comparing: ids.length });
        sendMail(p.email as string, m.subject, m.html);
      }
    } catch (e) { console.error('[order email]', e); }
  }
  await savePin(made.map(m => m.id), b.pin, atHome);
  const out = await Promise.all(made.map(async m => orderToApi((await orderById(m.id))!, 'patient')));
  res.status(201).json(many ? { orders: out } : out[0]);
}));

// ─── Tests the patient chooses from a lab's list (no prescription needed) ────
// Nearby labs with their test menus and prices; the patient ticks the tests at
// one lab and books. Prices come from the lab's own list on the server; the lab
// confirms the total, as with any order.
router.get('/labs', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const num = (v: unknown) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) ? n : null; };
  let lat = num(req.query.lat), lng = num(req.query.lng);
  if (lat == null || lng == null || Math.abs(lat) > 90 || Math.abs(lng) > 180) { lat = null; lng = null; }
  const [u] = await sql`SELECT city FROM users WHERE id = ${req.user!.userId}`;
  const city = str(req.query.city, 80) || (u?.city as string | null) || '';
  const pincode = digits(req.query.pincode).slice(0, 6);
  const q = str(req.query.q, 60).toLowerCase();
  const found = await findNearbyPartners({ kind: 'lab', lat, lng, city, pincode });
  const labs = found
    .map(p => ({
      id: p.userId, name: p.name, address: p.address, city: p.city, hours: p.hours, homeService: p.homeService, verified: p.verified, far: p.far,
      km: p.km == null ? null : Math.round(p.km * 10) / 10,
      tests: p.tests.filter(t => t && typeof t.name === 'string' && t.name.trim()).map(t => ({ name: t.name, price: Number(t.price) || 0, tat: t.tat ?? '' })),
    }))
    .filter(l => !q || l.name.toLowerCase().includes(q) || l.tests.some(t => t.name.toLowerCase().includes(q)));
  res.json({ place: lat != null ? '' : (city || pincode), labs });
}));

// Two ways: tests ticked from one lab's list (partnerId + tests from its menu), or tests the patient
// writes themselves sent to up to 3 labs for quotes (partnerIds + any test names) — each lab's list
// prices are filled in where it has them; it confirms the total either way.
router.post('/orders/tests', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const me = req.user!.userId;
  const b = req.body ?? {};
  const written = Array.isArray(b.partnerIds);
  const ids = [...new Set((written ? b.partnerIds : [b.partnerId]).map((x: unknown) => Number(x)).filter((n: number) => Number.isInteger(n) && n > 0))] as number[];
  if (!ids.length) fail('Choose a lab');
  if (ids.length > 3) fail('Choose up to 3 labs');
  const partners = await sql`
    SELECT p.*, u.email FROM partners p JOIN users u ON u.id = p.user_id
    WHERE p.user_id = ANY(${ids}::int[]) AND p.kind = 'lab' AND u.role = 'lab' AND u.approval_status IN ('approved', 'pending')
      AND (p.clinic_id IS NULL OR p.patient_orders IS NOT FALSE)`;
  if (partners.length !== ids.length) {
    res.status(404).json({ error: ids.length > 1 ? 'One of those labs is not available on Vyasa any more — choose again' : 'That lab is not available on Vyasa any more — choose another' });
    return;
  }
  const wanted = [...new Set((Array.isArray(b.tests) ? b.tests : []).map((t: unknown) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)).filter((t: string) => t.length >= 2))] as string[];
  if (!wanted.length) fail(written ? 'Write the tests you need' : 'Choose at least one test');
  if (wanted.length > 30) fail('Up to 30 tests at a time');
  const itemsFor = (p: Record<string, any>) => {
    const menu: { name: string; price: number }[] = Array.isArray(p.tests) ? p.tests : [];
    if (written) return matchTests(wanted, menu).map(m => ({ name: m.requested, labTest: m.name, price: m.price }));
    return wanted.map(name => {
      const t = menu.find(m => String(m.name).trim().toLowerCase() === name.toLowerCase());
      if (!t) fail(`${p.name} doesn't list "${name}" any more — choose again`);
      return { name: t!.name, labTest: t!.name, price: Number(t!.price) || 0 };
    });
  };
  const fulfilment = str(b.fulfilment, 20);
  if (!FULFIL.lab.includes(fulfilment)) fail('Choose how you want it');
  const atHome = fulfilment === 'home_collection';
  const noHome = partners.find(p => !p.home_service);
  if (atHome && noHome) fail(`${noHome.name} does not offer ${FULFIL_LABEL[fulfilment]}`);
  const address = str(b.address, 300);
  if (atHome && address.length < 8) fail('Enter the full address');
  const phone = digits(b.phone).slice(-10);
  if (phone.length !== 10) fail('Enter a 10-digit mobile number');
  const [prof] = b.profileId ? await sql`SELECT * FROM patient_profiles WHERE id = ${str(b.profileId, 60)} AND account_id = ${me}` : [];
  const [acct] = await sql`SELECT name FROM users WHERE id = ${me}`;
  const pp = prof ? profileToApi(prof) : null;
  const groupId = ids.length > 1 ? `pg-${randomUUID()}` : null;
  const ref = `self-${randomUUID()}`;
  const made = partners.map(p => ({ p, id: `po-${randomUUID()}`, items: itemsFor(p) }));
  await sql.transaction(made.map(({ p, id, items }) => sql`
    INSERT INTO partner_orders (id, kind, account_id, profile_id, partner_id, visit_id, patient_name, patient_age, patient_sex, phone, address,
      fulfilment, note, items, rx, group_id, group_size, source)
    VALUES (${id}, 'lab', ${me}, ${prof?.id ?? null}, ${Number(p.user_id)}, ${ref}, ${maybeEncrypt(pp?.name || String(acct?.name ?? '') || null)},
      ${pp?.age == null ? null : Number(pp.age) || null}, ${pp?.sex || null}, ${maybeEncrypt(phone)}, ${maybeEncrypt(address || null)}, ${fulfilment},
      ${str(b.note, 300) || null}, ${JSON.stringify(items)}::jsonb, NULL, ${groupId}, ${groupId ? ids.length : null}, ${written ? 'written' : 'self'})`));
  for (const { p, id, items } of made) {
    notifyUser(Number(p.user_id), 'partner_order', { id, kind: 'lab' });
    void sendPush(Number(p.user_id), { title: 'New test booking', body: written ? 'A patient needs these tests — tap to send your price' : 'A patient chose tests from your list — tap to confirm', link: '/partner/orders', tag: `order:${id}`, urgent: true });
    await addNotification(Number(p.user_id), {
      type: 'partner_order', title: 'New test booking',
      message: `${items.length} test${items.length === 1 ? '' : 's'}${written ? '' : ' from your list'} · ${FULFIL_LABEL[fulfilment]}${ids.length > 1 ? ` · comparing ${ids.length} quotes` : ''}`,
      entityType: 'partner_order', entityId: id, link: '/partner/orders',
    });
    void alertClinicTeam(Number(p.user_id), id);
    try {
      if (p.email) {
        const m = newPartnerOrderEmail({ partnerName: p.name, kind: 'lab', patientName: pp?.name || String(acct?.name ?? 'A patient'), count: items.length, fulfilment: FULFIL_LABEL[fulfilment], comparing: ids.length });
        sendMail(p.email as string, m.subject, m.html);
      }
    } catch (e) { console.error('[test booking email]', e); }
  }
  await savePin(made.map(m => m.id), b.pin, atHome);
  const out = await Promise.all(made.map(async m => orderToApi((await orderById(m.id))!, 'patient')));
  res.status(201).json(written ? { orders: out } : out[0]);
}));

// ─── A prescription the patient uploads (photo / PDF) ────────────────────────
// For prescriptions from outside Vyasa: send the picture to up to 3 nearby
// pharmacies (medicines) or labs (tests). They read it and reply with a price;
// the patient compares and confirms, as with any order. The file is kept in
// private storage and opened only through short-lived links, by the patient
// and the businesses it was sent to.
const UPLOAD_MAX = 8 * 1024 * 1024;
const UPLOAD_EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

router.post('/orders/upload', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const me = req.user!.userId;
  const b = req.body ?? {};
  const kind = b.kind === 'lab' ? 'lab' : b.kind === 'pharmacy' ? 'pharmacy' : fail('Choose a pharmacy or a lab');
  const raw = typeof b.file?.data === 'string' ? b.file.data.replace(/^data:[^;]+;base64,/, '') : '';
  if (!raw) fail('Add a photo or PDF of the prescription');
  if (raw.length > Math.ceil(UPLOAD_MAX * 4 / 3) + 16) fail('The file must be 8 MB or smaller');
  const body = Buffer.from(raw, 'base64');
  const mime = String(sniffType(body) ?? '');
  if (!UPLOAD_EXT[mime]) fail('Upload the prescription as a photo (JPG / PNG) or a PDF');
  const ids = [...new Set((Array.isArray(b.partnerIds) ? b.partnerIds : []).map((x: unknown) => Number(x)).filter((n: number) => Number.isInteger(n) && n > 0))] as number[];
  if (!ids.length) fail(`Choose a ${kind}`);
  if (ids.length > 3) fail(`Choose up to 3 ${kind === 'pharmacy' ? 'pharmacies' : 'labs'}`);
  const partners = await sql`
    SELECT p.*, u.email FROM partners p JOIN users u ON u.id = p.user_id
    WHERE p.user_id = ANY(${ids}::int[]) AND p.kind = ${kind} AND u.role = ${kind} AND u.approval_status IN ('approved', 'pending')
      AND (p.clinic_id IS NULL OR p.patient_orders IS NOT FALSE)`;
  if (partners.length !== ids.length) fail(`One of those ${kind === 'pharmacy' ? 'pharmacies' : 'labs'} is not available on Vyasa any more — choose again`);
  const fulfilment = str(b.fulfilment, 20);
  if (!FULFIL[kind].includes(fulfilment)) fail('Choose how you want it');
  const atHome = fulfilment === 'delivery' || fulfilment === 'home_collection';
  const noHome = partners.find(p => !p.home_service);
  if (atHome && noHome) fail(`${noHome.name} does not offer ${FULFIL_LABEL[fulfilment]}`);
  const address = str(b.address, 300);
  if (atHome && address.length < 8) fail('Enter the full address');
  const phone = digits(b.phone).slice(-10);
  if (phone.length !== 10) fail('Enter a 10-digit mobile number');
  // Whose prescription: one of the family profiles, else the account holder.
  const [prof] = b.profileId ? await sql`SELECT * FROM patient_profiles WHERE id = ${str(b.profileId, 60)} AND account_id = ${me}` : [];
  const [acct] = await sql`SELECT name FROM users WHERE id = ${me}`;
  const pp = prof ? profileToApi(prof) : null;
  if (!storageReady()) fail('Uploading is not available right now — please try again later');
  const key = `rx-uploads/${new Date().toISOString().slice(0, 7)}/${randomUUID()}.${UPLOAD_EXT[mime]}`;
  await putFile(key, body, mime);
  const fileName = (typeof b.file?.name === 'string' ? b.file.name.replace(/[^\w.\- ()]/g, '').slice(0, 80) : '') || `prescription.${UPLOAD_EXT[mime]}`;
  const groupId = ids.length > 1 ? `pg-${randomUUID()}` : null;
  const visitRef = `upload-${randomUUID()}`;
  const made = partners.map(p => ({ p, id: `po-${randomUUID()}` }));
  await sql.transaction(made.map(({ p, id }) => sql`
    INSERT INTO partner_orders (id, kind, account_id, profile_id, partner_id, visit_id, patient_name, patient_age, patient_sex, phone, address, fulfilment, note,
      items, rx, group_id, group_size, source, upload_key, upload_mime, upload_name)
    VALUES (${id}, ${kind}, ${me}, ${prof?.id ?? null}, ${Number(p.user_id)}, ${visitRef}, ${maybeEncrypt(pp?.name || String(acct?.name ?? '') || null)},
      ${pp?.age == null ? null : Number(pp.age) || null}, ${pp?.sex || null}, ${maybeEncrypt(phone)}, ${maybeEncrypt(address || null)}, ${fulfilment},
      ${str(b.note, 300) || null}, '[]'::jsonb, NULL, ${groupId}, ${groupId ? ids.length : null}, 'upload', ${key}, ${mime}, ${fileName})`));
  for (const { p, id } of made) {
    notifyUser(Number(p.user_id), 'partner_order', { id, kind });
    void sendPush(Number(p.user_id), { title: kind === 'lab' ? 'New test booking (prescription photo)' : 'New prescription order (photo)', body: 'Tap to read it and send your quote', link: '/partner/orders', tag: `order:${id}`, urgent: true });
    await addNotification(Number(p.user_id), {
      type: 'partner_order', title: kind === 'lab' ? 'New test booking — prescription photo' : 'New prescription order — prescription photo',
      message: `${FULFIL_LABEL[fulfilment]}${ids.length > 1 ? ` · comparing ${ids.length} quotes` : ''}`, entityType: 'partner_order', entityId: id, link: '/partner/orders',
    });
    void alertClinicTeam(Number(p.user_id), id);
    try {
      if (p.email) {
        const m = newPartnerOrderEmail({ partnerName: p.name, kind, patientName: pp?.name || String(acct?.name ?? 'A patient'), count: 0, fulfilment: FULFIL_LABEL[fulfilment], comparing: ids.length });
        sendMail(p.email as string, m.subject, m.html);
      }
    } catch (e) { console.error('[upload order email]', e); }
  }
  await savePin(made.map(m => m.id), b.pin, atHome);
  const out = await Promise.all(made.map(async m => orderToApi((await orderById(m.id))!, 'patient')));
  res.status(201).json({ orders: out });
}));

/** A short-lived link to the uploaded prescription — for the patient who sent it, or the business it was sent to. */
async function uploadLink(req: Request, res: Response, who: 'patient' | 'partner') {
  const [o] = await sql`SELECT upload_key, upload_name, upload_mime, account_id, partner_id FROM partner_orders WHERE id = ${String(req.params.id)}`;
  const mine = o && (who === 'patient' ? Number(o.account_id) === req.user!.userId : Number(o.partner_id) === req.user!.userId);
  if (!mine || !o.upload_key) { res.status(404).json({ error: 'No prescription file for this order' }); return; }
  res.json({ url: await fileLink(String(o.upload_key), String(o.upload_name ?? 'prescription'), String(o.upload_mime ?? 'application/octet-stream'), 300) });
}
router.get('/orders/:id/upload', requireAuth, handle(async (req, res) => { if (!patientOnly(req, res)) return; await uploadLink(req, res, 'patient'); }));
router.get('/partner/orders/:id/upload', requireAuth, handle(async (req, res) => { if (!partnerOnly(req, res)) return; await uploadLink(req, res, 'partner'); }));

router.get('/orders', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const rows = await sql`
    SELECT o.id, o.kind, o.account_id, o.profile_id, o.partner_id, o.visit_id, o.doctor_name, o.visit_date, o.patient_name, o.patient_age,
           o.patient_sex, o.phone, o.address, o.fulfilment, o.note, o.items, o.status, o.quote_total, o.partner_note, o.slot, o.report_name,
           (o.report_data_url IS NOT NULL) AS has_report, o.group_id, o.group_size, o.quote_items, o.created_at, o.updated_at, o.completed_at, o.source, o.sent_by, o.consent_at, o.consent_how, o.upload_name, (o.upload_key IS NOT NULL) AS has_upload, o.delivery_lat, o.delivery_lng,
           o.lab_values, o.lab_notes, o.sample_id, o.collected_at, o.processing_at, o.released_at, o.released_by, o.report_no,
           p.name AS partner_name, p.phone AS partner_phone, p.address AS partner_address, p.city AS partner_city, p.hours AS partner_hours
    FROM partner_orders o LEFT JOIN partners p ON p.user_id = o.partner_id
    WHERE o.account_id = ${req.user!.userId}
    ORDER BY o.created_at DESC LIMIT 100`;
  res.json(rows.map(o => orderToApi(o, 'patient')));
}));

const CHOSEN = ['confirmed', 'ready', 'out_for_delivery', 'sample_collected', 'completed'];
router.post('/orders/:id/confirm', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const id = String(req.params.id), me = req.user!.userId;
  // Confirm this quote — unless another in its comparison was already confirmed —
  // and close the others in one go: they're told the patient chose elsewhere.
  const [mine, others] = await sql.transaction([
    sql`
      UPDATE partner_orders o SET status = 'confirmed', confirmed_at = NOW(), updated_at = NOW()
      WHERE o.id = ${id} AND o.account_id = ${me} AND o.status = 'quoted'
        AND NOT EXISTS (SELECT 1 FROM partner_orders x WHERE o.group_id IS NOT NULL AND x.group_id = o.group_id AND x.id <> o.id AND x.status = ANY(${CHOSEN}::text[]))
      RETURNING partner_id`,
    sql`
      UPDATE partner_orders s SET status = 'not_chosen', updated_at = NOW()
      WHERE s.group_id = (SELECT c.group_id FROM partner_orders c WHERE c.id = ${id} AND c.account_id = ${me} AND c.status = 'confirmed')
        AND s.id <> ${id} AND s.status IN ('sent', 'quoted')
      RETURNING id, partner_id`,
  ]) as Record<string, any>[][];
  if (!mine.length) { res.status(409).json({ error: 'This order can no longer be confirmed' }); return; }
  notifyUser(Number(mine[0].partner_id), 'partner_order', { id });
  for (const s of others) notifyUser(Number(s.partner_id), 'partner_order', { id: s.id });
  res.json(orderToApi((await orderById(id))!, 'patient'));
}));

router.post('/orders/:id/cancel', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const [o] = await sql`
    UPDATE partner_orders SET status = 'cancelled', updated_at = NOW()
    WHERE id = ${req.params.id} AND account_id = ${req.user!.userId} AND status IN ('sent', 'quoted', 'confirmed') RETURNING partner_id`;
  if (!o) { res.status(409).json({ error: 'This order is already on its way and can no longer be cancelled here — please call them' }); return; }
  notifyUser(Number(o.partner_id), 'partner_order', { id: req.params.id });
  await addNotification(Number(o.partner_id), { type: 'partner_update', title: 'An order was cancelled by the patient',
    message: `Order ${String(req.params.id).slice(0, 8)} — no need to prepare it.`, entityType: 'order', entityId: String(req.params.id), link: '/partner/orders' });
  res.json(orderToApi((await orderById(req.params.id))!, 'patient'));
}));

router.get('/orders/:id/report', requireAuth, handle(async (req, res) => {
  if (!patientOnly(req, res)) return;
  const [o] = await sql`SELECT report_data_url, report_name FROM partner_orders WHERE id = ${req.params.id} AND account_id = ${req.user!.userId}`;
  if (!o?.report_data_url) { res.status(404).json({ error: 'No report yet' }); return; }
  res.json({ reportDataUrl: o.report_data_url, reportName: o.report_name ?? '' });
}));

// The pharmacy's / lab's side
/** Who did what in a clinic's pharmacy / lab (clinic owner / manager only — see partnerStaff). */
router.get('/partner/activity', requireAuth, handle(async (req, res) => {
  if (!partnerOnly(req, res)) return;
  const rows = await sql`
    SELECT actor_name, what, at FROM partner_activity WHERE partner_id = ${req.user!.userId} ORDER BY at DESC LIMIT 60`;
  res.json(rows.map(r => ({ who: r.actor_name ?? '', what: r.what, at: r.at })));
}));

router.get('/partner/orders', requireAuth, handle(async (req, res) => {
  if (!partnerOnly(req, res)) return;
  const rows = await sql`
    SELECT o.id, o.kind, o.account_id, o.profile_id, o.partner_id, o.visit_id, o.doctor_name, o.visit_date, o.patient_name, o.patient_age,
           o.patient_sex, o.phone, o.address, o.fulfilment, o.note, o.items, o.rx, o.status, o.quote_total, o.partner_note, o.slot, o.report_name, o.picked,
           (o.report_data_url IS NOT NULL) AS has_report, o.group_id, o.group_size, o.quote_items, o.created_at, o.updated_at, o.completed_at, o.source, o.sent_by, o.consent_at, o.consent_how, o.upload_name, (o.upload_key IS NOT NULL) AS has_upload, o.delivery_lat, o.delivery_lng,
           o.lab_values, o.lab_notes, o.sample_id, o.collected_at, o.processing_at, o.released_at, o.released_by, o.report_no,
           p.name AS partner_name, p.phone AS partner_phone, p.address AS partner_address, p.city AS partner_city, p.hours AS partner_hours
    FROM partner_orders o LEFT JOIN partners p ON p.user_id = o.partner_id
    WHERE o.partner_id = ${req.user!.userId}
    ORDER BY (o.status = ANY(${ORDER_OPEN}::text[])) DESC, o.created_at DESC LIMIT 200`;
  res.json(rows.map(o => orderToApi(o, 'partner')));
}));

async function myOrder(req: Request, res: Response) {
  const o = await orderById(String(req.params.id));
  if (!o || Number(o.partner_id) !== req.user!.userId) { res.status(404).json({ error: 'Order not found' }); return null; }
  return o;
}

router.post('/partner/orders/:id/respond', requireAuth, handle(async (req, res) => {
  if (!partnerOnly(req, res)) return;
  const o = await myOrder(req, res); if (!o) return;
  if (o.status === 'not_chosen') fail('The patient went with another quote for this prescription');
  if (!['sent', 'quoted'].includes(o.status)) fail('This order has already moved on');
  const note = str(req.body?.note, 300);
  const comparing = Number(o.group_size) > 1;
  if (req.body?.action === 'decline') {
    await sql`UPDATE partner_orders SET status = 'declined', partner_note = ${note || null}, updated_at = NOW() WHERE id = ${o.id} AND status = ${o.status}`;
    const n = (await orderById(o.id))!;
    await tellPatient(n, o.kind === 'pharmacy' ? 'could not take your order' : 'could not take your test booking',
      `${o.partner_name} can't take this order${note ? `: “${note}”` : ''}. ${comparing ? 'The other quotes you asked for are still coming.' : `You can send it to another ${o.kind} from My orders.`}`);
    res.json(orderToApi(n, 'partner')); return;
  }
  // A doctor's order: the patient already agreed in the clinic — accepting starts the work (price optional).
  if (o.source === 'doctor') {
    if (req.body?.action !== 'accept') fail('Accept the order, or use “Can’t take it”');
    const price = req.body?.total === undefined || req.body?.total === '' ? null : Math.round(Number(req.body.total));
    if (price !== null && (!Number.isFinite(price) || price < 0 || price > 1_000_000)) fail('Enter the price in rupees, or leave it empty');
    await sql`
      UPDATE partner_orders SET status = 'confirmed', quote_total = ${price}, partner_note = ${note || null},
        slot = ${o.kind === 'lab' ? str(req.body?.slot, 80) || null : null}, quoted_at = COALESCE(quoted_at, NOW()), updated_at = NOW()
      WHERE id = ${o.id} AND status = 'sent'`;
    const n = (await orderById(o.id))!;
    await tellPatient(n, o.kind === 'lab' ? 'accepted the test order' : 'accepted the prescription', `${o.partner_name} is ${o.kind === 'lab' ? 'arranging your tests' : 'preparing your medicines'}.`);
    res.json(orderToApi(n, 'partner')); return;
  }
  const total = Math.round(Number(req.body?.total));
  if (!Number.isFinite(total) || total < 0 || total > 1_000_000) fail('Enter the total price in rupees');
  const slot = o.kind === 'lab' ? str(req.body?.slot, 80) : '';
  // What they have: one true/false per line (all available if not given).
  const lines = Array.isArray(o.items) ? o.items.length : 0;
  const has = lines > 0 && Array.isArray(req.body?.available) && req.body.available.length === lines
    ? (req.body.available as unknown[]).map(x => x !== false) : null; // an uploaded prescription has no lines
  if (has && !has.some(Boolean)) fail('Nothing available? Use “Can’t take it” instead');
  await sql`
    UPDATE partner_orders SET status = 'quoted', quote_total = ${total}, partner_note = ${note || null}, slot = ${slot || null},
      quote_items = ${has ? JSON.stringify(has) : null}::jsonb, quoted_at = COALESCE(quoted_at, NOW()), updated_at = NOW()
    WHERE id = ${o.id} AND status = ${o.status}`;
  const n = (await orderById(o.id))!;
  const missing = has ? has.filter(x => !x).length : 0;
  await tellPatient(n, comparing ? 'sent a quote — compare and confirm' : 'replied with a price — please confirm',
    `${o.partner_name} can ${o.kind === 'pharmacy' ? 'supply your medicines' : 'do your tests'} for ₹${total}${missing ? ` (${lines - missing} of ${lines} available)` : ''}${slot ? `, ${slot}` : ''}${note ? ` (“${note}”)` : ''}. Open Vyasa to ${comparing ? 'compare quotes and ' : ''}confirm.`);
  res.json(orderToApi(n, 'partner'));
}));

/** Pharmacy: confirmed → ready (pickup) / out_for_delivery (delivery) → completed. Lab: confirmed → sample_collected (the report completes it). */
function nextStatuses(o: Record<string, any>): string[] {
  if (o.kind === 'pharmacy') {
    if (o.status === 'confirmed') return [o.fulfilment === 'delivery' ? 'out_for_delivery' : 'ready'];
    if (o.status === 'ready' || o.status === 'out_for_delivery') return ['completed'];
    return [];
  }
  return o.status === 'confirmed' ? ['sample_collected'] : [];
}
const STATUS_NEWS: Record<string, [string, string]> = {
  ready: ['your medicines are ready', 'Your medicines are packed and ready for pickup.'],
  out_for_delivery: ['your medicines are on the way', 'Your medicines are out for delivery.'],
  completed: ['order completed', 'Your order is complete. Thank you!'],
  sample_collected: ['sample collected', 'Your sample has been collected. The report will appear in your records when it is ready.'],
};

router.post('/partner/orders/:id/status', requireAuth, handle(async (req, res) => {
  if (!partnerOnly(req, res)) return;
  const o = await myOrder(req, res); if (!o) return;
  const next = str(req.body?.status, 30);
  if (!nextStatuses(o).includes(next)) fail('That step is not possible for this order now');
  const sampleId = next === 'sample_collected' ? await nextSampleNo(`partner:${o.partner_id}`) : null;
  const [u] = await sql`
    UPDATE partner_orders SET status = ${next}, updated_at = NOW(), completed_at = CASE WHEN ${next} = 'completed' THEN NOW() ELSE completed_at END,
      sample_id = COALESCE(${sampleId}, sample_id), collected_at = CASE WHEN ${next} = 'sample_collected' THEN NOW() ELSE collected_at END
    WHERE id = ${o.id} AND status = ${o.status} RETURNING id`;
  if (!u) fail('The order changed meanwhile — refresh and try again');
  const n = (await orderById(o.id))!;
  const [headline, detail] = STATUS_NEWS[next];
  await tellPatient(n, headline, detail);
  res.json(orderToApi(n, 'partner'));
}));

const REPORT_RE = /^data:(application\/pdf|image\/(?:png|jpe?g|webp));base64,[A-Za-z0-9+/=\s]+$/;
router.post('/partner/orders/:id/report', requireAuth, handle(async (req, res) => {
  if (!partnerOnly(req, res)) return;
  const o = await myOrder(req, res); if (!o) return;
  if (o.kind !== 'lab') fail('Only labs upload reports');
  if (!['confirmed', 'sample_collected'].includes(o.status)) fail('Upload the report after the patient has confirmed the booking');
  const dataUrl = typeof req.body?.dataUrl === 'string' ? req.body.dataUrl : '';
  if (!REPORT_RE.test(dataUrl)) fail('Upload the report as a PDF or a photo (JPG/PNG)');
  if (dataUrl.length > 8_000_000) fail('The report is too large — keep it under 6 MB');
  const name = str(req.body?.fileName, 120) || 'Lab report';
  // Optional: the values, one per test or parameter, so they land in the doctor's lab table.
  const values = (Array.isArray(req.body?.values) ? req.body.values : []).slice(0, 60)
    .map((v: Record<string, unknown>) => ({ name: str(v?.name, 80), value: str(v?.value, 40), unit: str(v?.unit, 30), ref: str(v?.ref, 40) }))
    .filter((v: { name: string; value: string }) => v.name && v.value);
  const valuesJson = values.length ? JSON.stringify(values) : null;
  const [u] = await sql`
    UPDATE partner_orders SET report_data_url = ${dataUrl}, report_name = ${name}, report_values = ${valuesJson}::jsonb, status = 'completed', completed_at = NOW(), updated_at = NOW()
    WHERE id = ${o.id} AND status = ${o.status} RETURNING id`;
  if (!u) fail('The order changed meanwhile — refresh and try again');
  // Into the patient's clinic record too: the doctor sees it in the Labs tab
  // and the patient in My records, through the same screens as any lab result.
  if (o.patient_record_id && o.clinic_id) {
    const items = (Array.isArray(o.items) ? o.items : []) as Record<string, any>[];
    const tests = items.map(i => i.name).filter(Boolean).join(', ').slice(0, 300) || 'Lab tests';
    const now = new Date();
    const result = values.length ? values.map((v: { name: string; value: string; unit: string }) => `${v.name} ${v.value}${v.unit ? ' ' + v.unit : ''}`).join('; ').slice(0, 1000) : null;
    // One test that the consultation had ordered: the report completes that order.
    const own = items.length === 1 ? await openConsultOrder(o.visit_id, o.patient_record_id, testNames(String(items[0].labTest || items[0].name || ''), items)) : null;
    const [filled] = own ? await sql`
      UPDATE lab_orders SET status = 'resulted', result_time = ${now.toISOString()}, report_data_url = ${dataUrl}, lab_name = ${o.partner_name ?? null},
        report_date = ${now.toISOString().slice(0, 10)}, notes = ${`Report uploaded by ${o.partner_name ?? 'the lab'} through Vyasa`},
        params = ${valuesJson}::jsonb, result = ${result}
      WHERE id = ${own} AND status = 'ordered' RETURNING id` : [];
    if (!filled) await sql`
      INSERT INTO lab_orders (id, patient_id, clinic_id, doctor_id, test_name, ordered_by, ordered_at, status, result_time, report_data_url, lab_name, report_date, notes, params, result)
      VALUES (${`lab-${o.id}`}, ${o.patient_record_id}, ${o.clinic_id}, ${o.doctor_id ?? null}, ${tests}, ${o.doctor_name ?? null},
              ${new Date(o.created_at).toISOString()}, 'resulted', ${now.toISOString()}, ${dataUrl}, ${o.partner_name ?? null},
              ${now.toISOString().slice(0, 10)}, ${`Report uploaded by ${o.partner_name ?? 'the lab'} through Vyasa`},
              ${valuesJson}::jsonb, ${result})
      ON CONFLICT (id) DO UPDATE SET report_data_url = EXCLUDED.report_data_url, result_time = EXCLUDED.result_time,
        report_date = EXCLUDED.report_date, status = 'resulted', params = COALESCE(EXCLUDED.params, lab_orders.params),
        result = COALESCE(EXCLUDED.result, lab_orders.result)`;
    if (o.doctor_id) notifyUser(Number(o.doctor_id), 'lab_report', { patientId: o.patient_record_id, labName: o.partner_name ?? '' });
  }
  const n = (await orderById(o.id))!;
  await tellPatient(n, 'your test report is ready', 'Your report has been uploaded. It is in My orders and My records, and your doctor can see it too.');
  res.json(orderToApi(n, 'partner'));
}));

// ─── A lab's report made on Vyasa ────────────────────────────────────────────
// After collecting the sample the lab enters the values for each test in its
// own screen (kept with the lab) and approves them. Approving completes the
// order, puts the values into the patient's record (the doctor's lab table and
// My records) and gives the report a number; the lab prints it on its letterhead
// or its own pad, and the patient can open it too. Uploading a PDF still works.

type TestValues = { testName: string; values: LabRow[]; notes: string };
function cleanTests(raw: unknown): TestValues[] {
  return (Array.isArray(raw) ? raw : []).slice(0, 20).map((t: Record<string, unknown>) => ({
    testName: str(t?.testName, 120), values: cleanRows(t?.values), notes: str(t?.notes, 1000),
  })).filter(t => t.testName);
}

router.post('/partner/orders/:id/processing', requireAuth, handle(async (req, res) => {
  if (!partnerOnly(req, res)) return;
  const o = await myOrder(req, res); if (!o) return;
  if (o.kind !== 'lab' || o.status !== 'sample_collected') fail('Collect the sample first');
  await sql`UPDATE partner_orders SET processing_at = COALESCE(processing_at, NOW()), updated_at = NOW() WHERE id = ${o.id}`;
  res.json(orderToApi((await orderById(o.id))!, 'partner'));
}));

router.put('/partner/orders/:id/values', requireAuth, handle(async (req, res) => {
  if (!partnerOnly(req, res)) return;
  const o = await myOrder(req, res); if (!o) return;
  if (o.kind !== 'lab') fail('Only labs enter results');
  if (o.status !== 'sample_collected') fail('Collect the sample first');
  const tests = cleanTests(req.body?.tests);
  await sql`
    UPDATE partner_orders SET lab_values = ${JSON.stringify(tests)}::jsonb, processing_at = COALESCE(processing_at, NOW()), updated_at = NOW()
    WHERE id = ${o.id}`;
  if (req.body?.saveFormat) {
    for (const t of tests) await saveFormat(`partner:${o.partner_id}`, t.testName, t.values.map(v => ({ name: v.name, unit: v.unit, ref: v.ref })));
  }
  res.json(orderToApi((await orderById(o.id))!, 'partner'));
}));

router.post('/partner/orders/:id/release', requireAuth, handle(async (req, res) => {
  if (!partnerOnly(req, res)) return;
  const o = await myOrder(req, res); if (!o) return;
  if (o.kind !== 'lab') fail('Only labs send reports');
  if (o.status !== 'sample_collected') fail('Collect the sample first');
  const tests = cleanTests(o.lab_values);
  if (!tests.some(t => t.values.some(v => v.value))) fail('Enter the results first');
  const key = `partner:${o.partner_id}`;
  const reportNo = await nextReportNo(key);
  const flat = tests.flatMap(t => t.values.filter(v => v.value));
  const by = String(req.user!.actorName || req.user!.name || o.partner_name || 'Lab');
  const [u] = await sql`
    UPDATE partner_orders SET status = 'completed', completed_at = NOW(), updated_at = NOW(), released_at = NOW(), released_by = ${by},
      report_no = ${reportNo}, report_values = ${JSON.stringify(flat)}::jsonb, report_name = COALESCE(report_name, ${`Lab report ${reportNo}`})
    WHERE id = ${o.id} AND status = 'sample_collected' RETURNING id`;
  if (!u) fail('The order changed meanwhile — refresh and try again');
  // Into the patient's clinic record: one row per test, all on this report.
  if (o.patient_record_id && o.clinic_id) {
    const header = headerOf(await benchFor({ userId: Number(o.partner_id), role: 'lab', clinicId: '' }), (await loadBench(key)).settings);
    const now = new Date().toISOString();
    for (const [i, t] of tests.entries()) {
      const vals = t.values.filter(v => v.value);
      if (!vals.length) continue;
      // The consultation's own order for this test, when it is still waiting, takes the result.
      const own = await openConsultOrder(o.visit_id, o.patient_record_id, testNames(t.testName, o.items));
      if (own) {
        const [filled] = await sql`
          UPDATE lab_orders SET status = 'resulted', test_name = ${t.testName}, result_time = ${now}, lab_name = ${header.name}, report_date = ${istDateStr(0)},
            notes = ${t.notes || null}, params = ${JSON.stringify(vals)}::jsonb, result = ${summary(vals) || null}, sample_id = ${o.sample_id ?? null},
            collected_at = ${o.collected_at ? new Date(o.collected_at).toISOString() : null}, released_at = ${now}, released_by = ${by},
            report_no = ${reportNo}, bench_key = ${key}
          WHERE id = ${own} AND status = 'ordered' RETURNING id`;
        if (filled) continue;
      }
      await sql`
        INSERT INTO lab_orders (id, patient_id, clinic_id, doctor_id, test_name, ordered_by, ordered_at, status, result_time, lab_name, report_date,
                                notes, params, result, sample_id, collected_at, released_at, released_by, report_no, bench_key)
        VALUES (${`lab-${o.id}-${i}`}, ${o.patient_record_id}, ${o.clinic_id}, ${o.doctor_id ?? null}, ${t.testName}, ${o.doctor_name ?? null},
                ${new Date(o.created_at).toISOString()}, 'resulted', ${now}, ${header.name}, ${istDateStr(0)},
                ${t.notes || null}, ${JSON.stringify(vals)}::jsonb, ${summary(vals) || null}, ${o.sample_id ?? null},
                ${o.collected_at ? new Date(o.collected_at).toISOString() : null}, ${now}, ${by}, ${reportNo}, ${key})
        ON CONFLICT (id) DO UPDATE SET params = EXCLUDED.params, result = EXCLUDED.result, notes = EXCLUDED.notes, result_time = EXCLUDED.result_time,
          released_at = EXCLUDED.released_at, released_by = EXCLUDED.released_by, report_no = EXCLUDED.report_no, status = 'resulted'`;
    }
    if (o.doctor_id) notifyUser(Number(o.doctor_id), 'lab_report', { patientId: o.patient_record_id, labName: header.name });
  }
  const n = (await orderById(o.id))!;
  await tellPatient(n, 'your test report is ready', 'Your report is ready. Open it in My orders or My records; your doctor can see it too.');
  res.json(orderToApi(n, 'partner'));
}));

export default router;
