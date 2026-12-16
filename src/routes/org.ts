import { randomBytes } from 'crypto';
import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { maybeDecrypt } from '../lib/crypto';

const router = Router();

// ─── POST /org/register ───────────────────────────────────────────────────────
// Register a new organization (clinic or hospital) with an admin account
router.post('/register', async (req: Request, res: Response) => {
  const {
    org_name, org_type, address, city, state, pincode, phone, email, gstin,
    admin_name, admin_email, admin_password, admin_phone, admin_specialty,
  } = req.body;
  const pin = String(pincode ?? '').replace(/\D/g, '').slice(0, 6);

  if (!org_name || !org_type || !admin_name || !admin_email || !admin_password) {
    return res.status(400).json({ error: 'Required fields missing' });
  }
  if (!['clinic', 'hospital'].includes(org_type)) {
    return res.status(400).json({ error: 'org_type must be clinic or hospital' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(admin_email)) {
    return res.status(400).json({ error: 'Invalid email address' });
  }
  if (admin_password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }
  if (org_name.trim().length < 2) {
    return res.status(400).json({ error: 'Organisation name too short' });
  }

  try {
    const [existing] = await sql`SELECT id FROM users WHERE email = ${admin_email.toLowerCase().trim()}`;
    if (existing) return res.status(409).json({ error: 'Email already registered' });

    const hash = await bcrypt.hash(admin_password, 10);
    const orgId = `org_${Date.now()}`;
    const adminName  = admin_name.trim();
    const adminEmail = admin_email.toLowerCase().trim();
    const orgName    = org_name.trim();

    // 1. Create org (owner_id = NULL initially)
    await sql`
      INSERT INTO organizations (id, name, type, address, city, state, phone, email, gstin, owner_id)
      VALUES (
        ${orgId}, ${orgName}, ${org_type},
        ${address ?? ''}, ${city ?? ''}, ${state ?? ''},
        ${phone ?? ''}, ${email ?? ''}, ${gstin ?? ''},
        NULL
      )
    `;

    // 2. Create admin user — org_id has no FK constraint so this always works
    const [adminUser] = await sql`
      INSERT INTO users (name, email, password_hash, role, phone, specialty, approval_status, org_id)
      VALUES (
        ${adminName}, ${adminEmail}, ${hash},
        'clinic_manager', ${admin_phone ?? ''}, ${admin_specialty ?? ''},
        'approved', ${orgId}
      )
      RETURNING id, name, email, role
    `;

    const userId = adminUser.id as number;

    // 3. Back-fill owner, add org member, create default clinic
    await sql`UPDATE organizations SET owner_id = ${userId} WHERE id = ${orgId}`;
    await sql`
      INSERT INTO org_members (org_id, user_id, role, department)
      VALUES (${orgId}, ${userId}, 'clinic_admin', 'Administration')
    `;
    const clinicId = `clinic_${userId}`;
    await sql`
      INSERT INTO clinics (id, owner_id, name, address, city, state, pincode, phone, fee, max_patients)
      VALUES (${clinicId}, ${userId}, ${orgName}, ${address ?? ''}, ${city ?? ''}, ${state ?? ''}, ${pin}, ${phone ?? ''}, 200, 30)
      ON CONFLICT DO NOTHING
    `;
    await sql`UPDATE users SET clinic_id = ${clinicId} WHERE id = ${userId}`;

    res.json({ success: true, org_id: orgId, admin: adminUser });
  } catch (e: any) {
    console.error('[org/register]', e);
    res.status(500).json({ error: e.message });
  }
});

/**
 * The organisation a user works in. users.org_id is the link, but older or
 * oddly-created accounts can miss it while still being a staff member (or the
 * owner, or a doctor whose clinic belongs to the organisation). Those are found
 * too, and the link is repaired so every other query sees it.
 */
export async function resolveOrgId(userId: number): Promise<string | null> {
  const [u] = await sql`SELECT org_id, clinic_id FROM users WHERE id = ${userId}`;
  if (u?.org_id) return u.org_id as string;
  const [m] = await sql`SELECT org_id FROM org_members WHERE user_id = ${userId} ORDER BY joined_at ASC LIMIT 1`;
  const [o] = m ? [] : await sql`SELECT id AS org_id FROM organizations WHERE owner_id = ${userId} LIMIT 1`;
  const [c] = m || o || !u?.clinic_id ? [] : await sql`
    SELECT o.id AS org_id FROM organizations o JOIN clinics c ON c.owner_id = o.owner_id WHERE c.id = ${u.clinic_id} LIMIT 1`;
  const found = (m?.org_id ?? o?.org_id ?? c?.org_id) as string | undefined;
  if (found) await sql`UPDATE users SET org_id = ${found} WHERE id = ${userId} AND org_id IS NULL`;
  return found ?? null;
}

/**
 * The organisation's main location: the owner's own clinic (users.clinic_id),
 * or their oldest clinic. Staff are attached to it, so patients registered
 * there are shared by every doctor of the organisation.
 */
async function mainClinicId(ownerId: number | null | undefined): Promise<string | null> {
  if (!ownerId) return null;
  const [own] = await sql`
    SELECT c.id FROM users u JOIN clinics c ON c.id = u.clinic_id AND c.owner_id = u.id WHERE u.id = ${ownerId}`;
  if (own) return own.id as string;
  const [first] = await sql`SELECT id FROM clinics WHERE owner_id = ${ownerId} ORDER BY created_at ASC LIMIT 1`;
  return (first?.id as string) ?? null;
}

/** A doctor's public profile address, e.g. vyasaa.com/dr/rakhi-sen. */
export async function ensureProfileSlug(userId: number): Promise<void> {
  const [u] = await sql`SELECT name, role, profile_slug FROM users WHERE id = ${userId}`;
  if (!u || u.profile_slug || !['doctor', 'clinic_admin'].includes(u.role as string)) return;
  const base = String(u.name).toLowerCase().replace(/^dr\.?\s+/i, '').replace(/[^a-z0-9\s]/g, '').trim().replace(/\s+/g, '-').slice(0, 80) || `doctor-${userId}`;
  let slug = base, n = 2;
  while ((await sql`SELECT 1 FROM users WHERE profile_slug = ${slug}`).length) slug = `${base}-${n++}`;
  await sql`UPDATE users SET profile_slug = ${slug} WHERE id = ${userId} AND profile_slug IS NULL`;
}

/**
 * Which of the organisation's clinics a staff member works at. Only clinics
 * of this organisation are accepted. Their primary clinic (users.clinic_id)
 * becomes the first chosen one if it is not already one of them.
 */
async function setStaffClinics(orgId: string, userId: number, clinicIds: unknown): Promise<void> {
  if (!Array.isArray(clinicIds)) return;
  const [org] = await sql`SELECT owner_id FROM organizations WHERE id = ${orgId}`;
  if (!org?.owner_id) return;
  const valid = (await sql`SELECT id FROM clinics WHERE owner_id = ${org.owner_id}`).map(r => r.id as string);
  const chosen = clinicIds.filter((c): c is string => typeof c === 'string' && valid.includes(c));
  await sql`DELETE FROM staff_clinics WHERE user_id = ${userId} AND clinic_id IN (SELECT id FROM clinics WHERE owner_id = ${org.owner_id})`;
  for (const c of chosen) await sql`INSERT INTO staff_clinics (user_id, clinic_id) VALUES (${userId}, ${c}) ON CONFLICT DO NOTHING`;
  if (chosen.length) {
    await sql`UPDATE users SET clinic_id = ${chosen[0]} WHERE id = ${userId} AND (clinic_id IS NULL OR NOT (clinic_id = ANY(${chosen})))`;
  }
}

// ─── GET /org/doctors ────────────────────────────────────────────────────────
// Doctors a patient can be assigned to: the clinic's doctors (any staff member
// may ask — reception needs it), or, outside an organisation, doctors who share
// this user's clinic.
router.get('/doctors', requireAuth, async (req: Request, res: Response) => {
  const userId = (req as any).user?.userId as number;
  const clinicId = (req as any).user?.clinicId as string;
  try {
    const orgId = await resolveOrgId(userId);
    const rows = orgId
      ? await sql`
          SELECT u.id, u.name, u.specialty, COALESCE(NULLIF(om.department, ''), u.department) AS department,
                 u.consultation_fee AS fee, u.tele_fee,
                 COALESCE((SELECT array_agg(sc.clinic_id) FROM staff_clinics sc WHERE sc.user_id = u.id), '{}') AS clinic_ids
          FROM org_members om JOIN users u ON u.id = om.user_id
          WHERE om.org_id = ${orgId} AND u.role IN ('doctor', 'clinic_admin') AND u.approval_status = 'approved'
          ORDER BY u.name`
      : await sql`
          SELECT id, name, specialty, department, consultation_fee AS fee, tele_fee FROM users
          WHERE role IN ('doctor', 'clinic_admin') AND approval_status = 'approved'
            AND (id = ${userId} OR clinic_id = ${clinicId}
                 OR id IN (SELECT owner_id FROM clinics WHERE id = ${clinicId}))
          ORDER BY name`;
    res.json({ doctors: rows });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── GET /org/me ─────────────────────────────────────────────────────────────
// Get the organization the current user belongs to
router.get('/me', requireAuth, async (req: Request, res: Response) => {
  const userId = (req as any).user?.userId;
  try {
    const orgId = await resolveOrgId(userId);
    if (!orgId) return res.json({ org: null });

    const [org] = await sql`SELECT * FROM organizations WHERE id = ${orgId}`;
    if (!org) return res.json({ org: null });
    // Who I am in this clinic, who runs it, and how big it is — shown on profiles.
    const [membership] = await sql`SELECT role, department, joined_at FROM org_members WHERE org_id = ${org.id} AND user_id = ${userId}`;
    const [owner] = org.owner_id ? await sql`SELECT name, email, phone FROM users WHERE id = ${org.owner_id}` : [];
    const [counts] = await sql`
      SELECT COUNT(*) FILTER (WHERE u.role IN ('doctor','clinic_admin'))::int AS doctors, COUNT(*)::int AS members
      FROM org_members om JOIN users u ON u.id = om.user_id WHERE om.org_id = ${org.id}`;
    const mainId = await mainClinicId(org.owner_id as number);
    const locations = org.owner_id
      ? await sql`SELECT id, name, address, phone, fee, max_patients, timings, schedule, beds FROM clinics WHERE owner_id = ${org.owner_id} ORDER BY created_at ASC` : [];
    const clinic = locations.find(l => l.id === mainId) ?? null;
    // Staff with no clinic, or a clinic outside this organisation, are attached
    // to the main location so they share its patients.
    if (mainId) {
      await sql`
        UPDATE users SET clinic_id = ${mainId}
        WHERE org_id = ${org.id}
          AND (clinic_id IS NULL OR clinic_id NOT IN (SELECT id FROM clinics WHERE owner_id = ${org.owner_id}))`;
    }
    const myClinics = (await sql`SELECT clinic_id FROM staff_clinics WHERE user_id = ${userId}`).map(r => r.clinic_id as string);
    res.json({ org: {
      ...org, membership: membership ?? null, owner: owner ?? null, counts, myClinicIds: myClinics,
      clinic: clinic ? { ...clinic, main: true } : null,
      locations: locations.map(l => ({ id: l.id, name: l.name, address: l.address, phone: l.phone ?? '', fee: Number(l.fee) || 0, maxPatients: l.max_patients, timings: l.timings, schedule: l.schedule ?? [], beds: l.beds ?? [], main: l.id === mainId })),
    } });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── PATCH /org/me ───────────────────────────────────────────────────────────
// The clinic manager edits the clinic's details. The matching clinic row (used
// for bookings and the public page) is kept in step.
router.patch('/me', requireAuth, async (req: Request, res: Response) => {
  const userId = (req as any).user?.userId;
  try {
    const [u] = await sql`SELECT role FROM users WHERE id = ${userId}`;
    const user = { org_id: await resolveOrgId(userId), role: u?.role };
    if (!user.org_id) return res.status(403).json({ error: 'Not part of an organisation' });
    const [org] = await sql`SELECT id, owner_id FROM organizations WHERE id = ${user.org_id}`;
    const [member] = await sql`SELECT role FROM org_members WHERE org_id = ${user.org_id} AND user_id = ${userId}`;
    const canEdit = org?.owner_id === userId || ['clinic_admin', 'admin'].includes(String(member?.role)) || user.role === 'clinic_manager';
    if (!canEdit) return res.status(403).json({ error: 'Only the clinic manager can edit clinic details' });

    const b = req.body ?? {};
    const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
    const name = str(b.name, 120);
    if (name !== undefined && name.length < 2) return res.status(400).json({ error: 'Clinic name is too short' });
    if (b.type !== undefined && !['clinic', 'hospital'].includes(b.type)) return res.status(400).json({ error: 'Type must be clinic or hospital' });
    if (typeof b.logo_url === 'string' && b.logo_url.length > 400_000) return res.status(400).json({ error: 'Logo is too large (max ~300 KB)' });

    const [updated] = await sql`
      UPDATE organizations SET
        name       = COALESCE(${name ?? null}, name),
        type       = COALESCE(${b.type ?? null}, type),
        address    = COALESCE(${str(b.address) ?? null}, address),
        city       = COALESCE(${str(b.city, 80) ?? null}, city),
        state      = COALESCE(${str(b.state, 80) ?? null}, state),
        phone      = COALESCE(${str(b.phone, 30) ?? null}, phone),
        email      = COALESCE(${str(b.email, 120) ?? null}, email),
        gstin      = COALESCE(${str(b.gstin, 30) ?? null}, gstin),
        reg_number = COALESCE(${str(b.reg_number, 60) ?? null}, reg_number),
        logo_url   = COALESCE(${typeof b.logo_url === 'string' ? b.logo_url : null}, logo_url)
      WHERE id = ${user.org_id}
      RETURNING *
    `;
    // Keep the main location in step (it used to update the oldest clinic,
    // which is not always the main one, leaving two differently named clinics).
    const mainId = await mainClinicId(org?.owner_id as number);
    if (mainId) {
      await sql`
        UPDATE clinics SET
          name = ${updated.name}, address = ${updated.address},
          phone = ${updated.phone}, city = ${updated.city}, state = ${updated.state}
        WHERE id = ${mainId}
      `;
    }
    res.json({ org: updated });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── GET /org/bills ──────────────────────────────────────────────────────────
// Consultation fees and what was collected, from appointments of this clinic
// (or of the user's own clinic when they are not in an organisation).
router.get('/bills', requireAuth, async (req: Request, res: Response) => {
  const userId = (req as any).user?.userId as number;
  const clinicId = (req as any).user?.clinicId as string;
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  try {
    const [me] = await sql`SELECT org_id FROM users WHERE id = ${userId}`;
    const [org] = me?.org_id ? await sql`SELECT owner_id FROM organizations WHERE id = ${me.org_id}` : [];
    const ownerId = (org?.owner_id as number | undefined) ?? userId;
    const rows = await sql`
      SELECT a.id, a.patient_id, a.patient_name, a.doctor_name, a.date, a.time, a.status, a.clinic_id, c.name AS clinic_name,
             COALESCE(a.consultation_fee, 0)::float AS fee, COALESCE(a.amount_paid, 0)::float AS paid, a.payment_mode,
             p.mrn, p.name AS p_name, p.age AS p_age, p.gender AS p_gender,
             bb.id AS bill_id, bb.bill_no, bb.status AS bill_status, COALESCE(bb.paid, 0)::float AS bill_paid
      FROM appointments a
      LEFT JOIN clinics c ON c.id = a.clinic_id
      LEFT JOIN patients p ON p.id = a.patient_id AND p.deleted_at IS NULL
      -- The patient bill this consultation was put on, if any
      LEFT JOIN LATERAL (
        SELECT b.id, b.bill_no, b.status, b.paid FROM bills b
        WHERE b.patient_id = a.patient_id AND b.status <> 'cancelled'
          AND b.items @> jsonb_build_array(jsonb_build_object('ref', 'apt:' || a.id))
        ORDER BY b.created_at DESC LIMIT 1
      ) bb ON TRUE
      WHERE a.date >= ${since}
        AND a.status NOT IN ('cancelled')
        AND (a.clinic_id IN (SELECT id FROM clinics WHERE owner_id = ${ownerId})
             OR a.clinic_id = ${clinicId}
             OR a.clinic_id IN (SELECT visible_clinics(${userId}::int)))
      ORDER BY a.date DESC, a.time DESC
      LIMIT 3000
    `;
    const bills = rows.map(r => {
      const fee = Number(r.fee) || 0;
      // Paid at registration, or later on the patient's bill (fee settled first).
      const paid = Math.min(fee || Infinity, Math.max(Number(r.paid) || 0, r.bill_status === 'paid' ? fee : Math.min(fee, Number(r.bill_paid) || 0)));
      return {
        id: r.id, patient: (r.p_name ? maybeDecrypt(r.p_name as string) : null) || r.patient_name, patientId: r.patient_id,
        mrn: r.mrn ?? '', age: r.p_age ?? null, gender: r.p_gender ?? '',
        doctor: r.doctor_name, date: r.date, time: r.time,
        clinicId: r.clinic_id ?? '', clinic: r.clinic_name ?? '',
        billId: r.bill_id ?? null, billNo: r.bill_no ?? null,
        total: fee, paid, mode: r.payment_mode ?? '',
        status: fee > 0 && paid >= fee ? 'paid' : paid > 0 ? 'partial' : fee > 0 ? 'pending' : 'free',
      };
    });
    res.json({ bills, days });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── GET /org/staff ──────────────────────────────────────────────────────────
// List all staff in the current user's organization
router.get('/staff', requireAuth, async (req: Request, res: Response) => {
  const userId = (req as any).user?.userId;
  try {
    const orgIdForList = await resolveOrgId(userId);
    if (!orgIdForList) return res.status(403).json({ error: 'Not part of an organization' });
    const user = { org_id: orgIdForList };

    const staff = await sql`
      SELECT u.id, u.name, u.email, u.phone, u.specialty, u.department, u.degrees, u.reg_number, u.profile_slug,
             om.role, om.department AS om_department, om.joined_at,
             COALESCE((SELECT array_agg(sc.clinic_id) FROM staff_clinics sc WHERE sc.user_id = u.id), '{}') AS clinic_ids
      FROM org_members om
      JOIN users u ON u.id = om.user_id
      WHERE om.org_id = ${user.org_id}
      ORDER BY om.joined_at ASC
    `;
    res.json({ staff });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── POST /org/staff ─────────────────────────────────────────────────────────
// Add a new staff member (creates user + adds to org)
router.post('/staff', requireAuth, async (req: Request, res: Response) => {
  const adminId = (req as any).user?.userId;
  const { name, email, role, department, phone, temp_password, clinic_ids } = req.body;

  if (!name || !email || !role) return res.status(400).json({ error: 'name, email, role required' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) return res.status(400).json({ error: 'Enter a valid email address' });
  // Doctors are always shown as "Dr. …" — on prescriptions, profiles and the staff list.
  const displayName = role === 'doctor' && !/^dr\.?\s/i.test(String(name).trim())
    ? `Dr. ${String(name).trim()}` : String(name).trim();

  const validRoles = ['doctor', 'nurse', 'receptionist', 'pharmacist', 'labtech', 'billing', 'admin'];
  if (!validRoles.includes(role)) return res.status(400).json({ error: 'Invalid role' });

  try {
    const [admin] = await sql`SELECT org_id, role AS admin_role FROM users WHERE id = ${adminId}`;
    if (!admin?.org_id) return res.status(403).json({ error: 'Not part of an organization' });
    if (!['clinic_admin', 'admin', 'clinic_manager'].includes(admin.admin_role as string)) {
      return res.status(403).json({ error: 'Only admins can add staff' });
    }

    const [existing] = await sql`SELECT id, org_id, role FROM users WHERE email = ${email.toLowerCase().trim()}`;
    if (existing && ['patient', 'pharmacy', 'lab', 'superadmin'].includes(existing.role as string)) {
      return res.status(409).json({ error: 'This email is already used by a patient, pharmacy or lab account on Vyasa. Use a different email for this staff member.' });
    }
    if (existing && existing.org_id !== admin.org_id) {
      // Someone already on Vyasa (their own practice, or another hospital) joins
      // only by accepting the hospital's invite link — never by typing their email.
      return res.status(409).json({ error: 'This person already has a Vyasa account. Send them your team invite link (My Team → Invite link); they join from it and you approve them.', code: 'has_account' });
    }
    if (existing) {
      // Already in this organisation — update their role / branches
      await sql`
        INSERT INTO org_members (org_id, user_id, role, department)
        VALUES (${admin.org_id}, ${existing.id as number}, ${role}, ${department ?? ''})
        ON CONFLICT (org_id, user_id) DO UPDATE SET role = ${role}, department = ${department ?? ''}
      `;
      await sql`UPDATE users SET org_id = ${admin.org_id as string}, department = ${department ?? ''} WHERE id = ${existing.id}`;
      await setStaffClinics(admin.org_id as string, existing.id as number, clinic_ids);
      await ensureProfileSlug(existing.id as number);
      return res.json({ success: true, user_id: existing.id, existed: true });
    }

    const password = temp_password || randomBytes(6).toString('base64url');
    const hash = await bcrypt.hash(password, 10);

    const [orgRow] = await sql`SELECT owner_id FROM organizations WHERE id = ${admin.org_id as string}`;
    const mainId = await mainClinicId((orgRow?.owner_id as number) ?? adminId);
    const org = mainId ? { id: mainId } : null;

    const [newUser] = await sql`
      INSERT INTO users (name, email, password_hash, role, phone, department, approval_status, org_id, clinic_id)
      VALUES (
        ${displayName}, ${email.toLowerCase().trim()}, ${hash},
        ${role}, ${phone ?? ''}, ${department ?? ''},
        'approved', ${admin.org_id as string}, ${org?.id ?? null}
      )
      RETURNING id, name, email, role
    `;

    await sql`
      INSERT INTO org_members (org_id, user_id, role, department)
      VALUES (${admin.org_id as string}, ${newUser.id as number}, ${role}, ${department ?? ''})
    `;
    await setStaffClinics(admin.org_id as string, newUser.id as number, clinic_ids);
    await ensureProfileSlug(newUser.id as number);

    res.json({ success: true, user_id: newUser.id, temp_password: password, existed: false });
  } catch (e: any) {
    console.error('[org/staff/add]', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── PATCH /org/staff/:id ────────────────────────────────────────────────────
// Update a staff member's role or department
router.patch('/staff/:id', requireAuth, async (req: Request, res: Response) => {
  const adminId = (req as any).user?.userId;
  const targetId = Number(req.params.id);
  const { role, department, clinic_ids } = req.body;
  const b = req.body ?? {};
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
  // Staff roles only — this route must never make someone a manager or superadmin.
  if (role !== undefined && !['doctor', 'nurse', 'receptionist', 'pharmacist', 'labtech', 'billing', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }

  try {
    const [admin] = await sql`SELECT org_id, role AS admin_role FROM users WHERE id = ${adminId}`;
    if (!admin?.org_id || !['clinic_admin', 'admin', 'clinic_manager'].includes(admin.admin_role as string)) {
      return res.status(403).json({ error: 'Unauthorized' });
    }
    // Only people in this clinic can be edited, and the manager's own role is not changed here.
    const [isMember] = await sql`SELECT 1 FROM org_members WHERE org_id = ${admin.org_id as string} AND user_id = ${targetId}`;
    if (!isMember) return res.status(404).json({ error: 'Staff member not found' });
    if (targetId === adminId && role) return res.status(400).json({ error: 'You cannot change your own role' });
    await sql`
      UPDATE org_members SET role = COALESCE(${role ?? null}, role),
        department = COALESCE(${department ?? null}, department)
      WHERE org_id = ${admin.org_id as string} AND user_id = ${targetId}
    `;
    if (role) await sql`UPDATE users SET role = ${role} WHERE id = ${targetId}`;
    if (department) await sql`UPDATE users SET department = ${department} WHERE id = ${targetId}`;
    await setStaffClinics(admin.org_id as string, targetId, clinic_ids);

    // Profile details the manager keeps up to date for their staff.
    const [member] = await sql`SELECT 1 FROM org_members WHERE org_id = ${admin.org_id as string} AND user_id = ${targetId}`;
    if (member) {
      const [cur] = await sql`SELECT role, name FROM users WHERE id = ${targetId}`;
      let name = str(b.name, 120);
      if (name !== undefined && name.length < 2) return res.status(400).json({ error: 'Name is too short' });
      if (name && (role ?? cur?.role) === 'doctor' && !/^dr\.?\s/i.test(name)) name = `Dr. ${name}`;
      const email = str(b.email, 160)?.toLowerCase();
      if (email !== undefined) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
        const [taken] = await sql`SELECT id FROM users WHERE email = ${email} AND id <> ${targetId}`;
        if (taken) return res.status(409).json({ error: 'Another account already uses this email' });
      }
      await sql`
        UPDATE users SET
          name       = COALESCE(${name ?? null}, name),
          email      = COALESCE(${email ?? null}, email),
          phone      = COALESCE(${str(b.phone, 30) ?? null}, phone),
          specialty  = COALESCE(${str(b.specialty, 120) ?? null}, specialty),
          degrees    = COALESCE(${str(b.degrees, 200) ?? null}, degrees),
          reg_number = COALESCE(${str(b.reg_number, 60) ?? null}, reg_number)
        WHERE id = ${targetId}`;
      // A doctor gets a public profile address (vyasaa.com/dr/…) like a solo doctor.
      await ensureProfileSlug(targetId);
    }
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── POST /org/staff/:id/reset-password ──────────────────────────────────────
// The manager gives a staff member a new temporary password (shown once).
router.post('/staff/:id/reset-password', requireAuth, async (req: Request, res: Response) => {
  const adminId = (req as any).user?.userId;
  const targetId = Number(req.params.id);
  try {
    const [admin] = await sql`SELECT org_id, role AS admin_role FROM users WHERE id = ${adminId}`;
    if (!admin?.org_id || !['clinic_admin', 'admin', 'clinic_manager'].includes(admin.admin_role as string)) {
      return res.status(403).json({ error: 'Unauthorized' });
    }
    const [member] = await sql`SELECT 1 FROM org_members WHERE org_id = ${admin.org_id as string} AND user_id = ${targetId}`;
    if (!member || targetId === adminId) return res.status(404).json({ error: 'Staff member not found' });
    const password = randomBytes(6).toString('base64url');
    await sql`UPDATE users SET password_hash = ${await bcrypt.hash(password, 10)} WHERE id = ${targetId}`;
    await sql`DELETE FROM refresh_tokens WHERE user_id = ${targetId}`;   // sign out everywhere
    res.json({ success: true, temp_password: password });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── DELETE /org/staff/:id ───────────────────────────────────────────────────
router.delete('/staff/:id', requireAuth, async (req: Request, res: Response) => {
  const adminId = (req as any).user?.userId;
  const targetId = Number(req.params.id);

  try {
    const [admin] = await sql`SELECT org_id, role AS admin_role FROM users WHERE id = ${adminId}`;
    if (!admin?.org_id || !['clinic_admin', 'admin', 'clinic_manager'].includes(admin.admin_role as string)) {
      return res.status(403).json({ error: 'Unauthorized' });
    }
    if (targetId === adminId) return res.status(400).json({ error: 'You cannot remove yourself' });
    await sql`DELETE FROM org_members WHERE org_id = ${admin.org_id as string} AND user_id = ${targetId}`;
    // Removed staff must lose access to the clinic's patients too, not just
    // drop off the list: clear the clinic link that grants it. Their tokens
    // carry the old clinic until they expire, so revoke their sessions.
    await sql`
      UPDATE users SET org_id = NULL,
        clinic_id = CASE WHEN clinic_id IN (SELECT id FROM clinics WHERE owner_id = (SELECT owner_id FROM organizations WHERE id = ${admin.org_id as string}))
                         THEN NULL ELSE clinic_id END
      WHERE id = ${targetId}`;
    await sql`DELETE FROM refresh_tokens WHERE user_id = ${targetId}`;
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
