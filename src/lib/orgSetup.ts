import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import sql from '../db';
import { ensureProfileSlug } from '../routes/org';

// ─── Setting up hospitals for people (super admin, hospital admins) ──────────
// Accounts made for someone get a temporary password, shown once to whoever
// made them; the person is asked to choose their own at first sign-in
// (password_set = false).

export const tempPassword = () => randomBytes(6).toString('base64url');
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export class SetupError extends Error { constructor(message: string, public status = 400) { super(message); } }

/** A login can be an email or a 10-digit mobile; phone-only accounts get a placeholder email. */
export async function loginFor(emailIn: unknown, phoneIn: unknown): Promise<{ email: string; phone: string }> {
  const email = text(emailIn, 160).toLowerCase();
  const phone = digits(phoneIn).slice(-10);
  if (!email && phone.length !== 10) throw new SetupError('Give an email or a 10-digit mobile number — they sign in with it');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new SetupError('Enter a valid email');
  if (email) {
    const [taken] = await sql`SELECT id FROM users WHERE email = ${email}`;
    if (taken) throw new SetupError('This email already has a Vyasa account', 409);
  }
  // The mobile number must be theirs alone only when it is how they sign in.
  if (!email && phone) {
    const [taken] = await sql`SELECT id FROM users WHERE REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ${'%' + phone} AND approval_status <> 'deleted' LIMIT 1`;
    if (taken) throw new SetupError('This mobile number already has a Vyasa account', 409);
  }
  return { email: email || `p${phone}-${randomBytes(3).toString('hex')}@phone.vyasa.invalid`, phone };
}

export interface HospitalInput {
  orgType?: string; orgName?: string; address?: string; city?: string; state?: string; pincode?: string; phone?: string;
  adminName?: string; adminEmail?: string; adminPhone?: string;
}

/** A new hospital / clinic account with its admin login (temporary password). */
export async function createHospital(d: HospitalInput) {
  const orgType = d.orgType === 'clinic' ? 'clinic' : 'hospital';
  const orgName = text(d.orgName, 120);
  const adminName = text(d.adminName, 120);
  if (orgName.length < 2) throw new SetupError('Enter the hospital name');
  if (adminName.length < 2) throw new SetupError('Enter the admin’s name');
  const login = await loginFor(d.adminEmail, d.adminPhone);
  const password = tempPassword();
  const orgId = `org_${Date.now()}`;
  await sql`
    INSERT INTO organizations (id, name, type, address, city, state, phone, owner_id)
    VALUES (${orgId}, ${orgName}, ${orgType}, ${text(d.address, 300)}, ${text(d.city, 80)}, ${text(d.state, 80)}, ${digits(d.phone).slice(0, 15)}, NULL)`;
  const [u] = await sql`
    INSERT INTO users (name, email, password_hash, role, phone, approval_status, approved_at, org_id, password_set, city, state)
    VALUES (${adminName}, ${login.email}, ${await bcrypt.hash(password, 10)}, 'clinic_manager', ${login.phone}, 'approved', NOW(), ${orgId}, false,
            ${text(d.city, 80) || null}, ${text(d.state, 80) || null})
    RETURNING id`;
  const userId = Number(u.id);
  await sql`UPDATE organizations SET owner_id = ${userId} WHERE id = ${orgId}`;
  await sql`INSERT INTO org_members (org_id, user_id, role, department) VALUES (${orgId}, ${userId}, 'clinic_admin', 'Administration')`;
  const clinicId = `clinic_${userId}`;
  await sql`
    INSERT INTO clinics (id, owner_id, name, address, city, state, pincode, phone, fee, max_patients)
    VALUES (${clinicId}, ${userId}, ${orgName}, ${text(d.address, 300)}, ${text(d.city, 80)}, ${text(d.state, 80)}, ${digits(d.pincode).slice(0, 6)}, ${digits(d.phone).slice(0, 15)}, 200, 30)
    ON CONFLICT DO NOTHING`;
  await sql`UPDATE users SET clinic_id = ${clinicId} WHERE id = ${userId}`;
  return { orgId, userId, clinicId, login: login.email.endsWith('.invalid') ? login.phone : login.email, phone: login.phone, tempPassword: password };
}

/**
 * A doctor sign-up that was really a hospital: the same login becomes the
 * hospital's admin account (role clinic_manager). Their clinic becomes the
 * hospital's main clinic; they leave the public doctor list.
 */
export async function convertToHospital(userId: number, d: { orgType?: string; orgName?: string }) {
  const [u] = await sql`SELECT id, name, role, email, phone, city, state, org_id, clinic_id, approval_status FROM users WHERE id = ${userId}`;
  if (!u) throw new SetupError('Not found', 404);
  if (!['doctor', 'clinic_admin'].includes(String(u.role))) throw new SetupError('Only a doctor account can be switched to a hospital');
  if (u.org_id) throw new SetupError('This account already belongs to a hospital or clinic organisation');
  const orgType = d.orgType === 'clinic' ? 'clinic' : 'hospital';
  const orgName = text(d.orgName, 120) || String(u.name);
  const [c] = await sql`
    SELECT id, address, city, state, phone FROM clinics WHERE owner_id = ${userId}
    ORDER BY (id = ${u.clinic_id ?? ''}) DESC, created_at ASC LIMIT 1`;
  const orgId = `org_${Date.now()}`;
  await sql`
    INSERT INTO organizations (id, name, type, address, city, state, phone, email, owner_id)
    VALUES (${orgId}, ${orgName}, ${orgType}, ${c?.address ?? ''}, ${c?.city ?? u.city ?? ''}, ${c?.state ?? u.state ?? ''}, ${c?.phone ?? u.phone ?? ''},
            ${String(u.email).endsWith('.invalid') ? '' : u.email}, ${userId})`;
  await sql`INSERT INTO org_members (org_id, user_id, role, department) VALUES (${orgId}, ${userId}, 'clinic_admin', 'Administration') ON CONFLICT (org_id, user_id) DO NOTHING`;
  let clinicId = c?.id as string | undefined;
  if (clinicId) {
    await sql`UPDATE clinics SET name = ${orgName} WHERE id = ${clinicId}`;
  } else {
    clinicId = `clinic_${userId}`;
    await sql`INSERT INTO clinics (id, owner_id, name, fee, max_patients) VALUES (${clinicId}, ${userId}, ${orgName}, 200, 30) ON CONFLICT DO NOTHING`;
  }
  const password = tempPassword();
  await sql`
    UPDATE users SET role = 'clinic_manager', name = ${orgName === u.name ? u.name : `${orgName} (admin)`}, org_id = ${orgId}, clinic_id = ${clinicId},
      approval_status = 'approved', approved_at = NOW(), rejection_reason = NULL,
      show_in_directory = false, public_profile_enabled = false,
      password_hash = ${await bcrypt.hash(password, 10)}, password_set = false
    WHERE id = ${userId}`;
  await sql`DELETE FROM refresh_tokens WHERE user_id = ${userId}`; // signed in again with the new role
  return { orgId, clinicId, orgName, login: String(u.email).endsWith('.invalid') ? String(u.phone ?? '') : String(u.email), phone: digits(u.phone).slice(-10), tempPassword: password };
}

/** Check a doctor's details before anything changes (name, registration no., a free login). */
export async function checkHospitalDoctor(d: DoctorInput): Promise<void> {
  if (text(d.name, 120).length < 2) throw new SetupError('Enter the doctor’s name as on the certificate');
  if (!text(d.regNo, 40)) throw new SetupError('Enter the registration number from the certificate');
  // Their own login is optional now: the hospital admin can send a sign-in link later.
  if (text(d.email, 160) || digits(d.phone).length) await loginFor(d.email, d.phone);
}

/** A new temporary password for someone (shown once to the super admin to share); they choose their own at sign-in. */
export async function newTempPassword(userId: number) {
  const [u] = await sql`SELECT id, name, email, phone, role FROM users WHERE id = ${userId} AND approval_status <> 'deleted'`;
  if (!u) throw new SetupError('Not found', 404);
  if (u.role === 'superadmin') throw new SetupError('Not for this account', 403);
  const password = tempPassword();
  await sql`UPDATE users SET password_hash = ${await bcrypt.hash(password, 10)}, password_set = false WHERE id = ${userId}`;
  await sql`DELETE FROM refresh_tokens WHERE user_id = ${userId}`;
  const email = String(u.email ?? '');
  const phone = digits(u.phone).slice(-10);
  return { name: String(u.name), login: email.endsWith('.invalid') ? phone : email, phone, tempPassword: password };
}

export interface DoctorInput {
  name?: string; regNo?: string; council?: string; regState?: string; degrees?: string; specialty?: string; email?: string; phone?: string;
  years?: number | null; languages?: string; bio?: string; photo?: string;
}

/**
 * A doctor of the hospital, with the name and registration number from their
 * certificate. Approved at once: whoever adds them (super admin or the
 * hospital's admin) vouches for the certificate.
 */
export async function addHospitalDoctor(orgId: string, clinicId: string, addedBy: number, d: DoctorInput, opts: { moveCertificateFrom?: number } = {}) {
  let name = text(d.name, 120);
  const regNo = text(d.regNo, 40);
  if (name.length < 2) throw new SetupError('Enter the doctor’s name as on the certificate');
  if (!regNo) throw new SetupError('Enter the registration number from the certificate');
  if (!/^dr\.?\s/i.test(name)) name = `Dr. ${name}`;
  // No login given yet: a placeholder until the hospital admin sends a sign-in link and the doctor picks their own.
  const login = text(d.email, 160) || digits(d.phone).length
    ? await loginFor(d.email, d.phone)
    : { email: `dr-${randomBytes(5).toString('hex')}@nologin.vyasa.invalid`, phone: '' };
  const password = tempPassword();
  const [u] = await sql`
    INSERT INTO users (name, email, password_hash, role, phone, clinic_id, invited_by_user_id, approval_status, approved_at, org_id, password_set,
                       license_number, medical_council, reg_state, degrees, specialty, years_experience, languages, bio, profile_photo_url, consent_given_at)
    VALUES (${name}, ${login.email}, ${await bcrypt.hash(password, 10)}, 'doctor', ${login.phone || null}, ${clinicId}, ${addedBy}, 'approved', NOW(), ${orgId}, false,
            ${regNo}, ${text(d.council, 120) || null}, ${text(d.regState, 80) || null}, ${text(d.degrees, 200) || null}, ${text(d.specialty, 120) || null},
            ${d.years == null ? 0 : Number(d.years) || 0}, ${text(d.languages, 200)}, ${text(d.bio, 2000) || null}, ${text(d.photo, 500) || null}, NULL)
    RETURNING id`;
  const id = Number(u.id);
  await sql`INSERT INTO org_members (org_id, user_id, role) VALUES (${orgId}, ${id}, 'doctor') ON CONFLICT (org_id, user_id) DO NOTHING`;
  await sql`INSERT INTO staff_clinics (user_id, clinic_id) VALUES (${id}, ${clinicId}) ON CONFLICT DO NOTHING`;
  if (opts.moveCertificateFrom) {
    await sql`UPDATE doctor_documents SET user_id = ${id} WHERE user_id = ${opts.moveCertificateFrom} AND kind = 'registration'`;
  }
  await ensureProfileSlug(id);
  const hasLogin = !login.email.endsWith('.invalid') || !!login.phone;
  return { id, name, login: !hasLogin ? '' : login.email.endsWith('.invalid') ? login.phone : login.email, phone: login.phone, tempPassword: hasLogin ? password : '', hasLogin };
}

/** The doctor details still on an account (what moves to the doctor inside the hospital). */
export async function doctorDetailsOf(userId: number): Promise<DoctorInput & { hasAny: boolean }> {
  const [u] = await sql`
    SELECT name, degrees, specialty, COALESCE(NULLIF(license_number, ''), reg_number) AS reg, medical_council, reg_state, years_experience, languages, bio, profile_photo_url
    FROM users WHERE id = ${userId}`;
  if (!u) return { hasAny: false };
  const looksLikeDoctor = /^\s*dr\.?\s/i.test(String(u.name ?? ''));
  return {
    name: looksLikeDoctor ? String(u.name) : '', degrees: u.degrees ?? '', specialty: u.specialty ?? '', regNo: u.reg ?? '',
    council: u.medical_council ?? '', regState: u.reg_state ?? '', years: u.years_experience ?? null, languages: u.languages ?? '',
    bio: u.bio ?? '', photo: u.profile_photo_url ?? '',
    hasAny: !!(u.reg || u.degrees || u.specialty),
  };
}

/** After the doctor has been made: the hospital's login keeps no doctor details (no public doctor page either). */
export async function clearDoctorDetails(userId: number, orgName: string): Promise<void> {
  await sql`
    UPDATE users SET degrees = NULL, specialty = NULL, license_number = NULL, reg_number = NULL, medical_council = NULL, reg_state = NULL,
      years_experience = 0, languages = '', bio = NULL, profile_slug = NULL, show_in_directory = false, public_profile_enabled = false,
      name = CASE WHEN name ~* '^\\s*dr\\.?\\s' THEN ${orgName} ELSE name END
    WHERE id = ${userId}`;
}
