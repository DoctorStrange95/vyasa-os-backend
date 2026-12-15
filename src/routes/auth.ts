import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import sql from '../db';
import { requireAuth, AuthPayload } from '../middleware/auth';
import { creditSignup } from '../lib/referrals';
import { readCertificate, recordCertificate, storeCertificate, type ReadyCert } from '../lib/regCertificate';
import { getSettings } from '../lib/settings';
import { actorLevel } from '../lib/partnerStaff';
import { recordEvent } from '../lib/events';

const ORG_NAME = /\b(hospitals?|clinics?|nursing\s*home|medical\s*(cent(er|re)|college|store)|health\s*care|healthcare|diagnostics?|polyclinic|pharmacy|chemists?|labs?|laboratory|pvt\.?|private\s+limited|ltd\.?|trust|foundation)\b/i;
const router = Router();

const SELF_SIGNUP_ROLES = ['clinic_admin', 'doctor', 'nurse', 'pharmacist', 'labtech', 'receptionist', 'billing', 'admin'];

const RegisterSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(6),
  role: z.string().optional(),
  specialty: z.string().optional(),
  degrees: z.string().optional(),
  phone: z.string().optional(),
  licenseNumber: z.string().optional(),
  medicalCouncil: z.string().optional(),
  regState: z.string().optional(),
  state: z.string().optional(),
  city: z.string().optional(),
  googleId: z.string().optional(),
  profilePhotoUrl: z.string().optional(),
  clinicIds: z.string().optional(),
  clinicName: z.string().optional(),
  // A doctor's own fees, typed at sign-up (clinic visit; phone / video).
  consultationFee: z.union([z.string(), z.number()]).optional(),
  onlineFee: z.union([z.string(), z.number()]).optional(),
  invitedByUserId: z.number().optional(),
  refCode: z.string().max(20).optional(),
  refSource: z.string().max(10).optional(),
  // Medical registration certificate (base64), required for doctors who sign up themselves.
  regCertificate: z.object({ name: z.string().max(200).optional(), data: z.string() }).optional(),
});

const LoginSchema = z.object({
  email: z.string().min(1),   // accepts email OR phone — validated below
  password: z.string(),
  lat: z.number().optional(),
  lng: z.number().optional(),
  locationLabel: z.string().optional(),
});

export async function logLoginSession(
  req: Request,
  user: { id: number; name: string; email: string; role: string },
  geo?: { lat?: number; lng?: number; locationLabel?: string },
) {
  const ip = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim()
    ?? req.socket.remoteAddress ?? null;
  const ua = req.headers['user-agent'] ?? null;
  await sql`
    INSERT INTO login_sessions (user_id, user_name, user_email, user_role, ip_address, user_agent, lat, lng, location_label)
    VALUES (${user.id}, ${user.name}, ${user.email}, ${user.role},
            ${ip}, ${ua}, ${geo?.lat ?? null}, ${geo?.lng ?? null}, ${geo?.locationLabel ?? null})
  `;
}

export function makeTokens(payload: AuthPayload) {
  const accessToken = jwt.sign(payload, process.env.JWT_SECRET!, { expiresIn: '15m' });
  const refreshToken = uuidv4();
  return { accessToken, refreshToken };
}

// ─── Register ────────────────────────────────────────────────────────────────

router.post('/register', async (req: Request, res: Response) => {
  const parsed = RegisterSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0].message });
    return;
  }
  const { name, email, password, role, specialty, degrees, phone, licenseNumber, medicalCouncil, regState, state, city, googleId, profilePhotoUrl, clinicIds, clinicName: invitedClinicName, invitedByUserId } = parsed.data;

  // Only doctors and invited clinic staff sign up here, and every one of them
  // waits for approval. The role used to be taken from the request as-is, and
  // 'superadmin' was auto-approved — anyone could have made themselves one.
  // Superadmins come from env (see index.ts), clinic managers from /org/register,
  // patients, pharmacies and labs from /portal/signup.
  const effectiveRole = role ?? 'clinic_admin';
  if (!SELF_SIGNUP_ROLES.includes(effectiveRole)) {
    res.status(400).json({ error: 'This kind of account cannot be created here' });
    return;
  }
  // A doctor account is one person: a hospital or clinic name here means they
  // meant /org-register (a hospital that signed up as a "doctor").
  if (['doctor', 'clinic_admin'].includes(effectiveRole) && ORG_NAME.test(String(name))) {
    res.status(400).json({ error: "This looks like a hospital or clinic name. Enter the doctor's own name, as on the registration certificate — or register the hospital at app.vyasaa.com/org-register." });
    return;
  }
  // Doctors signing up on their own must attach their registration certificate.
  // (Doctors invited by a clinic can add it later from the waiting screen.)
  const invited = invitedByUserId != null || !!clinicIds;
  const certRequired = ['clinic_admin', 'doctor'].includes(effectiveRole) && !invited && (await getSettings()).doctorCertificateRequired;
  let cert: ReadyCert | null = null;
  let certKey = '';
  if (certRequired || parsed.data.regCertificate) {
    const checked = readCertificate(parsed.data.regCertificate);
    if ('error' in checked) {
      if (certRequired) { res.status(400).json({ error: checked.error }); return; }
    } else {
      cert = checked;
    }
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const approvalStatus = 'pending';

  // Check existing. A previously REJECTED account is allowed to reapply — we
  // reuse the same row (overwriting it with the new application and resetting
  // to pending) instead of deleting, which avoids any foreign-key issues.
  // Active / pending / blocked (suspended) accounts still cannot re-register.
  const [existing] = await sql`SELECT id, approval_status FROM users WHERE email = ${email}`;
  if (existing && existing.approval_status !== 'rejected') {
    res.status(409).json({ error: 'Email already registered' });
    return;
  }

  if (cert) {
    try { certKey = await storeCertificate(cert); }
    catch (e) {
      console.error('[register] certificate upload failed', e);
      recordEvent('upload_failed', 'A doctor could not upload their certificate at sign-up', { reason: e instanceof Error ? e.message.slice(0, 200) : '' });
      res.status(503).json({ error: 'Could not upload your certificate just now — please try again in a minute.' }); return;
    }
  }

  let user;
  if (existing) {
    // Re-application of a rejected doctor — refresh their record back to pending
    [user] = await sql`
      UPDATE users SET
        name = ${name}, password_hash = ${passwordHash}, role = ${effectiveRole},
        specialty = ${specialty ?? null}, degrees = ${degrees ?? null}, phone = ${phone ?? null},
        license_number = ${licenseNumber ?? null}, medical_council = ${medicalCouncil ?? null},
        reg_state = ${regState ?? null}, state = ${state ?? null}, city = ${city ?? null},
        google_id = ${googleId ?? null}, approval_status = ${approvalStatus}, rejection_reason = NULL,
        profile_photo_url = COALESCE(NULLIF(${profilePhotoUrl ?? null}, ''), profile_photo_url),
        invited_clinic_ids = ${clinicIds ?? null}, invited_clinic_name = ${invitedClinicName ?? null},
        invited_by_user_id = ${invitedByUserId ?? null}, created_at = NOW()
      WHERE id = ${existing.id}
      RETURNING id, name, email, role, specialty, degrees, phone, clinic_id, approval_status
    `;
  } else {
    [user] = await sql`
      INSERT INTO users (name, email, password_hash, role, specialty, degrees, phone, license_number, medical_council, reg_state, state, city, google_id, profile_photo_url, approval_status, invited_clinic_ids, invited_clinic_name, invited_by_user_id)
      VALUES (${name}, ${email}, ${passwordHash}, ${effectiveRole}, ${specialty ?? null}, ${degrees ?? null}, ${phone ?? null},
              ${licenseNumber ?? null}, ${medicalCouncil ?? null}, ${regState ?? null}, ${state ?? null}, ${city ?? null}, ${googleId ?? null}, ${profilePhotoUrl ?? null}, ${approvalStatus},
              ${clinicIds ?? null}, ${invitedClinicName ?? null}, ${invitedByUserId ?? null})
      RETURNING id, name, email, role, specialty, degrees, phone, clinic_id, approval_status
    `;
    // A brand-new account opened from someone's invite link (a reapplication never counts).
    await creditSignup(Number(user.id), parsed.data.refCode, parsed.data.refSource);
  }
  if (cert && certKey) await recordCertificate(Number(user.id), certKey, cert).catch(e => console.error('[register] certificate record failed', e));

  // Auto-create a default clinic for anyone who owns their own practice.
  // Solo doctors previously kept a NULL clinic_id, which became '' in the JWT.
  // Because the data queries matched `clinic_id = ''`, every independent solo
  // doctor shared a single bucket and could read the others' patients. Giving
  // each practice owner their own clinic keeps them isolated.
  let clinicId = user.clinic_id as string | null;
  // Someone joining an existing clinic must not be handed a clinic of their
  // own — they belong to the inviter's, and receive it when approved.
  const joiningExistingClinic = invitedByUserId != null || !!clinicIds;
  const ownsTheirPractice = effectiveRole === 'clinic_admin'
    || (effectiveRole === 'doctor' && !joiningExistingClinic);
  if (ownsTheirPractice && !clinicId) {
    clinicId = `clinic_${user.id}`;
    // Their own clinic's name and fees as typed at sign-up (defaults otherwise).
    const clinicName = (!joiningExistingClinic && invitedClinicName?.trim().slice(0, 120)) || `${name}'s Clinic`;
    const fee = (v: unknown) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 && n <= 100000 ? n : null; };
    const visitFee = fee(parsed.data.consultationFee), teleFee = fee(parsed.data.onlineFee);
    await sql`UPDATE users SET consultation_fee = COALESCE(${visitFee}, consultation_fee), tele_fee = COALESCE(${teleFee}, tele_fee) WHERE id = ${user.id}`;
    await sql`
      INSERT INTO clinics (id, owner_id, name, address, fee, max_patients)
      VALUES (${clinicId}, ${user.id}, ${clinicName}, '', ${visitFee ?? 200}, 30)
      ON CONFLICT DO NOTHING
    `;
    await sql`UPDATE users SET clinic_id = ${clinicId} WHERE id = ${user.id}`;
    await sql`
      INSERT INTO pad_settings (user_id, doctor_name, clinic_name)
      VALUES (${user.id}, ${name}, ${clinicName})
      ON CONFLICT DO NOTHING
    `;
  }

  // Nobody leaves registration without a tenant of their own. Invited staff
  // hold this personal bucket only until a clinic owner approves them, at
  // which point their records move into that clinic. Storing it, rather than
  // leaving NULL and deriving it per request, means the database itself can
  // never put two doctors in one unassigned bucket again.
  if (!clinicId) {
    clinicId = `solo_${user.id}`;
    await sql`UPDATE users SET clinic_id = ${clinicId} WHERE id = ${user.id}`;
  }

  const payload: AuthPayload = {
    userId: user.id as number,
    email: user.email as string,
    role: user.role as string,
    clinicId: clinicId ?? '',
    name: user.name as string,
    approvalStatus: user.approval_status as string,
  };

  const { accessToken, refreshToken } = makeTokens(payload);

  // Store refresh token (30 days)
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  await sql`
    INSERT INTO refresh_tokens (user_id, token, expires_at)
    VALUES (${user.id}, ${refreshToken}, ${expiresAt})
  `;

  // Send notification email to SuperAdmin (fire-and-forget)
  if (effectiveRole === 'clinic_admin') {
    try {
      const { newUserRegistrationEmail, sendMail } = await import('../lib/mailer');
      const [superadmin] = await sql`SELECT email FROM users WHERE role = 'superadmin' LIMIT 1`;
      if (superadmin && superadmin.email) {
        const emailData = newUserRegistrationEmail({
          doctorName: name,
          email,
          phone: phone || 'Not provided',
          specialty: specialty || 'Not specified',
          degrees: degrees || 'Not specified',
          regNumber: licenseNumber || 'Not provided',
          regState: regState || 'Not specified',
          city: city || undefined,
          state: state || undefined,
        });
        sendMail(superadmin.email as string, emailData.subject, emailData.html);
      }
    } catch (err) {
      console.error('Failed to send SuperAdmin notification:', err);
    }
  }

  res.status(201).json({
    accessToken,
    refreshToken,
    user: {
      id: user.id, name: user.name, email: user.email, role: user.role,
      clinicId, specialty: user.specialty, degrees: user.degrees,
      approvalStatus: user.approval_status,
    },
  });
});

// ─── Login ───────────────────────────────────────────────────────────────────

router.post('/login', async (req: Request, res: Response) => {
  const parsed = LoginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0].message });
    return;
  }
  const { email, password, lat, lng, locationLabel } = parsed.data;

  // Accept email OR phone number in the identifier field
  const identifier = email.trim().toLowerCase();
  const isPhone = /^\+?[\d\s\-()]{7,15}$/.test(identifier.replace(/\s/g, ''));

  const [user] = isPhone
    ? await sql`
        SELECT id, name, email, role, password_hash, specialty, degrees, phone, clinic_id, approval_status, consent_given_at
        FROM users WHERE REGEXP_REPLACE(phone, '[^0-9]', '', 'g') = REGEXP_REPLACE(${identifier}, '[^0-9]', '', 'g')
        ORDER BY id LIMIT 1
      `
    : await sql`
        SELECT id, name, email, role, password_hash, specialty, degrees, phone, clinic_id, approval_status, consent_given_at
        FROM users WHERE email = ${identifier}
      `;
  if (!user) {
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }

  const valid = await bcrypt.compare(password, user.password_hash as string);
  if (!valid) {
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }
  // A clinic's own pharmacy / lab is opened from a person's own login (so we know who is working,
  // and whether they're staff or the owner / manager) — never signed into directly.
  if (user.role === 'pharmacy' || user.role === 'lab') {
    const [own] = await sql`SELECT 1 FROM partners WHERE user_id = ${user.id} AND clinic_id IS NOT NULL`;
    if (own) { res.status(403).json({ error: "This is your clinic's own pharmacy / lab. Sign in with your own Vyasa account and open it from My Clinic → Pharmacy & Lab." }); return; }
  }

  // ✅ Check approval status - only approved users can login
  const approvalStatus = user.approval_status as string;
  // Blocked by superadmin — no one with a suspended account may log in (any role)
  if (approvalStatus === 'suspended') {
    res.status(403).json({ error: 'Your account has been blocked. Please contact support at support@vyasaa.com.' });
    return;
  }
  // A doctor waiting for approval, or not accepted yet, signs in to their
  // application only (see why, fix it, apply again) — the token says so.
  const payload: AuthPayload = {
    userId: user.id as number,
    email: user.email as string,
    role: user.role as string,
    clinicId: (user.clinic_id as string) ?? '',
    name: user.name as string,
    ...(['clinic_admin', 'doctor'].includes(String(user.role)) && approvalStatus !== 'approved' ? { approvalStatus } : {}),
  };

  const { accessToken, refreshToken } = makeTokens(payload);

  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  await sql`INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (${user.id}, ${refreshToken}, ${expiresAt})`;

  // Fire-and-forget session log (don't block the response)
  logLoginSession(req, { id: user.id as number, name: user.name as string, email: user.email as string, role: user.role as string }, { lat, lng, locationLabel }).catch(() => {});

  res.json({
    accessToken,
    refreshToken,
    user: { id: user.id, name: user.name, email: user.email, role: user.role, clinicId: user.clinic_id, specialty: user.specialty, degrees: user.degrees, approvalStatus: user.approval_status, consentGivenAt: user.consent_given_at ?? null },
  });
});

// ─── Refresh ─────────────────────────────────────────────────────────────────

router.post('/refresh', async (req: Request, res: Response) => {
  const { refreshToken } = req.body;
  if (!refreshToken) {
    res.status(400).json({ error: 'Missing refresh token' });
    return;
  }

  const [row] = await sql`
    SELECT rt.user_id, rt.expires_at, rt.actor_id, rt.actor_name, u.name, u.email, u.role, u.clinic_id, u.specialty, u.degrees, u.approval_status
    FROM refresh_tokens rt
    JOIN users u ON u.id = rt.user_id
    WHERE rt.token = ${refreshToken} AND rt.expires_at > NOW()
      AND COALESCE(u.approval_status, '') NOT IN ('suspended', 'deleted')
  `;
  if (!row) {
    res.status(401).json({ error: 'Invalid or expired refresh token' });
    return;
  }

  const payload: AuthPayload = {
    userId: row.user_id as number,
    email: row.email as string,
    role: row.role as string,
    clinicId: (row.clinic_id as string) ?? '',
    name: row.name as string,
    // A doctor not approved (yet) keeps only their application screens; partners keep working as unverified.
    ...(['clinic_admin', 'doctor'].includes(String(row.role)) && row.approval_status && row.approval_status !== 'approved' ? { approvalStatus: String(row.approval_status) } : {}),
  };
  // Opened from a clinic account: still allowed in, and at what level (it may have changed).
  // A clinic pharmacy / lab session without a person behind it (from before this check) ends.
  if (row.actor_id == null && (row.role === 'pharmacy' || row.role === 'lab')) {
    const [own] = await sql`SELECT 1 FROM partners WHERE user_id = ${row.user_id} AND clinic_id IS NOT NULL`;
    if (own) {
      await sql`DELETE FROM refresh_tokens WHERE token = ${refreshToken}`;
      res.status(401).json({ error: "Open your clinic's pharmacy / lab again from your own account" });
      return;
    }
  }
  if (row.actor_id != null) {
    const level = await actorLevel(Number(row.actor_id), Number(row.user_id));
    if (!level) {
      await sql`DELETE FROM refresh_tokens WHERE token = ${refreshToken}`;
      res.status(401).json({ error: 'You no longer work in this clinic\'s pharmacy / lab' });
      return;
    }
    Object.assign(payload, { actorId: Number(row.actor_id), actorName: String(row.actor_name ?? ''), actorLevel: level });
  }

  const accessToken = jwt.sign(payload, process.env.JWT_SECRET!, { expiresIn: '15m' });

  res.json({ accessToken });
});

// ─── Logout ──────────────────────────────────────────────────────────────────

router.post('/logout', async (req: Request, res: Response) => {
  const { refreshToken } = req.body;
  if (refreshToken) {
    await sql`DELETE FROM refresh_tokens WHERE token = ${refreshToken}`;
  }
  res.json({ ok: true });
});

// ─── Record user consent to Privacy Policy & Terms ──────────────────────────

// ─── Registration certificate: see it / add it later (doctors waiting for approval) ───
router.get('/registration-certificate', requireAuth, async (req: Request, res: Response) => {
  try {
    const [d] = await sql`
      SELECT file_name, uploaded_at FROM doctor_documents
      WHERE user_id = ${req.user!.userId} AND kind = 'registration' ORDER BY uploaded_at DESC LIMIT 1`;
    res.json(d ? { uploaded: true, fileName: d.file_name, uploadedAt: d.uploaded_at } : { uploaded: false });
  } catch (e) { console.error('[cert get]', e); res.status(500).json({ error: 'Could not check your certificate' }); }
});
router.post('/registration-certificate', requireAuth, async (req: Request, res: Response) => {
  const checked = readCertificate(req.body?.regCertificate);
  if ('error' in checked) { res.status(400).json({ error: checked.error }); return; }
  try {
    const key = await storeCertificate(checked);
    await recordCertificate(req.user!.userId, key, checked);
    res.status(201).json({ uploaded: true, fileName: checked.fileName, uploadedAt: new Date().toISOString() });
  } catch (e) {
    console.error('[cert upload]', e);
    recordEvent('upload_failed', 'A doctor could not upload their certificate', { reason: e instanceof Error ? e.message.slice(0, 200) : '' });
    res.status(503).json({ error: 'Could not upload your certificate just now — please try again in a minute.' });
  }
});

router.post('/consent', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  await sql`UPDATE users SET consent_given_at = NOW() WHERE id = ${userId} AND consent_given_at IS NULL`;
  res.json({ ok: true, consentGivenAt: new Date().toISOString() });
});

// ─── Apply again after a rejection (or correct a waiting application) ───────
router.post('/reapply', requireAuth, async (req: Request, res: Response) => {
  const me = req.user!.userId;
  const b = req.body ?? {};
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const [u] = await sql`SELECT id, name, email, role, approval_status FROM users WHERE id = ${me}`;
  if (!u || !['clinic_admin', 'doctor'].includes(String(u.role))) { res.status(403).json({ error: 'Not for this account' }); return; }
  if (!['rejected', 'pending'].includes(String(u.approval_status))) { res.status(409).json({ error: 'Your account is already approved' }); return; }
  const name = str(b.name, 120);
  const licence = str(b.licenseNumber, 40);
  if (name.length < 2) { res.status(400).json({ error: 'Enter your name as on the registration certificate' }); return; }
  if (!licence) { res.status(400).json({ error: 'Enter your registration number' }); return; }
  const [cert] = await sql`SELECT 1 AS x FROM doctor_documents WHERE user_id = ${me} AND kind = 'registration' LIMIT 1`;
  if (!cert) { res.status(400).json({ error: 'Upload your registration certificate first' }); return; }
  await sql`
    UPDATE users SET name = ${name}, license_number = ${licence}, medical_council = ${str(b.medicalCouncil, 120) || null},
      reg_state = ${str(b.regState, 80) || null}, degrees = ${str(b.degrees, 200) || null}, specialty = ${str(b.specialty, 120) || null},
      phone = COALESCE(NULLIF(${str(b.phone, 20)}, ''), phone),
      approval_status = 'pending', rejection_reason = NULL, created_at = NOW()
    WHERE id = ${me}`;
  // Back in the super admin's Approvals, with a bell note.
  const admins = await sql`SELECT id FROM users WHERE role = 'superadmin'`;
  for (const a of admins) {
    await sql`INSERT INTO notifications (user_id, type, title, message, link) VALUES (${a.id}, 'approval', 'Applied again', ${`${name} corrected their registration and applied again.`}, '/crm/approvals')`.catch(() => {});
  }
  res.json({ ok: true, approvalStatus: 'pending' });
});

// ─── Me ──────────────────────────────────────────────────────────────────────

// ─── POST /auth/set-login — the first sign-in of someone added by their hospital without a login ──
// Opened from a sign-in link: they pick their own mobile and / or email and a password. Only while no password is set.
router.post('/set-login', requireAuth, async (req: Request, res: Response) => {
  const me = req.user!.userId;
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const phone = String(req.body?.phone ?? '').replace(/\D/g, '').slice(-10);
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const [u] = await sql`SELECT id, email, phone, password_set FROM users WHERE id = ${me}`;
  if (!u) { res.status(404).json({ error: 'Account not found' }); return; }
  if (u.password_set !== false) { res.status(409).json({ error: 'This account already has a password — change it from your profile' }); return; }
  if (password.length < 8) { res.status(400).json({ error: 'Choose a password of at least 8 characters' }); return; }
  if (phone && !/^[6-9]\d{9}$/.test(phone)) { res.status(400).json({ error: 'Enter a 10-digit mobile number' }); return; }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { res.status(400).json({ error: 'Enter a valid email' }); return; }
  const placeholder = String(u.email ?? '').endsWith('.invalid');
  const hasPhone = !!String(u.phone ?? '').replace(/\D/g, '');
  if (placeholder && !email && !phone && !hasPhone) { res.status(400).json({ error: 'Add your mobile number or email — you sign in with it' }); return; }
  if (phone) {
    const [taken] = await sql`SELECT id FROM users WHERE RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ${phone} AND id <> ${me} AND approval_status <> 'deleted' LIMIT 1`;
    if (taken) { res.status(409).json({ error: 'That mobile number already has a Vyasa account' }); return; }
  }
  const newEmail = email && (placeholder || email === String(u.email).toLowerCase()) ? email : null;
  if (email && !newEmail) { res.status(400).json({ error: 'Your login email is already set — change it from your profile' }); return; }
  if (newEmail) {
    const [taken] = await sql`SELECT id FROM users WHERE LOWER(email) = ${newEmail} AND id <> ${me} LIMIT 1`;
    if (taken) { res.status(409).json({ error: 'That email already has a Vyasa account' }); return; }
  }
  await sql`
    UPDATE users SET password_hash = ${await bcrypt.hash(password, 12)}, password_set = true,
      phone = COALESCE(${phone || null}, phone), email = COALESCE(${newEmail}, email)
    WHERE id = ${me}`;
  const [after] = await sql`SELECT email, phone FROM users WHERE id = ${me}`;
  const loginEmail = String(after.email ?? '');
  res.json({ ok: true, login: loginEmail.endsWith('.invalid') ? String(after.phone ?? '') : loginEmail });
});

router.get('/me', requireAuth, async (req: Request, res: Response) => {
  const [user] = await sql`
    SELECT u.id, u.name, u.email, u.role, u.specialty, u.degrees, u.phone, u.department,
           COALESCE(u.reg_number, u.license_number) AS reg_number,
           u.clinic_id, u.approval_status AS "approvalStatus", (u.password_set IS NOT FALSE) AS "passwordSet",
           u.rejection_reason AS "rejectionReason", u.medical_council AS "medicalCouncil", u.license_number AS "licenseNumber", u.reg_state AS "regState",
           ps.doctor_name, ps.degrees AS pad_degrees, ps.specialty AS pad_specialty,
           COALESCE(ps.reg_number, u.license_number) AS pad_reg,
           ps.address, ps.phone AS pad_phone, ps.timings, ps.clinic_name, ps.footer_note,
           ps.quote, ps.show_quote, ps.show_timings, ps.show_email, ps.theme, ps.custom_fields
    FROM users u
    LEFT JOIN pad_settings ps ON ps.user_id = u.id AND u.role IN ('doctor', 'clinic_admin', 'clinic_manager')
    WHERE u.id = ${req.user!.userId}
  `;
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  res.json(user);
});

/** Where this staff member works: their clinic and the doctor / organisation who runs it (for the profile). */
router.get('/me/workplace', requireAuth, async (req: Request, res: Response) => {
  try {
    const [w] = await sql`
      SELECT c.id, c.name, c.address, c.city, c.pincode, c.phone, c.timings,
             o.name AS owner_name, o.role AS owner_role, o.specialty AS owner_specialty,
             g.name AS org_name
      FROM users u
      JOIN clinics c ON c.id = u.clinic_id
      LEFT JOIN users o ON o.id = c.owner_id
      LEFT JOIN organizations g ON g.owner_id = c.owner_id
      WHERE u.id = ${req.user!.userId}`;
    if (!w) { res.json(null); return; }
    res.json({
      clinicId: w.id, name: w.org_name || w.name || 'Clinic', address: [w.address, w.city, w.pincode].filter(Boolean).join(', '),
      phone: w.phone ?? '', timings: w.timings ?? '',
      // Staff see who runs the clinic, not the owner's own contact details.
      runBy: w.owner_name ? { name: w.owner_name, role: w.owner_role, specialty: w.owner_specialty ?? '' } : null,
    });
  } catch (e) { console.error('[workplace]', e); res.status(500).json({ error: 'Could not load' }); }
});

// ─── Update profile ───────────────────────────────────────────────────────────

router.patch('/me', requireAuth, async (req: Request, res: Response) => {
  const { name, email, phone, specialty, degrees, regNumber, clinic_name, department, bio } = req.body as {
    name?: string; email?: string; phone?: string; specialty?: string; degrees?: string; regNumber?: string;
    clinic_name?: string; department?: string; bio?: string;
  };
  const userId = req.user!.userId;

  // Update users table
  await sql`
    UPDATE users SET
      name = COALESCE(${name ?? null}, name),
      email = COALESCE(${email ?? null}, email),
      phone = COALESCE(${phone ?? null}, phone),
      specialty = COALESCE(${specialty ?? null}, specialty),
      degrees = COALESCE(${degrees ?? null}, degrees),
      reg_number = COALESCE(${regNumber ?? null}, reg_number),
      clinic_name = COALESCE(${clinic_name ?? null}, clinic_name),
      department = COALESCE(${department ?? null}, department),
      bio = COALESCE(${bio ?? null}, bio)
    WHERE id = ${userId}
  `;

  // Mirror to pad_settings too (for doctors with PAD)
  await sql`
    UPDATE pad_settings SET
      doctor_name = COALESCE(${name ?? null}, doctor_name),
      specialty = COALESCE(${specialty ?? null}, specialty),
      degrees = COALESCE(${degrees ?? null}, degrees),
      reg_number = COALESCE(${regNumber ?? null}, reg_number)
    WHERE user_id = ${userId}
  `;

  res.json({ ok: true });
});

// ─── Consult page section preferences ─────────────────────────────────────────
// Which sections a doctor wants always open in the Consult page, on top of the
// 5 core ones. Follows the doctor across devices — separate table from
// pad_settings since this is a UI preference, not print/letterhead data.

router.get('/me/consult-prefs', requireAuth, async (req: Request, res: Response) => {
  const [row] = await sql`SELECT pinned_sections FROM user_consult_prefs WHERE user_id = ${req.user!.userId}`;
  res.json({ pinnedSections: row?.pinned_sections ?? [] });
});

router.put('/me/consult-prefs', requireAuth, async (req: Request, res: Response) => {
  const { pinnedSections } = req.body as { pinnedSections?: string[] };
  if (!Array.isArray(pinnedSections)) {
    res.status(400).json({ error: 'pinnedSections must be an array of section ids' });
    return;
  }
  await sql`
    INSERT INTO user_consult_prefs (user_id, pinned_sections, updated_at)
    VALUES (${req.user!.userId}, ${JSON.stringify(pinnedSections)}, NOW())
    ON CONFLICT (user_id) DO UPDATE
      SET pinned_sections = EXCLUDED.pinned_sections, updated_at = NOW()
  `;
  res.json({ ok: true });
});

export default router;
