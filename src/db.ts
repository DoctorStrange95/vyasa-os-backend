import { neon } from '@neondatabase/serverless';
import 'dotenv/config';

const sql = neon(process.env.DATABASE_URL!);

export default sql;

// ─── Schema migration (run once on startup) ───────────────────────────────────

export async function runMigrations() {
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'clinic_admin',
      specialty TEXT,
      degrees TEXT,
      phone TEXT,
      reg_number TEXT,
      license_number TEXT,
      clinic_id TEXT,
      approval_status TEXT NOT NULL DEFAULT 'pending',
      rejection_reason TEXT,
      google_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS clinics (
      id TEXT PRIMARY KEY,
      owner_id INTEGER REFERENCES users(id),
      name TEXT NOT NULL,
      address TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      fee NUMERIC DEFAULT 200,
      max_patients INTEGER DEFAULT 30,
      timings TEXT DEFAULT '',
      schedule JSONB DEFAULT '[]',
      color TEXT DEFAULT '#0d9488',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS pad_settings (
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE PRIMARY KEY,
      doctor_name TEXT DEFAULT '',
      degrees TEXT DEFAULT '',
      specialty TEXT DEFAULT '',
      reg_number TEXT DEFAULT '',
      address TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      email TEXT DEFAULT '',
      timings TEXT DEFAULT '',
      clinic_name TEXT DEFAULT '',
      footer_note TEXT DEFAULT '',
      quote TEXT DEFAULT '',
      show_quote BOOLEAN DEFAULT false,
      show_timings BOOLEAN DEFAULT true,
      theme TEXT DEFAULT 'teal',
      custom_fields JSONB DEFAULT '[]',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS patients (
      id TEXT PRIMARY KEY,
      clinic_id TEXT NOT NULL,
      name TEXT NOT NULL,
      age INTEGER,
      gender TEXT DEFAULT 'M',
      mrn TEXT,
      phone TEXT,
      email TEXT,
      blood_group TEXT,
      status TEXT DEFAULT 'OPD',
      priority TEXT DEFAULT 'Stable',
      ward TEXT,
      bed TEXT,
      admit_date TEXT,
      discharge_date TEXT,
      diagnosis TEXT,
      allergies JSONB DEFAULT '[]',
      insurance TEXT,
      attending_doctor TEXT,
      attending_doctor_id INTEGER,
      assigned_nurse_id INTEGER,
      assigned_nurse_name TEXT,
      death_date TEXT,
      death_cause TEXT,
      referred_hospital TEXT,
      referred_dept TEXT,
      referred_doctor TEXT,
      referral_reason TEXT,
      referral_urgency TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS visits (
      id TEXT PRIMARY KEY,
      patient_id TEXT NOT NULL,
      clinic_id TEXT NOT NULL,
      date TEXT NOT NULL,
      doctor_name TEXT NOT NULL,
      doctor_id INTEGER,
      data JSONB NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS vitals (
      id TEXT PRIMARY KEY,
      patient_id TEXT NOT NULL,
      clinic_id TEXT NOT NULL,
      time TEXT NOT NULL,
      recorded_by TEXT DEFAULT '',
      bp TEXT,
      pulse NUMERIC,
      temp NUMERIC,
      spo2 NUMERIC,
      rr NUMERIC,
      weight NUMERIC,
      height NUMERIC,
      gcs NUMERIC,
      sugar NUMERIC,
      notes TEXT,
      alert BOOLEAN DEFAULT false
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS appointments (
      id TEXT PRIMARY KEY,
      clinic_id TEXT NOT NULL,
      patient_id TEXT,
      patient_name TEXT NOT NULL,
      patient_age INTEGER,
      doctor_id INTEGER,
      doctor_name TEXT,
      date TEXT NOT NULL,
      time TEXT NOT NULL,
      reason TEXT DEFAULT '',
      status TEXT DEFAULT 'scheduled',
      notes TEXT,
      consultation_fee NUMERIC DEFAULT 0,
      amount_paid NUMERIC DEFAULT 0,
      payment_mode TEXT,
      token INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      patient_id TEXT,
      clinic_id TEXT NOT NULL,
      sender_id INTEGER,
      sender_name TEXT NOT NULL,
      sender_role TEXT DEFAULT 'doctor',
      message TEXT NOT NULL,
      type TEXT DEFAULT 'message',
      time TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      token TEXT UNIQUE NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  // Indexes for common queries
  await sql`CREATE INDEX IF NOT EXISTS idx_patients_clinic ON patients(clinic_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_visits_patient ON visits(patient_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_vitals_patient ON vitals(patient_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_appointments_clinic_date ON appointments(clinic_id, date)`;
  // Visits seen before the queue was kept on the server: a consultation saved
  // for that patient on that day means the appointment was done.
  // A fresh database gets this column further down; the update below needs it now.
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ`;
  await sql`
    UPDATE appointments a SET status = 'completed', completed_at = COALESCE(a.completed_at, NOW())
    WHERE a.status IN ('scheduled', 'confirmed', 'checked-in', 'in-consult') AND a.patient_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM visits v WHERE v.patient_id = a.patient_id AND LEFT(v.date, 10) = a.date)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_chat_clinic ON chat_messages(clinic_id)`;

  // Column additions for existing tables
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS reg_state TEXT`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS state TEXT`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS city TEXT`;

  // Login session audit log
  await sql`
    CREATE TABLE IF NOT EXISTS login_sessions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      user_name TEXT,
      user_email TEXT,
      user_role TEXT,
      logged_in_at TIMESTAMPTZ DEFAULT NOW(),
      ip_address TEXT,
      user_agent TEXT,
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      location_label TEXT
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_login_sessions_user ON login_sessions(user_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_login_sessions_time ON login_sessions(logged_in_at DESC)`;

  // Store which doctor's clinic(s) a staff member was invited to
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_clinic_ids TEXT`;
  // Store invited clinic display name(s) for reference
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_clinic_name TEXT`;
  // Store the user ID of the doctor who generated the invite link — primary match key
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_by_user_id INTEGER REFERENCES users(id)`;

  // Backfill: repair clinic_id pointer when the referenced clinic no longer exists
  // but the doctor still has OTHER clinics — just point to the first remaining one.
  // We do NOT recreate a deleted clinic; if the doctor intentionally deleted it,
  // the delete route already updated clinic_id to null or another clinic.
  const orphanDoctors = await sql`
    SELECT u.id, u.name, u.clinic_id
    FROM users u
    LEFT JOIN clinics c ON c.id = u.clinic_id
    WHERE u.role = 'clinic_admin'
      AND u.clinic_id IS NOT NULL
      AND c.id IS NULL
  `;
  for (const doc of orphanDoctors) {
    // Check if they have any other clinic we can point to
    const [existing] = await sql`SELECT id FROM clinics WHERE owner_id = ${doc.id} LIMIT 1`;
    if (existing) {
      // Just fix the pointer — don't recreate a deleted clinic
      await sql`UPDATE users SET clinic_id = ${existing.id} WHERE id = ${doc.id}`;
    }
    // If no clinics at all, leave clinic_id as-is (will be handled by the next backfill below)
  }

  // Backfill: assign a clinic_id to clinic_admin users who have none at all
  const noClinics = await sql`
    SELECT id, name FROM users WHERE role = 'clinic_admin' AND clinic_id IS NULL
  `;
  for (const doc of noClinics) {
    const clinicId = `clinic_${doc.id}`;
    await sql`
      INSERT INTO clinics (id, owner_id, name, address, fee, max_patients)
      VALUES (${clinicId}, ${doc.id}, ${(doc.name as string) + "'s Clinic"}, '', 200, 30)
      ON CONFLICT DO NOTHING
    `;
    await sql`UPDATE users SET clinic_id = ${clinicId} WHERE id = ${doc.id}`;
    await sql`
      INSERT INTO pad_settings (user_id, doctor_name, clinic_name)
      VALUES (${doc.id}, ${doc.name}, ${(doc.name as string) + "'s Clinic"})
      ON CONFLICT (user_id) DO NOTHING
    `;
  }

  // Locality field for patients (area/neighbourhood)
  await sql`ALTER TABLE patients ADD COLUMN IF NOT EXISTS locality TEXT`;

  // Clinic location fields — patients pick a chamber by location when booking
  await sql`ALTER TABLE clinics ADD COLUMN IF NOT EXISTS state TEXT DEFAULT ''`;
  await sql`ALTER TABLE clinics ADD COLUMN IF NOT EXISTS city TEXT DEFAULT ''`;
  await sql`ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pincode TEXT DEFAULT ''`;
  await sql`ALTER TABLE clinics ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION`;
  await sql`ALTER TABLE clinics ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION`;

  // Beds config per clinic (JSONB array of { id, number, ward, type })
  await sql`ALTER TABLE clinics ADD COLUMN IF NOT EXISTS beds JSONB DEFAULT '[]'`;

  // Audit log — every action by every user
  await sql`
    CREATE TABLE IF NOT EXISTS audit_log (
      id BIGSERIAL PRIMARY KEY,
      actor_id INTEGER,
      actor_name TEXT,
      actor_role TEXT,
      clinic_id TEXT,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      details JSONB,
      ip_address TEXT,
      user_agent TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log(actor_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_clinic ON audit_log(clinic_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_resource ON audit_log(resource_type, resource_id)`;

  // ── Public Profile fields on users ────────────────────────────────────────
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_slug TEXT UNIQUE`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT DEFAULT ''`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS languages TEXT DEFAULT ''`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS accepting_patients BOOLEAN DEFAULT true`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS public_profile_enabled BOOLEAN DEFAULT true`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS gbp_url TEXT DEFAULT ''`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS years_experience INTEGER DEFAULT 0`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS consultation_fee INTEGER`;
  await sql`ALTER TABLE clinics ADD COLUMN IF NOT EXISTS public_enabled BOOLEAN DEFAULT true`;

  // Auto-generate profile_slug for clinic_admin users who don't have one
  const noSlug = await sql`SELECT id, name FROM users WHERE role = 'clinic_admin' AND profile_slug IS NULL`;
  for (const u of noSlug) {
    const base = (u.name as string).toLowerCase().replace(/^dr\.?\s+/i, '').replace(/[^a-z0-9\s]/g, '').trim().replace(/\s+/g, '-').slice(0, 80);
    let slug = base, n = 2;
    while (true) {
      const existing = await sql`SELECT id FROM users WHERE profile_slug = ${slug}`;
      if (!existing.length) break;
      slug = `${base}-${n++}`;
    }
    await sql`UPDATE users SET profile_slug = ${slug} WHERE id = ${u.id}`;
  }

  // ── Booking requests table ─────────────────────────────────────────────────
  await sql`
    CREATE TABLE IF NOT EXISTS booking_requests (
      id BIGSERIAL PRIMARY KEY,
      doctor_id INTEGER NOT NULL REFERENCES users(id),
      clinic_id TEXT,
      patient_name TEXT NOT NULL,
      patient_phone TEXT NOT NULL,
      patient_age INTEGER,
      reason TEXT DEFAULT '',
      preferred_date TEXT,
      preferred_time TEXT,
      status TEXT DEFAULT 'pending',
      notes TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      confirmed_at TIMESTAMPTZ,
      confirmed_by INTEGER
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_booking_requests_doctor ON booking_requests(doctor_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_booking_requests_status ON booking_requests(doctor_id, status)`;

  // Doctor public profile photo
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_photo_url TEXT`;

  // Patient email on bookings (for confirmation emails)
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS patient_email TEXT DEFAULT ''`;

  // Patient gender on bookings (for prescription auto-fill)
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS patient_gender TEXT DEFAULT 'M'`;
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS patient_gender TEXT DEFAULT 'M'`;

  // Advance payment settings + payment QR (UPI) for doctors
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS advance_payment BOOLEAN DEFAULT false`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS advance_amount INTEGER`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS payment_qr_url TEXT`;

  // Privacy: show registration/NMC number on public profile (default shown)
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS show_reg_number BOOLEAN DEFAULT true`;

  // Doctor social-presence fields: education history, services offered, awards
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS education TEXT DEFAULT ''`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS services TEXT DEFAULT ''`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS awards TEXT DEFAULT ''`;

  // Approval/Rejection timestamps
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ`;

  // Backfill reg_number from license_number for users who registered via the MCI/CI field
  await sql`
    UPDATE users SET reg_number = license_number
    WHERE license_number IS NOT NULL AND license_number != ''
      AND (reg_number IS NULL OR reg_number = '')
  `;
  await sql`
    UPDATE pad_settings ps SET reg_number = u.license_number
    FROM users u WHERE u.id = ps.user_id
      AND u.license_number IS NOT NULL AND u.license_number != ''
      AND (ps.reg_number IS NULL OR ps.reg_number = '')
  `;

  // User profile fields missing from original schema
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS clinic_name TEXT DEFAULT ''`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS department TEXT DEFAULT ''`;

  // ── Backfill: create appointments for all existing confirmed booking_requests ─
  // Only creates rows where no appointment with id 'BOOK-{id}-...' already exists
  const confirmedBookings = await sql`
    SELECT br.*, cl.id AS fallback_clinic_id
    FROM booking_requests br
    LEFT JOIN clinics cl ON cl.owner_id = br.doctor_id
    WHERE br.status = 'confirmed' AND br.preferred_date IS NOT NULL
  `;
  for (const b of confirmedBookings) {
    const aptId = `BOOK-${b.id}`;
    const existing = await sql`SELECT id FROM appointments WHERE id LIKE ${aptId + '%'} LIMIT 1`;
    if (existing.length > 0) continue;
    const clinicId = (b.clinic_id as string | null) ?? (b.fallback_clinic_id as string | null);
    if (!clinicId) continue;
    await sql`
      INSERT INTO appointments
        (id, clinic_id, patient_id, patient_name, patient_age, doctor_id, date, time, reason, status)
      VALUES
        (${aptId}, ${clinicId}, NULL, ${b.patient_name as string},
         ${b.patient_age ? Number(b.patient_age) : null}, ${b.doctor_id as number},
         ${b.preferred_date as string}, ${(b.preferred_time as string | null) ?? '09:00'},
         ${(b.reason as string | null) ?? 'OPD Appointment'}, 'scheduled')
      ON CONFLICT DO NOTHING
    `.catch((e: Error) => console.error('[backfill booking→apt]', b.id, e.message));
  }

  // ── Backfill: recover invited_by_user_id for approved staff with orphaned clinic_id ──
  // When a clinic is deleted, approved staff lose visibility because clinic_id no longer
  // matches any active clinic. We infer the approving doctor from two sources:
  //   1. The auto-generated clinic ID format "clinic_<userId>" (e.g. clinic_3 → user 3)
  //   2. Matching invited_clinic_ids against existing clinics in the clinics table
  // This runs on every startup but is idempotent (COALESCE never overwrites existing values).

  const orphanedStaff = await sql`
    SELECT id, clinic_id, invited_clinic_ids
    FROM users
    WHERE approval_status = 'approved'
      AND role NOT IN ('clinic_admin', 'superadmin', 'patient')
      AND invited_by_user_id IS NULL
  `;

  for (const s of orphanedStaff) {
    const clinicIdStr = (s.clinic_id as string | null) ?? '';
    const invitedIds = String(s.invited_clinic_ids || '').split(',').map(x => x.trim()).filter(Boolean);
    const allIds = Array.from(new Set([...invitedIds, ...(clinicIdStr ? [clinicIdStr] : [])]));
    let resolved: number | null = null;

    // Try: auto-generated clinic IDs like "clinic_3" encode the owner's user_id
    for (const cid of allIds) {
      const match = /^clinic_(\d+)$/.exec(cid);
      if (match) {
        const uid = Number(match[1]);
        const [doc] = await sql`SELECT id FROM users WHERE id = ${uid} AND role = 'clinic_admin'`;
        if (doc) { resolved = uid; break; }
      }
    }

    // Try: match against currently existing clinics
    if (!resolved && allIds.length > 0) {
      const [byClinic] = await sql`SELECT owner_id FROM clinics WHERE id = ANY(${allIds}) LIMIT 1`;
      if (byClinic) resolved = byClinic.owner_id as number;
    }

    if (resolved) {
      await sql`UPDATE users SET invited_by_user_id = ${resolved} WHERE id = ${s.id} AND invited_by_user_id IS NULL`;
    }
  }

  // show_in_directory flag: superadmin can hide a doctor from /doctors listing
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS show_in_directory BOOLEAN DEFAULT true`;

  // is_featured flag for manually pinning polished profiles to the homepage
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_featured BOOLEAN DEFAULT false`;

  // Pin Nilanjan to the featured carousel (no filter on accepting_patients)
  await sql`
    UPDATE users SET is_featured = true
    WHERE LOWER(name) LIKE '%nilanjan%'
      AND public_profile_enabled = true
  `;

  // ── Drug Knowledge Base (crowdsourced) ───────────────────────────────────────
  await sql`
    CREATE TABLE IF NOT EXISTS drugs (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      generic_name TEXT DEFAULT '',
      brand_names TEXT DEFAULT '',
      form TEXT DEFAULT '',
      category TEXT DEFAULT '',
      default_dose TEXT DEFAULT '',
      default_frequency TEXT DEFAULT '',
      default_duration TEXT DEFAULT '',
      default_instructions TEXT DEFAULT '',
      common_for TEXT DEFAULT '',
      added_by INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_drugs_name ON drugs(name)`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_drugs_name_unique ON drugs(LOWER(name))`;

  // E-signature URL stored per doctor in pad_settings
  await sql`ALTER TABLE pad_settings ADD COLUMN IF NOT EXISTS e_sign_url TEXT DEFAULT ''`;

  // Show/hide toggle for email on the printed pad, matching show_quote/show_timings.
  // Defaults true so doctors who already have an email filled in keep seeing it
  // after this column is added — no behavior change for existing data.
  await sql`ALTER TABLE pad_settings ADD COLUMN IF NOT EXISTS show_email BOOLEAN DEFAULT true`;

  // ── Organizations (clinics / hospitals as entities) ───────────────────────
  await sql`
    CREATE TABLE IF NOT EXISTS organizations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'clinic',   -- 'clinic' | 'hospital'
      address TEXT DEFAULT '',
      city TEXT DEFAULT '',
      state TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      email TEXT DEFAULT '',
      gstin TEXT DEFAULT '',
      reg_number TEXT DEFAULT '',
      owner_id INTEGER REFERENCES users(id),
      logo_url TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_org_owner ON organizations(owner_id)`;

  // ── Org members: staff belonging to an organization ───────────────────────
  await sql`
    CREATE TABLE IF NOT EXISTS org_members (
      id SERIAL PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      department TEXT DEFAULT '',
      joined_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(org_id, user_id)
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_org_members_org ON org_members(org_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_org_members_user ON org_members(user_id)`;

  // Link users to their organization.
  // NOTE: No FK constraint — Neon HTTP pooler routes calls to different connections,
  // so a FK on org_id causes "users_org_id_fkey" violations during org/register even
  // when the org row is inserted first. App-level ordering guarantees integrity.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS org_id TEXT`;

  // Drop the FK constraint if it exists from a previous migration run
  await sql`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.table_constraints
        WHERE constraint_name = 'users_org_id_fkey'
          AND table_name = 'users'
      ) THEN
        ALTER TABLE users DROP CONSTRAINT users_org_id_fkey;
      END IF;
    END$$
  `;

  // ── Billing / Invoices ────────────────────────────────────────────────────
  await sql`
    CREATE TABLE IF NOT EXISTS bills (
      id TEXT PRIMARY KEY,
      org_id TEXT REFERENCES organizations(id),
      clinic_id TEXT,
      patient_id TEXT,
      patient_name TEXT NOT NULL,
      items JSONB NOT NULL DEFAULT '[]',
      subtotal NUMERIC DEFAULT 0,
      discount NUMERIC DEFAULT 0,
      tax NUMERIC DEFAULT 0,
      total NUMERIC DEFAULT 0,
      status TEXT DEFAULT 'draft',   -- draft | pending | paid | partially-paid
      payment_mode TEXT,
      notes TEXT DEFAULT '',
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      paid_at TIMESTAMPTZ
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_bills_org ON bills(org_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_bills_patient ON bills(patient_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_bills_status ON bills(org_id, status)`;
  // Patient billing: items and payments live on the bill; totals are
  // recomputed by the server on every change.
  await sql`ALTER TABLE bills ADD COLUMN IF NOT EXISTS bill_no TEXT`;
  await sql`ALTER TABLE bills ADD COLUMN IF NOT EXISTS mrn TEXT`;
  // Insurer / TPA, policy and claim numbers, and the amount the insurer approved.
  await sql`ALTER TABLE bills ADD COLUMN IF NOT EXISTS insurance JSONB`;
  await sql`ALTER TABLE bills ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'`;
  await sql`ALTER TABLE bills ADD COLUMN IF NOT EXISTS paid NUMERIC DEFAULT 0`;
  await sql`ALTER TABLE bills ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`;
  await sql`CREATE INDEX IF NOT EXISTS idx_bills_clinic ON bills(clinic_id, created_at)`;
  // Each clinic's price list (consultation, bed per day by type, tests, procedures …)
  await sql`ALTER TABLE clinics ADD COLUMN IF NOT EXISTS tariff JSONB NOT NULL DEFAULT '[]'`;

  // Backfill: patients stored under deleted auto-generated clinic IDs (clinic_{userId})
  // Re-point them to that doctor's current active clinic so simple clinic-based lookups work.
  const orphanedPatients = await sql`
    SELECT id, clinic_id FROM patients
    WHERE clinic_id LIKE 'clinic_%'
      AND clinic_id NOT IN (SELECT id FROM clinics)
  `;
  for (const p of orphanedPatients) {
    const match = /^clinic_(\d+)$/.exec(p.clinic_id as string);
    if (match) {
      const doctorId = Number(match[1]);
      const [activeClinic] = await sql`
        SELECT id FROM clinics WHERE owner_id = ${doctorId} ORDER BY created_at LIMIT 1
      `;
      if (activeClinic) {
        await sql`UPDATE patients SET clinic_id = ${activeClinic.id} WHERE clinic_id = ${p.clinic_id}`;
        console.log(`[migration] Re-pointed patients from ${p.clinic_id} → ${activeClinic.id}`);
      }
    }
  }

  // Backfill: auto-enable show_reg_number for doctors who have a reg number saved.
  // Default was false (hidden) but if a doctor entered their number, they expect it to show.
  await sql`
    UPDATE users SET show_reg_number = true
    WHERE role = 'clinic_admin'
      AND show_reg_number = false
      AND (
        (reg_number IS NOT NULL AND reg_number != '')
        OR (license_number IS NOT NULL AND license_number != '')
      )
  `;

  // consent_given_at: timestamp when user explicitly accepted Privacy Policy & Terms
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS consent_given_at TIMESTAMPTZ`;

  // medical_council: name of the council the doctor is registered with (NMC, CCIM, DCI, etc.)
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS medical_council TEXT DEFAULT ''`;

  // prescriptions: individual medication records per patient per date
  await sql`
    CREATE TABLE IF NOT EXISTS prescriptions (
      id TEXT PRIMARY KEY,
      patient_id TEXT NOT NULL,
      visit_id TEXT,
      clinic_id TEXT NOT NULL,
      doctor_id INTEGER,
      doctor_name TEXT,
      drug TEXT NOT NULL,
      dose TEXT,
      route TEXT,
      frequency TEXT,
      duration TEXT,
      instructions TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      prescribed_at TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_rx_patient ON prescriptions(patient_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_rx_visit ON prescriptions(visit_id)`;

  // lab_orders: investigations ordered per patient
  await sql`
    CREATE TABLE IF NOT EXISTS lab_orders (
      id TEXT PRIMARY KEY,
      patient_id TEXT NOT NULL,
      clinic_id TEXT NOT NULL,
      doctor_id INTEGER,
      test_name TEXT NOT NULL,
      panel TEXT,
      ordered_by TEXT,
      ordered_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ordered',
      urgency TEXT,
      result TEXT,
      unit TEXT,
      ref_range TEXT,
      critical BOOLEAN DEFAULT false,
      result_time TEXT,
      report_data_url TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_labs_patient ON lab_orders(patient_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_labs_clinic ON lab_orders(clinic_id)`;

  // discharge_summaries: full structured discharge record for IPD patients
  await sql`
    CREATE TABLE IF NOT EXISTS discharge_summaries (
      id TEXT PRIMARY KEY,
      patient_id TEXT NOT NULL,
      clinic_id TEXT NOT NULL,
      doctor_id INTEGER,
      admit_date TEXT,
      discharge_date TEXT NOT NULL,
      discharge_type TEXT NOT NULL,
      final_diagnosis TEXT,
      condition_at_discharge TEXT,
      treatment_summary TEXT,
      procedures_done TEXT,
      instructions TEXT,
      referred_to TEXT,
      follow_up TEXT,
      ward TEXT,
      bed TEXT,
      data JSONB DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_discharge_patient ON discharge_summaries(patient_id)`;
  await sql`ALTER TABLE discharge_summaries ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`;
  // In-patient care: a specialist's opinion asked for (the patient stays under
  // their consultant), and moves to another consultant / ward / bed.
  await sql`
    CREATE TABLE IF NOT EXISTS cross_consults (
      id BIGSERIAL PRIMARY KEY,
      patient_id TEXT NOT NULL,
      clinic_id TEXT,
      requested_by INTEGER NOT NULL,
      requested_by_name TEXT,
      specialist_id INTEGER NOT NULL,
      reason TEXT NOT NULL,
      urgency TEXT NOT NULL DEFAULT 'routine',
      status TEXT NOT NULL DEFAULT 'requested',
      opinion TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      seen_at TIMESTAMPTZ
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_cross_consults_patient ON cross_consults(patient_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_cross_consults_specialist ON cross_consults(specialist_id, status)`;
  await sql`
    CREATE TABLE IF NOT EXISTS patient_transfers (
      id BIGSERIAL PRIMARY KEY,
      patient_id TEXT NOT NULL,
      clinic_id TEXT,
      by_id INTEGER,
      by_name TEXT,
      from_doctor TEXT, to_doctor TEXT, to_doctor_id INTEGER,
      from_ward TEXT, to_ward TEXT, from_bed TEXT, to_bed TEXT,
      reason TEXT,
      at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_patient_transfers_patient ON patient_transfers(patient_id)`;
  // The medicine chart: why an order was held / stopped, by whom and when; a dose change points to the order it replaced.
  await sql`ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS status_note TEXT`;
  await sql`ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS status_by TEXT`;
  await sql`ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS status_at TIMESTAMPTZ`;
  await sql`ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS replaces TEXT`;
  // OPD courses end by themselves: the last day of a course ("5 days"); NULL = long-term / ward order.
  await sql`ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS ends_on DATE`;
  // 'opd' — written in a consultation; ward orders are left blank.
  await sql`ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS kind TEXT`;
  // Rows from before courses ended by themselves are tidied once (lib/rxCourse); new rows need nothing.
  await sql`ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS course_checked BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE prescriptions ALTER COLUMN course_checked SET DEFAULT true`;
  await sql`CREATE INDEX IF NOT EXISTS idx_rx_course_end ON prescriptions(ends_on) WHERE status = 'active' AND ends_on IS NOT NULL`;
  // The orders each ward round last sent to the nurses: a retried save never alerts them twice.
  await sql`CREATE TABLE IF NOT EXISTS ward_round_orders (visit_id TEXT PRIMARY KEY, patient_id TEXT NOT NULL, orders TEXT NOT NULL DEFAULT '', sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
  // A sign-in link the clinic sends with the prescription: it opens that
  // patient's records once (the token is stored hashed), within 30 days.
  await sql`
    CREATE TABLE IF NOT EXISTS patient_login_links (
      token_hash TEXT PRIMARY KEY,
      patient_id TEXT NOT NULL,
      clinic_id TEXT,
      created_by INTEGER,
      account_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_patient_login_links_patient ON patient_login_links(patient_id)`;
  // Home readings a patient (or family member) records: BP, sugar, weight, SpO2 — and who sees them.
  await sql`
    CREATE TABLE IF NOT EXISTS home_readings (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      profile_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      v1 NUMERIC NOT NULL,
      v2 NUMERIC,
      v3 NUMERIC,
      sugar_when TEXT,
      taken_at TIMESTAMPTZ NOT NULL,
      note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_home_readings_profile ON home_readings(profile_id, taken_at DESC)`;
  // "Show my readings" — a summary link for a consultation (30 days).
  await sql`
    CREATE TABLE IF NOT EXISTS reading_summaries (
      token_hash TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL,
      profile_id TEXT NOT NULL,
      days INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    )`;
  // Photos, X-rays and reports attached to a consultation. The file itself is
  // in Cloudflare R2; the consultation keeps only { fileId, label, type }.
  await sql`
    CREATE TABLE IF NOT EXISTS visit_files (
      id TEXT PRIMARY KEY,
      patient_id TEXT NOT NULL,
      clinic_id TEXT,
      visit_id TEXT,
      file_key TEXT NOT NULL,
      mime TEXT NOT NULL,
      file_name TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_visit_files_patient ON visit_files(patient_id)`;
  // The same table holds documents a doctor uploads to a patient's record any
  // time (reports, scans, papers from elsewhere): a title, a type, the date on
  // it, and whether the patient sees it in their app. Deleting one removes the
  // file from storage and keeps the row, marked deleted, for the record.
  await sql`ALTER TABLE visit_files ADD COLUMN IF NOT EXISTS title TEXT`;
  await sql`ALTER TABLE visit_files ADD COLUMN IF NOT EXISTS kind TEXT`;
  await sql`ALTER TABLE visit_files ADD COLUMN IF NOT EXISTS doc_date TEXT`;
  await sql`ALTER TABLE visit_files ADD COLUMN IF NOT EXISTS for_patient BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE visit_files ADD COLUMN IF NOT EXISTS uploaded_by TEXT`;
  await sql`ALTER TABLE visit_files ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`;
  await sql`ALTER TABLE visit_files ADD COLUMN IF NOT EXISTS deleted_by TEXT`;
  // A prescription PDF sent on WhatsApp: a private link (unguessable, 90 days) instead of an attachment.
  await sql`
    CREATE TABLE IF NOT EXISTS rx_pdf_shares (
      token_hash TEXT PRIMARY KEY,
      patient_id TEXT NOT NULL,
      clinic_id TEXT,
      file_key TEXT NOT NULL,
      file_name TEXT NOT NULL,
      created_by INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      opened_at TIMESTAMPTZ
    )`;

  // doctor_id on visits — added after initial table creation for solo-practice visit filtering
  await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS doctor_id INTEGER`;

  await sql`
    CREATE TABLE IF NOT EXISTS email_logs (
      id SERIAL PRIMARY KEY,
      sent_by INTEGER REFERENCES users(id),
      recipient_id INTEGER,
      recipient_email TEXT NOT NULL,
      recipient_name TEXT NOT NULL,
      template_name TEXT NOT NULL,
      subject TEXT NOT NULL,
      sent_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_email_logs_recipient ON email_logs(recipient_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_email_logs_sent_at ON email_logs(sent_at DESC)`;

  // Reusable custom email templates authored by superadmins (server-persisted so
  // they survive across devices / browsers, unlike the old localStorage-only copy).
  await sql`
    CREATE TABLE IF NOT EXISTS email_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  // Per-doctor "which consult sections do I want always open" preference —
  // server-persisted so it follows the doctor across devices/browsers, not
  // just the device they set it on.
  await sql`
    CREATE TABLE IF NOT EXISTS user_consult_prefs (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      pinned_sections JSONB DEFAULT '[]',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS page_events (
      id SERIAL PRIMARY KEY,
      event_type TEXT NOT NULL,
      metadata JSONB DEFAULT '{}',
      ip_address TEXT,
      user_agent TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_page_events_type_time ON page_events(event_type, created_at DESC)`;

  // Product-analytics enrichment — tag every in-app event with who/where/which session.
  // PHI is never stored here (no patient names/MRN/diagnosis) — only feature-usage metadata.
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS user_id INTEGER`;
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS user_name TEXT`;
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS role TEXT`;
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS clinic_id TEXT`;
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS path TEXT`;
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS session_id TEXT`;
  await sql`CREATE INDEX IF NOT EXISTS idx_page_events_user ON page_events(user_id, created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_page_events_time ON page_events(created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_page_events_session ON page_events(session_id, created_at)`;
  // Where visitors come from (CRM → Visitors). One anonymous visitor id is shared by the
  // website and the app, so a visit can be followed to a sign-up. City is approximate —
  // from the hosting edge (Vercel / Cloudflare), never GPS.
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS visitor_id TEXT`;
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS site TEXT`;
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS source TEXT`;
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS campaign TEXT`;
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS city TEXT`;
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS region TEXT`;
  await sql`ALTER TABLE page_events ADD COLUMN IF NOT EXISTS country TEXT`;
  await sql`CREATE INDEX IF NOT EXISTS idx_page_events_visitor ON page_events(visitor_id, created_at) WHERE visitor_id IS NOT NULL`;

  // User feedback — any logged-in user submits (rating + note + optional screenshot),
  // shown by name in the SuperAdmin Feedback tab. Additive; not linked to any existing table.
  await sql`
    CREATE TABLE IF NOT EXISTS feedback (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      user_name TEXT,
      user_role TEXT,
      clinic_id TEXT,
      rating INTEGER,
      category TEXT,
      message TEXT,
      screenshot TEXT,
      status TEXT DEFAULT 'open',
      resolved_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_feedback_status_time ON feedback(status, created_at DESC)`;

  // Public lab and pharmacy partnership interest. This is intentionally
  // separate from users, approvals, bookings, and feedback.
  await sql`
    CREATE TABLE IF NOT EXISTS partner_applications (
      id SERIAL PRIMARY KEY,
      partner_type TEXT NOT NULL CHECK (partner_type IN ('lab', 'pharmacy')),
      organisation TEXT NOT NULL,
      contact_name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL,
      location TEXT NOT NULL,
      note TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'reviewing', 'approved', 'rejected')),
      reviewer_note TEXT DEFAULT '',
      reviewed_by INTEGER REFERENCES users(id),
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_applications_status_time ON partner_applications(status, created_at DESC)`;

  // ── Role correction: org-registered users must be clinic_manager, not clinic_admin ──
  // Old backend code inserted 'clinic_admin' for org/register users. Fix any that slipped through.
  await sql`
    UPDATE users SET role = 'clinic_manager'
    WHERE org_id IS NOT NULL AND role = 'clinic_admin'
  `;

  // ── Video consultation support ─────────────────────────────────────────────
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS consultation_type TEXT DEFAULT 'offline'`;
  // 'offline' | 'video'
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS google_meet_link TEXT DEFAULT ''`;
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS google_calendar_event_id TEXT DEFAULT ''`;
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS duration_mins INTEGER DEFAULT 30`;
  // OPD queue, shared by every device: when the patient arrived, went in, finished.
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ`;
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ`;
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ`;
  await sql`CREATE INDEX IF NOT EXISTS idx_appointments_clinic_date ON appointments(clinic_id, date)`;

  // Doctor's personal Google Meet / video link — stored once, reused for every video booking
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS video_meet_link TEXT DEFAULT ''`;

  // ── Doctor-to-doctor patient referrals ────────────────────────────────────
  await sql`
    CREATE TABLE IF NOT EXISTS referrals (
      id BIGSERIAL PRIMARY KEY,
      referring_doctor_id INTEGER NOT NULL REFERENCES users(id),
      receiving_doctor_id INTEGER NOT NULL REFERENCES users(id),
      patient_id TEXT,
      patient_name TEXT NOT NULL,
      patient_age INTEGER,
      patient_gender TEXT DEFAULT 'M',
      patient_phone TEXT DEFAULT '',
      reason TEXT NOT NULL,
      notes TEXT DEFAULT '',
      clinical_info TEXT DEFAULT '',
      urgency TEXT DEFAULT 'routine',  -- routine | urgent | emergency
      status TEXT DEFAULT 'pending',   -- pending | accepted | declined | cancelled
      declined_reason TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      accepted_at TIMESTAMPTZ,
      declined_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_referrals_referring ON referrals(referring_doctor_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_referrals_receiving ON referrals(receiving_doctor_id)`;
  // A referral to a doctor not on Vyasa yet: it waits behind a private link sent on WhatsApp,
  // and becomes a real referral when a doctor opens it (after joining or signing in).
  await sql`
    CREATE TABLE IF NOT EXISTS referral_invites (
      token TEXT PRIMARY KEY,
      referring_doctor_id INTEGER NOT NULL REFERENCES users(id),
      clinic_id TEXT,
      doctor_name TEXT NOT NULL,
      doctor_phone TEXT DEFAULT '',
      doctor_specialty TEXT DEFAULT '',
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      claimed_by INTEGER REFERENCES users(id),
      claimed_at TIMESTAMPTZ,
      referral_id BIGINT,
      cancelled_at TIMESTAMPTZ
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_referral_invites_from ON referral_invites(referring_doctor_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_referrals_status ON referrals(receiving_doctor_id, status)`;
  // Continuity of care: what the referring doctor sent along (chosen items, with the patient's agreement),
  // the specialist's own record of the patient, and their reply back.
  await sql`ALTER TABLE referrals ADD COLUMN IF NOT EXISTS packet JSONB`;
  await sql`ALTER TABLE referrals ADD COLUMN IF NOT EXISTS file_ids TEXT[] NOT NULL DEFAULT '{}'`;
  await sql`ALTER TABLE referrals ADD COLUMN IF NOT EXISTS consent BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE referrals ADD COLUMN IF NOT EXISTS receiving_patient_id TEXT`;
  await sql`ALTER TABLE referrals ADD COLUMN IF NOT EXISTS reply JSONB`;
  await sql`ALTER TABLE referrals ADD COLUMN IF NOT EXISTS replied_at TIMESTAMPTZ`;
  // Every visit the specialist sent back (reply is the latest), so the referring doctor's
  // history shows each one, not only the last.
  await sql`ALTER TABLE referrals ADD COLUMN IF NOT EXISTS replies JSONB NOT NULL DEFAULT '[]'`;
  await sql`
    UPDATE referrals SET replies = jsonb_build_array(reply || jsonb_build_object('at', replied_at))
    WHERE reply IS NOT NULL AND replies = '[]'::jsonb`;
  await sql`CREATE INDEX IF NOT EXISTS idx_referrals_patient ON referrals(patient_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_referrals_rec_patient ON referrals(receiving_patient_id)`;

  // ── In-app notifications ───────────────────────────────────────────────────
  await sql`
    CREATE TABLE IF NOT EXISTS notifications (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,              -- referral_received | referral_accepted | referral_declined | video_booking
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      entity_type TEXT DEFAULT '',     -- referral | appointment
      entity_id TEXT DEFAULT '',
      read BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read, created_at DESC)`;
  // Notifications stay in the bell until cleared; link = where tapping one goes.
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ`;
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS link TEXT`;

  // Soft delete for patients. A hard DELETE kept no memory of the deletion, so
  // a device still holding a queued save simply re-created the patient (seen in
  // production: create/delete/create every minute). Deleted rows stay, marked,
  // so they can refuse resurrection and so other devices can learn of them.
  await sql`ALTER TABLE patients ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`;
  // Intake & output (ml), charted with the vitals.
  await sql`ALTER TABLE vitals ADD COLUMN IF NOT EXISTS intake_oral NUMERIC`;
  await sql`ALTER TABLE vitals ADD COLUMN IF NOT EXISTS intake_iv NUMERIC`;
  await sql`ALTER TABLE vitals ADD COLUMN IF NOT EXISTS urine_output NUMERIC`;
  await sql`ALTER TABLE vitals ADD COLUMN IF NOT EXISTS drain_output NUMERIC`;
  // Who recorded a reading and when, so a reading entered by mistake can be
  // removed within 24 hours (older rows have no created_at and stay as they are).
  await sql`ALTER TABLE vitals ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ`;
  await sql`ALTER TABLE vitals ALTER COLUMN created_at SET DEFAULT NOW()`;
  await sql`ALTER TABLE vitals ADD COLUMN IF NOT EXISTS recorded_by_id INTEGER`;
  await sql`ALTER TABLE vitals ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`;
  await sql`ALTER TABLE vitals ADD COLUMN IF NOT EXISTS deleted_by TEXT`;
  // Blood sugar is read against when it was taken: fasting, after food (pp) or random.
  await sql`ALTER TABLE vitals ADD COLUMN IF NOT EXISTS sugar_when TEXT`;
  await sql`CREATE INDEX IF NOT EXISTS idx_patients_deleted ON patients(deleted_at) WHERE deleted_at IS NOT NULL`;
  // Server-issued MRNs: one running number per organisation / solo doctor.
  await sql`CREATE TABLE IF NOT EXISTS mrn_counters (scope TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)`;

  // ── Patient, pharmacy and lab accounts ──
  // One-time codes sent by email (sign-up, password reset). Only a hash is kept.
  await sql`
    CREATE TABLE IF NOT EXISTS email_codes (
      id BIGSERIAL PRIMARY KEY,
      email TEXT NOT NULL,
      purpose TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_email_codes ON email_codes(email, purpose, created_at)`;
  // People a patient account looks after: themself and family members.
  await sql`
    CREATE TABLE IF NOT EXISTS patient_profiles (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      relation TEXT NOT NULL DEFAULT 'self',
      name TEXT NOT NULL,
      dob DATE,
      age INTEGER,
      sex TEXT,
      blood_group TEXT,
      allergies JSONB NOT NULL DEFAULT '[]',
      phone TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_patient_profiles_account ON patient_profiles(account_id)`;
  // A pharmacy's or lab's business details.
  await sql`
    CREATE TABLE IF NOT EXISTS partners (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('pharmacy', 'lab')),
      name TEXT NOT NULL,
      contact_name TEXT,
      licence_no TEXT,
      nabl_no TEXT,
      gstin TEXT,
      phone TEXT,
      address TEXT,
      city TEXT,
      state TEXT,
      pincode TEXT,
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      hours TEXT,
      home_service BOOLEAN NOT NULL DEFAULT FALSE,
      radius_km NUMERIC,
      tests JSONB NOT NULL DEFAULT '[]',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partners_kind_city ON partners(kind, city)`;
  // A clinic's / hospital's own pharmacy or lab takes orders from patients only
  // if its admin allows it. NULL (shops opened before this switch) = allowed,
  // as before; new clinic shops start with it off.
  await sql`ALTER TABLE partners ADD COLUMN IF NOT EXISTS patient_orders BOOLEAN`;
  // Orders a patient sends from a prescription: medicines to a pharmacy, tests
  // to a lab. The pharmacy/lab replies with a price, the patient confirms, and
  // the order moves on to pickup/delivery or sample collection and a report.
  await sql`
    CREATE TABLE IF NOT EXISTS partner_orders (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('pharmacy', 'lab')),
      account_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      profile_id TEXT,
      partner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      visit_id TEXT NOT NULL,
      patient_record_id TEXT,
      clinic_id TEXT,
      doctor_id INTEGER,
      doctor_name TEXT,
      visit_date TEXT,
      patient_name TEXT,
      patient_age INTEGER,
      patient_sex TEXT,
      phone TEXT,
      address TEXT,
      fulfilment TEXT NOT NULL,
      note TEXT,
      items JSONB NOT NULL DEFAULT '[]',
      rx JSONB,
      status TEXT NOT NULL DEFAULT 'sent',
      quote_total INTEGER,
      partner_note TEXT,
      slot TEXT,
      report_data_url TEXT,
      report_name TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_orders_account ON partner_orders(account_id, created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_orders_partner ON partner_orders(partner_id, created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_orders_patient ON partner_orders(patient_record_id)`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS picked JSONB`;
  // Compare quotes: one prescription sent to up to 3 pharmacies / labs at once
  // shares a group_id; confirming one closes the others ('not_chosen').
  // quote_items: what the business has, one true/false per line of the order.
  // Files a patient sends to a doctor (reports, old prescriptions, scans). The
  // bytes live in Cloudflare R2 (r2_key); a share ties a file to one doctor and
  // the clinic record (patient_id) it lands on.
  await sql`
    CREATE TABLE IF NOT EXISTS patient_files (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      profile_id TEXT,
      kind TEXT NOT NULL DEFAULT 'other' CHECK (kind IN ('lab', 'prescription', 'scan', 'discharge', 'other')),
      title TEXT, doc_date TEXT, mime TEXT NOT NULL, size INTEGER NOT NULL, file_name TEXT, r2_key TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(), deleted_at TIMESTAMPTZ
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_patient_files_account ON patient_files(account_id)`;
  await sql`
    CREATE TABLE IF NOT EXISTS patient_file_shares (
      file_id TEXT NOT NULL REFERENCES patient_files(id) ON DELETE CASCADE,
      doctor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      clinic_id TEXT, patient_id TEXT, booking_id BIGINT,
      shared_at TIMESTAMPTZ DEFAULT NOW(), seen_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ,
      PRIMARY KEY (file_id, doctor_id)
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_file_shares_patient ON patient_file_shares(patient_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_file_shares_booking ON patient_file_shares(booking_id)`;
  // Super admin CRM: the team's notes, tags and follow-up reminders per person.
  await sql`
    CREATE TABLE IF NOT EXISTS crm_notes (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_crm_notes_user ON crm_notes(user_id)`;
  await sql`
    CREATE TABLE IF NOT EXISTS crm_tags (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      tag TEXT NOT NULL,
      PRIMARY KEY (user_id, tag)
    )`;
  await sql`
    CREATE TABLE IF NOT EXISTS crm_followups (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      due_date DATE NOT NULL,
      note TEXT,
      done_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_crm_followups_open ON crm_followups(due_date) WHERE done_at IS NULL`;
  // CRM campaigns (email / in-app) and who they went to; unsubscribes.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_opt_out_at TIMESTAMPTZ`;
  await sql`
    CREATE TABLE IF NOT EXISTS crm_campaigns (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email', 'inapp', 'both')),
      subject TEXT, body TEXT NOT NULL DEFAULT '', cta_label TEXT, cta_url TEXT,
      audience JSONB NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'cancelled')),
      scheduled_at TIMESTAMPTZ, started_at TIMESTAMPTZ, finished_at TIMESTAMPTZ,
      recipients INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`
    CREATE TABLE IF NOT EXISTS crm_campaign_recipients (
      campaign_id INTEGER NOT NULL REFERENCES crm_campaigns(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email TEXT, name TEXT,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'skipped')),
      error TEXT, sent_at TIMESTAMPTZ, opened_at TIMESTAMPTZ, clicked_at TIMESTAMPTZ,
      PRIMARY KEY (campaign_id, user_id)
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_crm_recipients_queued ON crm_campaign_recipients(campaign_id) WHERE status = 'queued'`;

  // ─── Invite & Recommend: everyone has a personal code; a new account remembers who invited it ───
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS ref_code TEXT`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ref_code ON users(ref_code) WHERE ref_code IS NOT NULL`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by INTEGER REFERENCES users(id) ON DELETE SET NULL`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_at TIMESTAMPTZ`;
  // Where the invite came from: 'rx' = the QR on a printed prescription, else a shared link.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_source TEXT`;
  await sql`CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by) WHERE referred_by IS NOT NULL`;
  // Link opens, counted per inviter per day — no visitor details are kept.
  await sql`
    CREATE TABLE IF NOT EXISTS referral_opens (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day DATE NOT NULL,
      opens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day)
    )
  `;
  // One-time invite emails a doctor asked Vyasa to send (capped per day, never twice to one address in 30 days).
  await sql`
    CREATE TABLE IF NOT EXISTS referral_emails (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_referral_emails_user ON referral_emails(user_id, sent_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_referral_emails_email ON referral_emails(lower(email), sent_at DESC)`;

  // ─── Vyasa Pro: payments made through Razorpay, verified on the server ───
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS pro_until TIMESTAMPTZ`;
  await sql`
    CREATE TABLE IF NOT EXISTS subscription_payments (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      razorpay_order_id TEXT NOT NULL UNIQUE,
      razorpay_payment_id TEXT,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      status TEXT NOT NULL DEFAULT 'created',
      days INTEGER NOT NULL DEFAULT 30,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      paid_at TIMESTAMPTZ
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_subscription_payments_user ON subscription_payments(user_id, created_at DESC)`;

  // ─── Doctors' medical registration certificates (private storage; super admin views them) ───
  await sql`
    CREATE TABLE IF NOT EXISTS doctor_documents (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'registration',
      storage_key TEXT NOT NULL,
      file_name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_doctor_documents_user ON doctor_documents(user_id, kind, uploaded_at DESC)`;

  // ─── Command centre: who's active, what failed, platform settings ───
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ`;
  await sql`
    CREATE TABLE IF NOT EXISTS system_events (
      id BIGSERIAL PRIMARY KEY,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      detail JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_system_events_time ON system_events(created_at DESC)`;
  await sql`DELETE FROM system_events WHERE created_at < NOW() - INTERVAL '60 days'`;
  // Devices that asked for push alerts (browser push; the store apps will add theirs here too).
  await sql`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_sent_at TIMESTAMPTZ
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id)`;
  await sql`ALTER TABLE crm_campaigns ADD COLUMN IF NOT EXISTS push BOOLEAN NOT NULL DEFAULT false`;
  // Pictures for emails (a campaign banner, or one in an email to one person). Kept in R2 under
  // email-images/ with an id that can't be guessed; only these are ever served publicly
  // (by the app's /mail-img/ helper), so health records stay private.
  await sql`
    CREATE TABLE IF NOT EXISTS email_images (
      id TEXT PRIMARY KEY,
      r2_key TEXT NOT NULL,
      mime TEXT NOT NULL,
      bytes INTEGER,
      name TEXT,
      created_by INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`ALTER TABLE crm_campaigns ADD COLUMN IF NOT EXISTS image_url TEXT`;
  await sql`ALTER TABLE crm_campaigns ADD COLUMN IF NOT EXISTS image_alt TEXT`;
  // Follow-up reminders sent to patients (one per visit and account).
  await sql`
    CREATE TABLE IF NOT EXISTS followup_reminders (
      visit_id TEXT NOT NULL,
      account_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      doctor_id INTEGER,
      due_date DATE NOT NULL,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (visit_id, account_id)
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_followup_reminders_doctor ON followup_reminders(doctor_id, sent_at DESC)`;
  // A clinic's own pharmacy / lab: a full partner account linked to the clinic (one of each per clinic).
  await sql`ALTER TABLE partners ADD COLUMN IF NOT EXISTS clinic_id TEXT`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_partners_clinic_kind ON partners(clinic_id, kind) WHERE clinic_id IS NOT NULL`;
  await sql`ALTER TABLE partners ADD COLUMN IF NOT EXISTS added_by INTEGER`; // the doctor / clinic admin who opened it
  // A doctor's partner pharmacies / labs: invited by name, phone and email; linked once they accept or join.
  await sql`
    CREATE TABLE IF NOT EXISTS doctor_partners (
      id SERIAL PRIMARY KEY,
      doctor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('pharmacy', 'lab')),
      name TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      partner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'invited',  -- invited | requested | linked | declined | removed
      token TEXT UNIQUE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      linked_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_doctor_partners_doctor ON doctor_partners(doctor_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_doctor_partners_partner ON doctor_partners(partner_id)`;
  // A clinic's own pharmacy / lab is linked with the clinic's owner from the start (once, for ones opened before links existed).
  await sql`
    INSERT INTO doctor_partners (doctor_id, kind, name, phone, email, partner_id, status, linked_at)
    SELECT c.owner_id, p.kind, p.name, right(COALESCE(p.phone, ''), 10), u.email, p.user_id, 'linked', NOW()
    FROM partners p JOIN clinics c ON c.id = p.clinic_id JOIN users u ON u.id = p.user_id
    WHERE p.clinic_id IS NOT NULL AND c.owner_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM doctor_partners l WHERE l.doctor_id = c.owner_id AND l.partner_id = p.user_id AND l.status <> 'removed')`;
  // Orders a doctor sends for a patient (who may have no Vyasa account): source 'doctor', sent_by the doctor.
  await sql`ALTER TABLE partner_orders ALTER COLUMN account_id DROP NOT NULL`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'patient'`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS sent_by INTEGER`;
  // The patient's agreement to a doctor's send: when, and how (in the clinic / on a phone or video call). sent_by recorded it.
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS consent_how TEXT`;
  // One-tap login links (a doctor's invite to a pharmacy / lab): single use, expiring.
  await sql`
    CREATE TABLE IF NOT EXISTS login_links (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ
    )`;
  // How often a link was opened: it may be opened again for a short while after
  // the first time (from WhatsApp's own browser into the phone's real browser).
  await sql`ALTER TABLE login_links ADD COLUMN IF NOT EXISTS opens INTEGER NOT NULL DEFAULT 0`;
  // Accounts opened from such a link have no password of their own yet.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_set BOOLEAN DEFAULT true`;
  // Clinic staff working in the clinic's own pharmacy / lab: who opened it, and who did what there.
  await sql`ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS actor_id INTEGER`;
  await sql`ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS actor_name TEXT`;
  await sql`
    CREATE TABLE IF NOT EXISTS partner_activity (
      id SERIAL PRIMARY KEY,
      partner_id INTEGER NOT NULL,
      actor_id INTEGER,
      actor_name TEXT,
      what TEXT NOT NULL,
      at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS partner_activity_partner_idx ON partner_activity (partner_id, at DESC)`;
  // Home delivery / sample collection: the spot the patient pinned on a map.
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS delivery_lat DOUBLE PRECISION`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS delivery_lng DOUBLE PRECISION`;
  // One-time clean-up: a doctor's Rx pad cached on a shared device was saved into the accounts of
  // staff who signed in there next (their profile then showed the doctor's degrees, registration
  // number — and the pad kept the doctor's e-signature). Staff have no pad: remove those copies, and
  // the degree / registration copied from them into the staff profile. Their own entries stay.
  await sql`
    UPDATE users u SET degrees = NULL
    WHERE u.role NOT IN ('doctor', 'clinic_admin', 'clinic_manager', 'superadmin')
      AND COALESCE(u.degrees, '') <> ''
      AND u.degrees = (SELECT ps.degrees FROM pad_settings ps WHERE ps.user_id = u.id)`;
  await sql`
    UPDATE users u SET reg_number = NULL
    WHERE u.role NOT IN ('doctor', 'clinic_admin', 'clinic_manager', 'superadmin')
      AND COALESCE(u.reg_number, '') <> ''
      AND u.reg_number = (SELECT ps.reg_number FROM pad_settings ps WHERE ps.user_id = u.id)`;
  await sql`
    DELETE FROM pad_settings
    WHERE user_id IN (SELECT id FROM users WHERE role NOT IN ('doctor', 'clinic_admin', 'clinic_manager', 'superadmin'))`;
  // A booking a pharmacy / lab made for a patient with a doctor it works with.
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS booked_by_partner INTEGER`;
  // A prescription the patient uploaded (photo / PDF) instead of a Vyasa prescription: kept in private storage.
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS upload_key TEXT`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS upload_mime TEXT`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS upload_name TEXT`;
  await sql`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  // Popups the super admin writes for doctors, clinics, staff, shops, labs or patients.
  await sql`
    CREATE TABLE IF NOT EXISTS announcements (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      image_url TEXT,
      cta_label TEXT,
      cta_url TEXT,
      audience JSONB NOT NULL DEFAULT '[]'::jsonb,
      only_free BOOLEAN NOT NULL DEFAULT FALSE,
      repeat TEXT NOT NULL DEFAULT 'once',
      starts_on DATE,
      ends_on DATE,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS announcement_views (
      announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      closed_at TIMESTAMPTZ,
      clicked_at TIMESTAMPTZ,
      PRIMARY KEY (announcement_id, user_id)
    )
  `;
  // When the "add your clinic" reminder was emailed to a doctor (sent once).
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS clinic_nudge_at TIMESTAMPTZ`;
  // "Coming soon to your area": patients who asked to hear when a pharmacy / lab joins near them.
  await sql`
    CREATE TABLE IF NOT EXISTS service_waitlist (
      id SERIAL PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('pharmacy', 'lab')),
      city TEXT, pincode TEXT, lat DOUBLE PRECISION, lng DOUBLE PRECISION,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      notified_at TIMESTAMPTZ,
      UNIQUE (account_id, kind)
    )`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS group_id TEXT`;
  // For analytics: when the first price was sent, and when the patient confirmed.
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS quoted_at TIMESTAMPTZ`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS group_size INTEGER`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS quote_items JSONB`;
  // A lab's typed values with its report (one per test / parameter).
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS report_values JSONB`;
  // Ward supplies (gloves, strips, cannulas…) asked by nurses, issued by the hospital pharmacy, billed.
  await sql`
    CREATE TABLE IF NOT EXISTS ward_supplies (
      id SERIAL PRIMARY KEY,
      clinic_id TEXT NOT NULL,
      patient_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'requested',
      items JSONB NOT NULL DEFAULT '[]',
      issued_items JSONB,
      note TEXT,
      pharmacy_note TEXT,
      requested_by INTEGER,
      requested_by_name TEXT,
      issued_by INTEGER,
      issued_by_name TEXT,
      issued_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS ward_supplies_patient ON ward_supplies (patient_id)`;
  await sql`CREATE INDEX IF NOT EXISTS ward_supplies_clinic_status ON ward_supplies (clinic_id, status)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_orders_group ON partner_orders(group_id) WHERE group_id IS NOT NULL`;
  // A pharmacy's stock: medicines, their batches (expiry, quantity, prices)
  // and a log of every change, so the count on the shelf can be explained.
  await sql`
    CREATE TABLE IF NOT EXISTS partner_items (
      id TEXT PRIMARY KEY,
      partner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      brand TEXT, salt TEXT, form TEXT, strength TEXT, unit TEXT,
      barcode TEXT, hsn TEXT, gst_pct NUMERIC, mrp NUMERIC,
      rack TEXT, reorder_level INTEGER NOT NULL DEFAULT 0,
      archived BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_items_partner ON partner_items(partner_id)`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_items_barcode ON partner_items(partner_id, barcode) WHERE barcode IS NOT NULL AND barcode <> '' AND NOT archived`;
  await sql`
    CREATE TABLE IF NOT EXISTS partner_batches (
      id TEXT PRIMARY KEY,
      partner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL REFERENCES partner_items(id) ON DELETE CASCADE,
      batch_no TEXT NOT NULL,
      expiry DATE,
      qty INTEGER NOT NULL DEFAULT 0 CHECK (qty >= 0),
      purchase_price NUMERIC, mrp NUMERIC, supplier TEXT,
      received_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_batches_item ON partner_batches(item_id)`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_batches_no ON partner_batches(item_id, batch_no)`;
  await sql`
    CREATE TABLE IF NOT EXISTS partner_stock_moves (
      id BIGSERIAL PRIMARY KEY,
      partner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL, batch_id TEXT,
      change INTEGER NOT NULL,
      reason TEXT NOT NULL,          -- receive | adjust | order | expired | damaged | return
      ref TEXT, note TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_moves_item ON partner_stock_moves(item_id, created_at DESC)`;
  // Counter billing: a pharmacy's GST invoices for walk-in sales. Lines are a
  // snapshot (name, HSN, batch, expiry, rate, GST) — the bill never changes
  // when the stock list does. Stock is deducted (and restored on cancel) in
  // the same transaction as the bill.
  await sql`ALTER TABLE partners ADD COLUMN IF NOT EXISTS bill_settings JSONB NOT NULL DEFAULT '{}'`;
  // Hidden by the super admin from the public pages, patients' "near me" lists and doctors' search (a test shop, say).
  // Sign-in and existing links are untouched. Off for everyone until set.
  await sql`ALTER TABLE partners ADD COLUMN IF NOT EXISTS public_hidden BOOLEAN NOT NULL DEFAULT false`;
  await sql`
    CREATE TABLE IF NOT EXISTS partner_bills (
      id TEXT PRIMARY KEY,
      partner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      number TEXT NOT NULL,
      scheme TEXT NOT NULL DEFAULT 'regular',
      customer_name TEXT, customer_phone TEXT, doctor_name TEXT,
      lines JSONB NOT NULL DEFAULT '[]',
      gross NUMERIC NOT NULL DEFAULT 0, discount NUMERIC NOT NULL DEFAULT 0,
      taxable NUMERIC NOT NULL DEFAULT 0, cgst NUMERIC NOT NULL DEFAULT 0, sgst NUMERIC NOT NULL DEFAULT 0,
      round_off NUMERIC NOT NULL DEFAULT 0, total NUMERIC NOT NULL DEFAULT 0,
      payment_mode TEXT NOT NULL DEFAULT 'cash', received NUMERIC,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      voided_at TIMESTAMPTZ, void_reason TEXT,
      UNIQUE (partner_id, number)
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_bills_day ON partner_bills(partner_id, created_at DESC)`;
  // Repair (Dec 2026): the first counter bills were saved with a serialised query
  // as their number. Rebuild it from the prefix / FY / counter it carries.
  await sql`
    UPDATE partner_stock_moves m SET ref = (j.p->>0) || '/' || (j.p->>1) || '/' || LPAD(c.n::text, 5, '0')
    FROM (SELECT id, (ref::jsonb)->'parameterizedQuery'->'params' AS p FROM partner_stock_moves WHERE ref LIKE '{"parameterizedQuery"%') j
    JOIN mrn_counters c ON c.scope = j.p->>2
    WHERE m.id = j.id`;
  await sql`
    UPDATE partner_bills b SET number = (j.p->>0) || '/' || (j.p->>1) || '/' || LPAD(c.n::text, 5, '0')
    FROM (SELECT id, (number::jsonb)->'parameterizedQuery'->'params' AS p FROM partner_bills WHERE number LIKE '{"parameterizedQuery"%') j
    JOIN mrn_counters c ON c.scope = j.p->>2
    WHERE b.id = j.id`;
  // Purchasing: suppliers, and indents (purchase orders) sent to them and
  // received against — each received line becomes a stock batch.
  await sql`
    CREATE TABLE IF NOT EXISTS partner_suppliers (
      id TEXT PRIMARY KEY,
      partner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, phone TEXT, email TEXT, gstin TEXT, address TEXT, note TEXT,
      archived BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_suppliers_partner ON partner_suppliers(partner_id)`;
  await sql`
    CREATE TABLE IF NOT EXISTS partner_indents (
      id TEXT PRIMARY KEY,
      partner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      number TEXT NOT NULL,
      supplier_id TEXT REFERENCES partner_suppliers(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'partial', 'received', 'cancelled')),
      note TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(), sent_at TIMESTAMPTZ, received_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_indents_partner ON partner_indents(partner_id, created_at DESC)`;
  await sql`
    CREATE TABLE IF NOT EXISTS partner_indent_lines (
      id TEXT PRIMARY KEY,
      indent_id TEXT NOT NULL REFERENCES partner_indents(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL REFERENCES partner_items(id) ON DELETE CASCADE,
      name TEXT NOT NULL, unit TEXT,
      qty_ordered INTEGER NOT NULL CHECK (qty_ordered > 0),
      qty_received INTEGER NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
      position INTEGER NOT NULL DEFAULT 0
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_partner_indent_lines_indent ON partner_indent_lines(indent_id)`;
  // Bookings made from a patient account, and the clinic record they were tied to.
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS account_id INTEGER`;
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS profile_id TEXT`;
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS patient_record_id TEXT`;
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS appointment_id TEXT`;
  await sql`CREATE INDEX IF NOT EXISTS idx_booking_requests_account ON booking_requests(account_id)`;
  // Which clinic patient records belong to which patient account (and family member).
  // Only these records' prescriptions and reports are shown in the patient's app.
  await sql`
    CREATE TABLE IF NOT EXISTS patient_links (
      account_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      patient_id TEXT NOT NULL,
      profile_id TEXT,
      clinic_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (account_id, patient_id)
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_patient_links_profile ON patient_links(profile_id)`;
  // Live sharing is per hospital / clinic record: that clinic's doctors see this person's readings.
  await sql`ALTER TABLE patient_links ADD COLUMN IF NOT EXISTS share_readings BOOLEAN NOT NULL DEFAULT false`;
  // The patient chose whose record this is ("Whose record is this?"): never moved automatically again.
  await sql`ALTER TABLE patient_links ADD COLUMN IF NOT EXISTS moved_by_hand BOOLEAN NOT NULL DEFAULT false`;
  // Vyasa Health ID: one number per person (a family member is their own person) for the whole
  // platform, e.g. VY-4821-7730. Each hospital keeps its own MRN; the Health ID is how any doctor
  // finds the same person, so their records and shared reports follow them. Never changes.
  await sql`ALTER TABLE patient_profiles ADD COLUMN IF NOT EXISTS health_id TEXT`;
  await sql`
    CREATE OR REPLACE FUNCTION new_health_id() RETURNS text LANGUAGE plpgsql VOLATILE AS $$
    DECLARE hid text;
    BEGIN
      LOOP
        hid := 'VY-' || lpad(floor(random() * 10000)::int::text, 4, '0') || '-' || lpad(floor(random() * 10000)::int::text, 4, '0');
        EXIT WHEN NOT EXISTS (SELECT 1 FROM patient_profiles WHERE health_id = hid);
      END LOOP;
      RETURN hid;
    END $$`;
  {
    const missing = await sql`SELECT id FROM patient_profiles WHERE health_id IS NULL`;
    for (const r of missing) await sql`UPDATE patient_profiles SET health_id = new_health_id() WHERE id = ${r.id} AND health_id IS NULL`;
  }
  await sql`ALTER TABLE patient_profiles ALTER COLUMN health_id SET DEFAULT new_health_id()`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_patient_profiles_health_id ON patient_profiles(health_id)`;
  // A clinic record carries the Health ID of the person it is linked to, so every screen that
  // shows the MRN can show it too. Kept in step with patient_links by a trigger, whichever way
  // the link was made (booking, MRN card, login link, referral, Health ID).
  await sql`ALTER TABLE patients ADD COLUMN IF NOT EXISTS health_id TEXT`;
  await sql`
    CREATE OR REPLACE FUNCTION sync_patient_health_id() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE pid text;
    BEGIN
      FOREACH pid IN ARRAY (CASE TG_OP WHEN 'DELETE' THEN ARRAY[OLD.patient_id]
                                       WHEN 'UPDATE' THEN ARRAY[OLD.patient_id, NEW.patient_id]
                                       ELSE ARRAY[NEW.patient_id] END) LOOP
        UPDATE patients p SET health_id = (
          SELECT pp.health_id FROM patient_links pl JOIN patient_profiles pp ON pp.id = pl.profile_id
          WHERE pl.patient_id = pid ORDER BY pl.created_at ASC LIMIT 1), updated_at = NOW()
        WHERE p.id = pid AND p.health_id IS DISTINCT FROM (
          SELECT pp.health_id FROM patient_links pl JOIN patient_profiles pp ON pp.id = pl.profile_id
          WHERE pl.patient_id = pid ORDER BY pl.created_at ASC LIMIT 1);
      END LOOP;
      RETURN NULL;
    END $$`;
  await sql`DROP TRIGGER IF EXISTS trg_patient_links_health_id ON patient_links`;
  await sql`
    CREATE TRIGGER trg_patient_links_health_id AFTER INSERT OR DELETE OR UPDATE OF profile_id, patient_id ON patient_links
    FOR EACH ROW EXECUTE FUNCTION sync_patient_health_id()`;
  await sql`
    UPDATE patients p SET health_id = x.health_id
    FROM (SELECT DISTINCT ON (pl.patient_id) pl.patient_id, pp.health_id
          FROM patient_links pl JOIN patient_profiles pp ON pp.id = pl.profile_id
          ORDER BY pl.patient_id, pl.created_at ASC) x
    WHERE p.id = x.patient_id AND p.health_id IS DISTINCT FROM x.health_id`;
  await sql`CREATE INDEX IF NOT EXISTS idx_patients_health_id ON patients(health_id)`;
  // A referral's two records (the referring doctor's and the specialist's) are one person. When
  // either reaches a patient's account, the other goes to the same family member, so the
  // specialist's consultation shows in the patient's app whichever record they joined through
  // (MRN card, prescription link, booking, Health ID), and whenever they joined. A record that
  // already belongs to someone else's Health ID is left alone. When the patient moves a record to
  // another family member ("Whose record is this?"), its referral records go with it.
  await sql`
    CREATE OR REPLACE FUNCTION link_referral_records() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.profile_id IS NULL THEN RETURN NULL; END IF;
      IF TG_OP = 'INSERT' THEN
        INSERT INTO patient_links (account_id, patient_id, profile_id, clinic_id)
        SELECT DISTINCT NEW.account_id, p.id, NEW.profile_id, p.clinic_id
        FROM referrals r
        JOIN patients p ON p.id = CASE WHEN r.patient_id = NEW.patient_id THEN r.receiving_patient_id ELSE r.patient_id END
        WHERE r.status = 'accepted'
          AND (r.patient_id = NEW.patient_id OR r.receiving_patient_id = NEW.patient_id)
          AND p.id <> NEW.patient_id AND p.deleted_at IS NULL
          AND (p.health_id IS NULL OR p.health_id = (SELECT pp.health_id FROM patient_profiles pp WHERE pp.id = NEW.profile_id))
        ON CONFLICT DO NOTHING;
      ELSIF OLD.profile_id IS DISTINCT FROM NEW.profile_id THEN
        UPDATE patient_links pl SET profile_id = NEW.profile_id
        WHERE pl.account_id = NEW.account_id AND pl.profile_id IS NOT DISTINCT FROM OLD.profile_id AND NOT pl.moved_by_hand
          AND pl.patient_id IN (
            SELECT CASE WHEN r.patient_id = NEW.patient_id THEN r.receiving_patient_id ELSE r.patient_id END
            FROM referrals r
            WHERE r.status = 'accepted' AND (r.patient_id = NEW.patient_id OR r.receiving_patient_id = NEW.patient_id));
      END IF;
      RETURN NULL;
    END $$`;
  await sql`DROP TRIGGER IF EXISTS trg_patient_links_referrals ON patient_links`;
  await sql`
    CREATE TRIGGER trg_patient_links_referrals AFTER INSERT OR UPDATE OF profile_id ON patient_links
    FOR EACH ROW EXECUTE FUNCTION link_referral_records()`;
  // Referred patients who joined before this: their specialists' records join them now (the
  // trigger above carries it along a chain of referrals).
  await sql`
    INSERT INTO patient_links (account_id, patient_id, profile_id, clinic_id)
    SELECT DISTINCT ON (pl.account_id, p.id) pl.account_id, p.id, pl.profile_id, p.clinic_id
    FROM patient_links pl
    JOIN referrals r ON r.status = 'accepted' AND (r.patient_id = pl.patient_id OR r.receiving_patient_id = pl.patient_id)
    JOIN patients p ON p.id = CASE WHEN r.patient_id = pl.patient_id THEN r.receiving_patient_id ELSE r.patient_id END
    LEFT JOIN patient_profiles pp ON pp.id = pl.profile_id
    WHERE pl.profile_id IS NOT NULL AND p.id <> pl.patient_id AND p.deleted_at IS NULL
      AND (p.health_id IS NULL OR p.health_id = pp.health_id)
    ORDER BY pl.account_id, p.id, pl.created_at ASC
    ON CONFLICT DO NOTHING`;
  // The patient's health card: what they want on it (conditions, someone to call), and the QR.
  // The QR opens an emergency page (only what the card shows, plus current medicines if they
  // allow) — never the records. A new QR (new card_token) makes an old printed card stop working.
  await sql`ALTER TABLE patient_profiles ADD COLUMN IF NOT EXISTS conditions JSONB NOT NULL DEFAULT '[]'`;
  await sql`ALTER TABLE patient_profiles ADD COLUMN IF NOT EXISTS emergency_name TEXT`;
  await sql`ALTER TABLE patient_profiles ADD COLUMN IF NOT EXISTS emergency_phone TEXT`;
  await sql`ALTER TABLE patient_profiles ADD COLUMN IF NOT EXISTS card_token TEXT`;
  await sql`ALTER TABLE patient_profiles ADD COLUMN IF NOT EXISTS card_meds BOOLEAN NOT NULL DEFAULT true`;
  await sql`ALTER TABLE patient_profiles ADD COLUMN IF NOT EXISTS card_off BOOLEAN NOT NULL DEFAULT false`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_patient_profiles_card_token ON patient_profiles(card_token)`;
  // The full record, shared by the patient with someone for a time (1, 7 or 30 days); they can
  // cancel it and see how often it was opened.
  await sql`
    CREATE TABLE IF NOT EXISTS record_shares (
      token TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      profile_id TEXT NOT NULL,
      label TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      views INTEGER NOT NULL DEFAULT 0,
      last_viewed_at TIMESTAMPTZ
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_record_shares_profile ON record_shares(profile_id)`;
  // A patient asking nearby doctors of a speciality to see them in person.
  // The first doctor to accept gets the visit (a confirmed booking).
  await sql`
    CREATE TABLE IF NOT EXISTS care_requests (
      id BIGSERIAL PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      profile_id TEXT,
      patient_name TEXT NOT NULL,
      patient_age INTEGER,
      patient_sex TEXT,
      specialty TEXT NOT NULL DEFAULT '',
      complaint TEXT NOT NULL DEFAULT '',
      pref_date TEXT NOT NULL,
      time_window TEXT NOT NULL DEFAULT 'any',
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      city TEXT,
      pincode TEXT,
      radius_km NUMERIC,
      max_fee INTEGER,
      status TEXT NOT NULL DEFAULT 'open',
      accepted_by INTEGER,
      accepted_clinic_id TEXT,
      accepted_time TEXT,
      booking_id BIGINT,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_care_requests_account ON care_requests(account_id, created_at)`;
  // The doctors a request was sent to (and the nearest of their clinics).
  await sql`
    CREATE TABLE IF NOT EXISTS care_request_targets (
      request_id BIGINT NOT NULL REFERENCES care_requests(id) ON DELETE CASCADE,
      doctor_id INTEGER NOT NULL,
      clinic_id TEXT,
      distance_km NUMERIC,
      declined BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (request_id, doctor_id)
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_care_targets_doctor ON care_request_targets(doctor_id)`;
  // When the doctor's app first showed it — the patient sees "seen by N doctors".
  await sql`ALTER TABLE care_request_targets ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ`;
  // How the patient wants to be seen: at the clinic, by phone call or by video.
  await sql`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'clinic'`;
  await sql`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS meeting_link TEXT`;
  // A phone / video request made from one doctor's page goes to that doctor first.
  await sql`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS direct_doctor_id INTEGER`;
  // A clinic-visit request and the video/phone request the patient added "too":
  // the first doctor to accept either gets the patient; the other closes ('pair_accepted').
  await sql`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS pair_id INTEGER`;
  await sql`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS closed_note TEXT`;
  // Getting a request answered while the patient is away (lib/careFlow): the server widens the
  // search, adds phone / video doctors if the patient agreed (fallback_mode), reminds doctors and
  // tells the team when nobody has opened it.
  await sql`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS widened_at TIMESTAMPTZ`;
  await sql`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS widen_done BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS fallback_mode TEXT`;
  await sql`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS fallback_tried_at TIMESTAMPTZ`;
  await sql`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS team_alerted_at TIMESTAMPTZ`;
  await sql`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS patient_nudged_at TIMESTAMPTZ`;
  await sql`ALTER TABLE care_request_targets ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ`;
  await sql`ALTER TABLE care_request_targets ADD COLUMN IF NOT EXISTS reminders INTEGER NOT NULL DEFAULT 0`;
  await sql`CREATE INDEX IF NOT EXISTS idx_care_requests_open ON care_requests(created_at) WHERE status = 'open'`;
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS consultation_type TEXT DEFAULT 'offline'`;
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS meeting_link TEXT`;
  // A phone / video consult's private call room inside Vyasa (lib/calls).
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS call_room TEXT`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_call_room ON booking_requests(call_room) WHERE call_room IS NOT NULL`;
  // When the call connected, and how long it lasted (the doctor's "Consulted on call").
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS call_started_at TIMESTAMPTZ`;
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS call_secs INTEGER`;
  // A call in progress (connected, not ended): it stays open even if the prescription is written meanwhile.
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS call_live_at TIMESTAMPTZ`;
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS call_ended_at TIMESTAMPTZ`;
  // Who is in the call screen waiting (refreshed while they wait) — for the team's Live view.
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS call_doctor_seen_at TIMESTAMPTZ`;
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS call_patient_seen_at TIMESTAMPTZ`;
  // The schedule finds each appointment's Vyasa booking (and its call) by this.
  // How each side's call connected (directly / through the relay) or why it didn't — for the team.
  await sql`ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS call_diag JSONB`;
  await sql`CREATE INDEX IF NOT EXISTS idx_booking_appointment ON booking_requests(appointment_id) WHERE appointment_id IS NOT NULL`;
  // Doctors take phone / video requests unless they switch them off.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS remote_phone BOOLEAN DEFAULT true`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS remote_video BOOLEAN DEFAULT true`;
  // Paying for a phone / video consult: the doctor's UPI ID and fee; the
  // appointment tracks the request, the patient's "paid", the doctor's
  // confirmation. The prescription is released to the patient once paid.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS upi_id TEXT`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS tele_fee INTEGER`;
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS payment_status TEXT`;
  // Doctor takes payment before the visit ("advance"): the amount asked when the booking was confirmed.
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS pay_first_amount INTEGER`;
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS payment_ref TEXT`;
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS paid_reported_at TIMESTAMPTZ`;
  await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS payment_received_at TIMESTAMPTZ`;
  await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS appointment_id TEXT`;
  await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS held_for_payment BOOLEAN NOT NULL DEFAULT false`;
  await sql`CREATE INDEX IF NOT EXISTS idx_patients_mrn ON patients(mrn)`;

  // Per-doctor consultation layout: 'quick' (essentials only) or 'full'.
  // Kept on pad_settings so it follows the doctor across devices.
  await sql`ALTER TABLE pad_settings ADD COLUMN IF NOT EXISTS consult_layout TEXT NOT NULL DEFAULT 'full'`;
  // Prescription wording the doctor can change: the "Note:" lines at the bottom
  // and section headings. NULL means "use the app's defaults".
  // Multi-clinic organisations: which of the organisation's clinics each staff
  // member works at (a doctor can work at several).
  await sql`
    CREATE TABLE IF NOT EXISTS staff_clinics (
      user_id INTEGER NOT NULL,
      clinic_id TEXT NOT NULL,
      PRIMARY KEY (user_id, clinic_id)
    )
  `;
  // Every clinic whose patients a user may see. Patients are shared across all
  // clinics of an organisation. Used by all data queries, so the rule lives in
  // one place.
  await sql`
    CREATE OR REPLACE FUNCTION visible_clinics(uid integer) RETURNS SETOF text
    LANGUAGE sql STABLE AS $$
      SELECT id FROM clinics WHERE owner_id = uid
      UNION SELECT clinic_id FROM users WHERE id = uid AND clinic_id IS NOT NULL
      UNION SELECT c.id FROM users u
              JOIN organizations o ON o.id = u.org_id
              JOIN clinics c ON c.owner_id = o.owner_id
            WHERE u.id = uid
      UNION SELECT c.id FROM org_members m
              JOIN organizations o ON o.id = m.org_id
              JOIN clinics c ON c.owner_id = o.owner_id
            WHERE m.user_id = uid
      UNION SELECT clinic_id FROM staff_clinics WHERE user_id = uid
    $$
  `;
  // The clinics a doctor works at ("chambers"): clinics they own, their own
  // clinic, clinics of their organisation they are assigned to, and older
  // invite-based links. Drives the public profile, booking slots and checks.
  await sql`
    CREATE OR REPLACE FUNCTION doctor_clinics(uid integer) RETURNS SETOF text
    LANGUAGE sql STABLE AS $$
      SELECT id FROM clinics WHERE owner_id = uid
      UNION SELECT clinic_id FROM users WHERE id = uid AND clinic_id IS NOT NULL
      UNION SELECT clinic_id FROM staff_clinics WHERE user_id = uid
      UNION SELECT TRIM(x) FROM users, unnest(string_to_array(COALESCE(invited_clinic_ids, ''), ',')) AS x
            WHERE id = uid AND TRIM(x) <> ''
    $$
  `;
  // Doctors working in a clinic get a public profile like solo doctors.
  {
    const noSlugDocs = await sql`SELECT id, name FROM users WHERE role IN ('doctor', 'clinic_admin') AND profile_slug IS NULL AND approval_status = 'approved'`;
    for (const u of noSlugDocs) {
      const base = String(u.name).toLowerCase().replace(/^dr\.?\s+/i, '').replace(/[^a-z0-9\s]/g, '').trim().replace(/\s+/g, '-').slice(0, 80) || `doctor-${u.id}`;
      let slug = base, n = 2;
      while ((await sql`SELECT 1 FROM users WHERE profile_slug = ${slug}`).length) slug = `${base}-${n++}`;
      await sql`UPDATE users SET profile_slug = ${slug} WHERE id = ${u.id} AND profile_slug IS NULL`;
    }
  }

  // Nurse's work, shared across the clinic.
  await sql`
    CREATE TABLE IF NOT EXISTS nursing_notes (
      id TEXT PRIMARY KEY,
      patient_id TEXT NOT NULL,
      clinic_id TEXT NOT NULL,
      author_id INTEGER,
      author_name TEXT,
      type TEXT DEFAULT 'note',
      note TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_nursing_notes_patient ON nursing_notes(patient_id)`;
  await sql`
    CREATE TABLE IF NOT EXISTS mar_records (
      id TEXT PRIMARY KEY,
      patient_id TEXT NOT NULL,
      clinic_id TEXT NOT NULL,
      rx_id TEXT,
      drug TEXT NOT NULL,
      dose TEXT DEFAULT '',
      route TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'given',
      note TEXT DEFAULT '',
      given_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      given_by TEXT,
      given_by_id INTEGER
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_mar_patient ON mar_records(patient_id, given_at)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_mar_clinic ON mar_records(clinic_id, given_at)`;
  await sql`ALTER TABLE pad_settings ADD COLUMN IF NOT EXISTS note_lines JSONB`;
  await sql`ALTER TABLE pad_settings ADD COLUMN IF NOT EXISTS headings JSONB`;
  // Lab results with several values (CBC: Hb, TLC, platelets …), where the
  // report came from and the doctor's comment.
  // Consultation edits: who can edit and for how long is enforced in routes/visits.
  // Every earlier version is kept; addenda are dated notes added after the fact.
  await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`;
  await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS history JSONB NOT NULL DEFAULT '[]'`;
  await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS addenda JSONB NOT NULL DEFAULT '[]'`;
  // A visit saved twice by mistake is marked as a duplicate, never deleted:
  // it leaves the timeline and the patient's app but stays on record.
  await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ`;
  await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS voided_by INTEGER`;
  await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS voided_by_name TEXT`;
  await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS voided_reason TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS params JSONB`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS notes TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS lab_name TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS report_date TEXT`;
  // The lab's own work on a test: the sample, the values it is entering (seen
  // only by the lab) and when it approved them. On approval the values are
  // copied into params/result, which is what the doctor and patient see.
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS sample_id TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS collected_at TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS collected_by TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS processing_at TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS lab_values JSONB`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS lab_notes TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS released_at TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS released_by TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS report_no TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS bench_key TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS amended_at TEXT`;
  // Tests written in a consultation's Investigations box (panel 'Consultation')
  // wait as "Ordered" until the patient comes to the lab, or the doctor sends
  // them to the lab (sent_at: then they are to be collected).
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS visit_id TEXT`;
  await sql`ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS sent_at TEXT`;
  await sql`CREATE INDEX IF NOT EXISTS idx_labs_visit ON lab_orders(visit_id) WHERE visit_id IS NOT NULL`;
  // A lab's own settings: its report header (logo, pathologist…), printing on
  // its own pad, and the tests it runs with their parameters and normal ranges.
  // key: 'partner:<lab account id>' or 'clinic:<clinic id>' (a clinic lab tech
  // without a separate lab account).
  await sql`
    CREATE TABLE IF NOT EXISTS lab_benches (
      key TEXT PRIMARY KEY,
      settings JSONB NOT NULL DEFAULT '{}',
      formats JSONB NOT NULL DEFAULT '{}',
      report_seq INTEGER NOT NULL DEFAULT 0,
      sample_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  // The same work on a test order a patient or doctor sent to a lab on Vyasa.
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS lab_values JSONB`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS lab_notes TEXT`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS sample_id TEXT`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS collected_at TIMESTAMPTZ`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS processing_at TIMESTAMPTZ`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS released_by TEXT`;
  await sql`ALTER TABLE partner_orders ADD COLUMN IF NOT EXISTS report_no TEXT`;

  // A consult form a signed-out visitor filled and agreed to send, but didn't finish signing in for.
  // Kept 30 days so the team can send one "continue your request" email. form and phone are encrypted.
  await sql`
    CREATE TABLE IF NOT EXISTS consult_drafts (
      token TEXT PRIMARY KEY,
      form TEXT NOT NULL,
      email TEXT,
      has_phone BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      done_at TIMESTAMPTZ,
      reminded_at TIMESTAMPTZ
    )`;

  // ── Backfill: every practising user gets a tenant id ──────────────────────
  // Runs before the row-level backfill below, so rescued records are filed
  // under the clinic their owner ends up with rather than a placeholder.
  //   1. approved staff inherit the clinic of whoever invited them
  //   2. practice owners (solo doctors, clinic admins) get a clinic of their own
  //   3. anyone still unassigned gets a personal bucket, so no two users ever
  //      share the empty one again
  // Pending invitees stay in their own bucket until a clinic owner approves
  // them, at which point staff.approve carries their records across.
  const inherited = await sql`
    UPDATE users s SET clinic_id = o.clinic_id
    FROM users o
    WHERE (s.clinic_id IS NULL OR s.clinic_id = '')
      AND s.invited_by_user_id = o.id
      AND o.clinic_id IS NOT NULL AND o.clinic_id <> ''
      AND s.approval_status = 'approved'
    RETURNING s.id
  `;
  await sql`
    INSERT INTO clinics (id, owner_id, name, address, fee, max_patients)
    SELECT 'clinic_' || u.id, u.id, concat(u.name, ' Clinic'), '', 200, 30
    FROM users u
    WHERE (u.clinic_id IS NULL OR u.clinic_id = '')
      AND u.role IN ('clinic_admin', 'doctor')
      AND u.invited_by_user_id IS NULL
    ON CONFLICT DO NOTHING
  `;
  const owners = await sql`
    UPDATE users SET clinic_id = 'clinic_' || id
    WHERE (clinic_id IS NULL OR clinic_id = '')
      AND role IN ('clinic_admin', 'doctor')
      AND invited_by_user_id IS NULL
    RETURNING id
  `;
  const personal = await sql`
    UPDATE users SET clinic_id = 'solo_' || id
    WHERE (clinic_id IS NULL OR clinic_id = '')
      AND role <> 'patient'
    RETURNING id
  `;
  if (inherited.length || owners.length || personal.length) {
    console.log(`   \u21b3 assigned tenant ids: ${inherited.length} inherited, ` +
      `${owners.length} practice owner(s), ${personal.length} personal bucket(s)`);
  }

  // ── Backfill: rescue rows stranded on an empty clinic_id ───────────────────
  // A user with no clinic of their own carried clinicId '' in their JWT, so
  // their records were written with clinic_id = '' — and every such user's
  // queries then matched every other one's rows. requireAuth now substitutes a
  // per-user 'solo_<id>' bucket, which would leave these older rows orphaned,
  // so re-home each one to its owning doctor using that same scheme.
  // Idempotent: once a row has a real clinic_id it is never touched again.
  const strandedPatients = await sql`
    UPDATE patients p
    SET clinic_id = COALESCE(NULLIF(u.clinic_id, ''), 'solo_' || u.id)
    FROM users u
    WHERE p.attending_doctor_id = u.id
      AND (p.clinic_id IS NULL OR p.clinic_id = '')
    RETURNING p.id
  `;
  const strandedRx = await sql`
    UPDATE prescriptions r
    SET clinic_id = COALESCE(NULLIF(u.clinic_id, ''), 'solo_' || u.id)
    FROM users u
    WHERE r.doctor_id = u.id
      AND (r.clinic_id IS NULL OR r.clinic_id = '')
    RETURNING r.id
  `;
  const strandedVisits = await sql`
    UPDATE visits v
    SET clinic_id = COALESCE(NULLIF(u.clinic_id, ''), 'solo_' || u.id)
    FROM users u
    WHERE v.doctor_id = u.id
      AND (v.clinic_id IS NULL OR v.clinic_id = '')
    RETURNING v.id
  `;
  const strandedLabs = await sql`
    UPDATE lab_orders l
    SET clinic_id = COALESCE(NULLIF(u.clinic_id, ''), 'solo_' || u.id)
    FROM users u
    WHERE l.doctor_id = u.id
      AND (l.clinic_id IS NULL OR l.clinic_id = '')
    RETURNING l.id
  `;
  const stranded = strandedPatients.length + strandedRx.length + strandedVisits.length + strandedLabs.length;
  if (stranded > 0) {
    console.log(`   ↳ re-homed ${stranded} row(s) off empty clinic_id ` +
      `(patients ${strandedPatients.length}, rx ${strandedRx.length}, visits ${strandedVisits.length}, labs ${strandedLabs.length})`);
  }

  // ── Backfill: recover rows whose doctor_id was never recorded ─────────────
  // Visits and prescriptions saved by older builds sometimes stored only
  // doctor_name, leaving doctor_id NULL. The read queries match on doctor_id,
  // so those rows stayed invisible to the very doctor who wrote them even
  // though the admin view (which also matches on name) counted them.
  // Attribute them by name, but only where exactly one user bears that name,
  // so an ambiguous name is left alone rather than handed to the wrong doctor.
  // A leading "Dr." is ignored on both sides. Idempotent: once doctor_id is
  // set the row no longer qualifies.
  const namedVisits = await sql`
    UPDATE visits v SET doctor_id = u.id
    FROM users u
    WHERE v.doctor_id IS NULL
      AND v.doctor_name IS NOT NULL
      AND regexp_replace(lower(trim(v.doctor_name)), '^dr\\.?\\s+', '')
        = regexp_replace(lower(trim(u.name)),         '^dr\\.?\\s+', '')
      AND (
        SELECT COUNT(*) FROM users u2
        WHERE regexp_replace(lower(trim(u2.name)), '^dr\\.?\\s+', '')
            = regexp_replace(lower(trim(v.doctor_name)), '^dr\\.?\\s+', '')
      ) = 1
    RETURNING v.id
  `;
  const namedRx = await sql`
    UPDATE prescriptions r SET doctor_id = u.id
    FROM users u
    WHERE r.doctor_id IS NULL
      AND r.doctor_name IS NOT NULL
      AND regexp_replace(lower(trim(r.doctor_name)), '^dr\\.?\\s+', '')
        = regexp_replace(lower(trim(u.name)),         '^dr\\.?\\s+', '')
      AND (
        SELECT COUNT(*) FROM users u2
        WHERE regexp_replace(lower(trim(u2.name)), '^dr\\.?\\s+', '')
            = regexp_replace(lower(trim(r.doctor_name)), '^dr\\.?\\s+', '')
      ) = 1
    RETURNING r.id
  `;
  if (namedVisits.length || namedRx.length) {
    console.log(`   \u21b3 recovered owner for ${namedVisits.length} visit(s) and ${namedRx.length} prescription(s) via doctor_name`);
  }

  console.log('✅ DB migrations complete');
}

// Run as standalone: npx tsx src/db.ts
if (require.main === module) {
  runMigrations().catch(console.error).finally(() => process.exit());
}
