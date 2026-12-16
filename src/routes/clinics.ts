import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { resolveOrgId } from './org';

const router = Router();
router.use(requireAuth);

// ─── Get clinics for this user ────────────────────────────────────────────────

router.get('/', async (req: Request, res: Response) => {
  // Doctors and owners: the clinics they own. Staff (nurse, reception, billing, lab, pharmacy,
  // manager) own none — they get the clinics they work at, so beds, wards and prices show for them.
  const staff = !['doctor', 'clinic_admin', 'admin', 'super_admin'].includes(req.user!.role);
  const rows = staff
    ? await sql`SELECT * FROM clinics WHERE owner_id = ${req.user!.userId} OR id IN (SELECT visible_clinics(${req.user!.userId}::int)) ORDER BY created_at NULLS LAST`
    : await sql`SELECT * FROM clinics WHERE owner_id = ${req.user!.userId}`;
  res.json(rows.map(r => ({
    id: r.id, name: r.name, address: r.address, phone: r.phone,
    fee: Number(r.fee), maxPatients: r.max_patients, timings: r.timings,
    schedule: r.schedule, color: r.color,
    beds: r.beds ?? [],
    state: r.state ?? '', city: r.city ?? '', pincode: r.pincode ?? '',
    lat: r.lat != null ? Number(r.lat) : undefined,
    lng: r.lng != null ? Number(r.lng) : undefined,
  })));
});

// ─── Who may change a clinic ─────────────────────────────────────────────────
// Its owner; and a hospital's manager or admin for the hospital's own clinics
// (they are owned by the organisation's owner). Nobody else, whatever id they send.
async function orgOwnerFor(req: Request): Promise<number> {
  if (!['clinic_manager', 'admin'].includes(req.user!.role)) return 0;
  const orgId = await resolveOrgId(req.user!.userId);
  if (!orgId) return 0;
  const [o] = await sql`SELECT owner_id FROM organizations WHERE id = ${orgId}`;
  return Number(o?.owner_id) || 0;
}

// ─── Create clinic ────────────────────────────────────────────────────────────

router.post('/', async (req: Request, res: Response) => {
  const d = req.body;
  if (typeof d?.id !== 'string' || !d.id.trim() || typeof d?.name !== 'string') { res.status(400).json({ error: 'Clinic details are missing' }); return; }
  const me = req.user!.userId;
  const orgOwner = await orgOwnerFor(req);
  // An existing clinic is updated only by someone allowed to change it (see above).
  const [row] = await sql`
    INSERT INTO clinics (id, owner_id, name, address, phone, fee, max_patients, timings, schedule, color, beds,
                         state, city, pincode, lat, lng)
    VALUES (${d.id}, ${req.user!.userId}, ${d.name}, ${d.address ?? ''}, ${d.phone ?? ''},
            ${d.fee ?? 200}, ${d.maxPatients ?? 30}, ${d.timings ?? ''},
            ${JSON.stringify(d.schedule ?? [])}, ${d.color ?? '#0d9488'},
            ${JSON.stringify(d.beds ?? [])},
            ${d.state ?? ''}, ${d.city ?? ''}, ${d.pincode ?? ''},
            ${d.lat != null ? Number(d.lat) : null}, ${d.lng != null ? Number(d.lng) : null})
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name, address = EXCLUDED.address, phone = EXCLUDED.phone,
      fee = EXCLUDED.fee, max_patients = EXCLUDED.max_patients, timings = EXCLUDED.timings,
      schedule = EXCLUDED.schedule, color = EXCLUDED.color, beds = EXCLUDED.beds,
      state = EXCLUDED.state, city = EXCLUDED.city, pincode = EXCLUDED.pincode,
      lat = EXCLUDED.lat, lng = EXCLUDED.lng
    WHERE clinics.owner_id = ${me} OR (${orgOwner}::int > 0 AND clinics.owner_id = ${orgOwner}::int)
    RETURNING *
  `;
  if (!row) { res.status(403).json({ error: 'This clinic belongs to another account' }); return; }
  res.status(201).json(row);
});

// ─── Update clinic ────────────────────────────────────────────────────────────

router.patch('/:id', async (req: Request, res: Response) => {
  const d = req.body;
  const orgOwner = await orgOwnerFor(req);
  const [row] = await sql`
    UPDATE clinics SET
      name = COALESCE(${d.name ?? null}, name),
      address = COALESCE(${d.address ?? null}, address),
      phone = COALESCE(${d.phone ?? null}, phone),
      fee = COALESCE(${d.fee ?? null}, fee),
      max_patients = COALESCE(${d.maxPatients ?? null}, max_patients),
      timings = COALESCE(${d.timings ?? null}, timings),
      schedule = COALESCE(${d.schedule ? JSON.stringify(d.schedule) : null}::jsonb, schedule),
      color = COALESCE(${d.color ?? null}, color),
      beds = COALESCE(${d.beds != null ? JSON.stringify(d.beds) : null}::jsonb, beds)
    WHERE id = ${req.params.id}
      AND (owner_id = ${req.user!.userId} OR (${orgOwner}::int > 0 AND owner_id = ${orgOwner}::int))
    RETURNING *
  `;
  if (!row) { res.status(404).json({ error: 'Clinic not found' }); return; }
  res.json(row);
});

// ─── Delete clinic ────────────────────────────────────────────────────────────

router.delete('/:id', async (req: Request, res: Response) => {
  const doctorId = req.user!.userId;
  const clinicId = req.params.id;

  const [own] = await sql`SELECT id FROM clinics WHERE id = ${clinicId} AND owner_id = ${doctorId}`;
  if (!own) { res.status(404).json({ error: 'Clinic not found' }); return; }

  // Where this location's records go: the owner's main clinic, else their oldest other one.
  const [next] = await sql`
    SELECT c.id FROM clinics c
    WHERE c.owner_id = ${doctorId} AND c.id <> ${clinicId}
    ORDER BY (c.id = (SELECT clinic_id FROM users WHERE id = ${doctorId})) DESC, c.created_at ASC
    LIMIT 1
  `;
  // Patients and records registered at this location must stay visible:
  // move them to the remaining location instead of leaving them pointing at
  // a clinic that no longer exists (nobody's queries would match them).
  if (next) {
    for (const table of ['patients', 'visits', 'appointments', 'prescriptions', 'lab_orders', 'vitals', 'nursing_notes', 'mar_records', 'booking_requests']) {
      await sql(`UPDATE ${table} SET clinic_id = $1 WHERE clinic_id = $2`, [next.id, clinicId]).catch(() => {});
    }
    await sql`UPDATE users SET clinic_id = ${next.id} WHERE clinic_id = ${clinicId} AND id <> ${doctorId}`;
  }
  await sql`DELETE FROM clinics WHERE id = ${clinicId} AND owner_id = ${doctorId}`;

  // Update the doctor's own clinic_id pointer so the backfill migration
  // doesn't recreate the deleted clinic on backend restart
  await sql`
    UPDATE users SET clinic_id = ${next?.id ?? null}
    WHERE id = ${doctorId} AND clinic_id = ${clinicId}
  `;

  // Reassign all approved staff whose clinic_id pointed to the deleted clinic.
  // Also stamp invited_by_user_id so they remain visible even if reassigned to null.
  await sql`
    UPDATE users SET
      clinic_id = ${next?.id ?? null},
      invited_by_user_id = COALESCE(invited_by_user_id, ${doctorId})
    WHERE clinic_id = ${clinicId}
      AND role NOT IN ('clinic_admin', 'superadmin')
      AND approval_status = 'approved'
  `;

  // Reassign all patients whose clinic_id pointed to the deleted clinic
  await sql`
    UPDATE patients SET
      clinic_id = ${next?.id ?? null},
      attending_doctor_id = COALESCE(attending_doctor_id, ${doctorId})
    WHERE clinic_id = ${clinicId}
  `;

  res.status(204).end();
});

// ─── Get pad settings ─────────────────────────────────────────────────────────

// Only doctors (and the clinic's letterhead editors) have an Rx pad. Nurses, pharmacists, lab techs and
// other staff never do — a pad cached on a shared device must not land in, or show up on, their account.
const PAD_ROLES = ['doctor', 'clinic_admin', 'clinic_manager'];

router.get('/pad', async (req: Request, res: Response) => {
  if (!PAD_ROLES.includes(req.user!.role)) { res.json({}); return; }
  const [row] = await sql`SELECT * FROM pad_settings WHERE user_id = ${req.user!.userId}`;
  if (!row) {
    res.json({});
    return;
  }
  res.json({
    doctorName: row.doctor_name,
    degrees: row.degrees,
    specialty: row.specialty,
    regNumber: row.reg_number,
    address: row.address,
    phone: row.phone,
    email: row.email,
    timings: row.timings,
    clinicName: row.clinic_name,
    footerNote: row.footer_note,
    quote: row.quote,
    showQuote: row.show_quote,
    showTimings: row.show_timings,
    showEmail: row.show_email,
    theme: row.theme,
    customFields: row.custom_fields,
    eSignUrl: row.e_sign_url ?? '',
    consultLayout: row.consult_layout ?? 'full',
    noteLines: row.note_lines ?? undefined,
    headings: row.headings ?? undefined,
  });
});

// ─── Consultation layout preference ───────────────────────────────────────────
// Its own endpoint rather than part of PUT /pad: that PUT overwrites every
// column, so an older app version saving its pad settings would silently reset
// this preference on every save.
router.patch('/pad/consult-layout', async (req: Request, res: Response) => {
  const layout = req.body?.layout;
  if (layout !== 'quick' && layout !== 'full') {
    res.status(400).json({ error: "layout must be 'quick' or 'full'" });
    return;
  }
  await sql`
    INSERT INTO pad_settings (user_id, consult_layout, updated_at)
    VALUES (${req.user!.userId}, ${layout}, NOW())
    ON CONFLICT (user_id) DO UPDATE SET consult_layout = EXCLUDED.consult_layout, updated_at = NOW()
  `;
  res.json({ ok: true, consultLayout: layout });
});

// ─── Save pad settings ────────────────────────────────────────────────────────

router.put('/pad', async (req: Request, res: Response) => {
  if (!PAD_ROLES.includes(req.user!.role)) { res.status(403).json({ error: 'Only doctors have an Rx pad' }); return; }
  const d = req.body;
  const userId = req.user!.userId;
  // Only plain text, bounded, so a prescription cannot be bloated or broken.
  const noteLines = Array.isArray(d.noteLines)
    ? JSON.stringify(d.noteLines.filter((l: unknown) => typeof l === 'string').map((l: string) => l.slice(0, 300)).slice(0, 10))
    : null;
  const headings = d.headings && typeof d.headings === 'object'
    ? JSON.stringify(Object.fromEntries(Object.entries(d.headings as Record<string, unknown>)
        .filter(([k, v]) => /^[a-z]{2,12}$/.test(k) && typeof v === 'string').map(([k, v]) => [k, String(v).slice(0, 60)])))
    : null;
  await sql`
    INSERT INTO pad_settings (user_id, doctor_name, degrees, specialty, reg_number, address, phone, email,
      timings, clinic_name, footer_note, quote, show_quote, show_timings, show_email, theme, custom_fields, e_sign_url,
      note_lines, headings, updated_at)
    VALUES (${userId}, ${d.doctorName ?? ''}, ${d.degrees ?? ''}, ${d.specialty ?? ''},
            ${d.regNumber ?? ''}, ${d.address ?? ''}, ${d.phone ?? ''}, ${d.email ?? ''},
            ${d.timings ?? ''}, ${d.clinicName ?? ''}, ${d.footerNote ?? ''},
            ${d.quote ?? ''}, ${d.showQuote ?? false}, ${d.showTimings ?? true}, ${d.showEmail ?? true},
            ${d.theme ?? 'teal'}, ${JSON.stringify(d.customFields ?? [])}, ${d.eSignUrl ?? ''},
            ${noteLines}::jsonb, ${headings}::jsonb, NOW())
    ON CONFLICT (user_id) DO UPDATE SET
      doctor_name = EXCLUDED.doctor_name, degrees = EXCLUDED.degrees,
      specialty = EXCLUDED.specialty, reg_number = EXCLUDED.reg_number,
      address = EXCLUDED.address, phone = EXCLUDED.phone, email = EXCLUDED.email,
      timings = EXCLUDED.timings, clinic_name = EXCLUDED.clinic_name,
      footer_note = EXCLUDED.footer_note, quote = EXCLUDED.quote,
      show_quote = EXCLUDED.show_quote, show_timings = EXCLUDED.show_timings,
      show_email = EXCLUDED.show_email,
      theme = EXCLUDED.theme, custom_fields = EXCLUDED.custom_fields,
      e_sign_url = EXCLUDED.e_sign_url,
      -- An older app that does not send these keeps the doctor's saved wording.
      note_lines = COALESCE(EXCLUDED.note_lines, pad_settings.note_lines),
      headings = COALESCE(EXCLUDED.headings, pad_settings.headings),
      updated_at = NOW()
  `;
  res.json({ ok: true });
});

export default router;
