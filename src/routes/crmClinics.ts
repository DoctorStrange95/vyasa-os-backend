import { Router, Request, Response } from 'express';
import sql from '../db';
import { requireAuth, requireSuperAdmin } from '../middleware/auth';

// ─── CRM: Clinics ────────────────────────────────────────────────────────────
// Every clinic and hospital on Vyasa for the super admin: who runs it, its
// doctors and staff, how many patients it serves and how busy it is, its money
// and its own pharmacy / lab. Patient numbers are counts worked out inside the
// database — names and medical records stay with the clinic (DPDP).

const router = Router();
router.use(requireAuth);
router.use(requireSuperAdmin);

const STAFF = ['nurse', 'receptionist', 'pharmacist', 'labtech', 'billing', 'admin'];
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const dateAgo = (n: number) => new Date(Date.now() + 5.5 * 3_600_000 - n * 86_400_000).toISOString().slice(0, 10);

type Row = Record<string, any>;

/** How busy a clinic is, in words. */
function activity(visits30: number): { label: string; tone: 'high' | 'active' | 'starting' | 'quiet' } {
  if (visits30 >= 300) return { label: 'High volume', tone: 'high' };
  if (visits30 >= 60) return { label: 'Active', tone: 'active' };
  if (visits30 > 0) return { label: 'Starting', tone: 'starting' };
  return { label: 'Not active yet', tone: 'quiet' };
}

async function clinicRows(id: string | null) {
  const since = daysAgo(30).toISOString(), sinceDate = dateAgo(30);
  return sql`
    SELECT c.id, c.name, c.address, c.city, c.state, c.pincode, c.phone, c.fee, c.created_at, (c.lat IS NOT NULL) AS pinned,
           o.id AS org_id, o.name AS org_name, o.type AS org_type, o.gstin AS org_gstin, o.email AS org_email,
           ow.id AS owner_id, ow.name AS owner_name, ow.role AS owner_role, ow.phone AS owner_phone, ow.email AS owner_email,
           ow.approval_status AS owner_status, ow.last_seen_at AS owner_seen,
           COALESCE(ow.license_number, ow.reg_number) AS owner_reg, ow.medical_council AS owner_council,
           (SELECT COUNT(*)::int FROM users u WHERE u.clinic_id = c.id AND u.id <> c.owner_id AND u.approval_status = 'approved' AND u.role IN ('doctor', 'clinic_admin')) AS doctors,
           (SELECT COUNT(*)::int FROM users u WHERE u.clinic_id = c.id AND u.id <> c.owner_id AND u.approval_status = 'approved' AND u.role = ANY(${STAFF}::text[])) AS staff,
           (SELECT COUNT(*)::int FROM users u WHERE (u.clinic_id = c.id OR u.invited_by_user_id = c.owner_id) AND u.approval_status = 'pending'
              AND u.role NOT IN ('clinic_admin', 'clinic_manager', 'pharmacy', 'lab', 'patient', 'superadmin')) AS waiting,
           (SELECT COUNT(*)::int FROM users u WHERE u.clinic_id = c.id AND u.last_seen_at > NOW() - INTERVAL '10 minutes') AS online,
           (SELECT COUNT(*)::int FROM patients p WHERE p.clinic_id = c.id AND p.deleted_at IS NULL) AS patients,
           (SELECT COUNT(*)::int FROM patients p WHERE p.clinic_id = c.id AND p.deleted_at IS NULL AND p.created_at > ${since}) AS patients_30d,
           (SELECT COUNT(*)::int FROM visits v WHERE v.clinic_id = c.id) AS visits,
           (SELECT COUNT(*)::int FROM visits v WHERE v.clinic_id = c.id AND v.created_at > ${since}) AS visits_30d,
           (SELECT MAX(v.created_at) FROM visits v WHERE v.clinic_id = c.id) AS last_visit,
           (SELECT COUNT(*)::int FROM booking_requests b WHERE b.clinic_id = c.id AND b.created_at > ${since}) AS bookings_30d,
           (SELECT COUNT(*)::int FROM booking_requests b WHERE b.clinic_id = c.id AND b.status = 'pending') AS bookings_waiting,
           (SELECT COALESCE(SUM(a.amount_paid), 0)::int FROM appointments a WHERE a.clinic_id = c.id AND a.date >= ${sinceDate}) AS appt_paid_30d,
           (SELECT COALESCE(SUM(b.paid), 0)::int FROM bills b WHERE b.clinic_id = c.id AND b.created_at > ${since}) AS bills_paid_30d,
           (SELECT COALESCE(SUM(b.total - COALESCE(b.paid, 0)), 0)::int FROM bills b WHERE b.clinic_id = c.id AND b.status IN ('pending', 'partially-paid')) AS dues,
           (SELECT json_agg(json_build_object('id', p.user_id, 'kind', p.kind, 'name', p.name, 'status', pu.approval_status,
                     'orders30', (SELECT COUNT(*)::int FROM partner_orders po WHERE po.partner_id = p.user_id AND po.created_at > ${since}),
                     'sales30', (SELECT COALESCE(SUM(po.quote_total), 0)::int FROM partner_orders po WHERE po.partner_id = p.user_id AND po.completed_at > ${since})))
              FROM partners p JOIN users pu ON pu.id = p.user_id WHERE p.clinic_id = c.id) AS partners
    FROM clinics c
    LEFT JOIN users ow ON ow.id = c.owner_id
    LEFT JOIN organizations o ON o.owner_id = c.owner_id
    WHERE (${id}::text IS NULL OR c.id = ${id}::text) AND COALESCE(ow.approval_status, '') <> 'deleted'
      AND (COALESCE(c.address, '') <> '' OR ow.role = 'clinic_manager'
           OR EXISTS (SELECT 1 FROM users u WHERE u.clinic_id = c.id AND u.id <> c.owner_id))
    ORDER BY c.created_at DESC`;
}

const toApi = (r: Row) => {
  const visits30 = Number(r.visits_30d) || 0;
  return {
    id: String(r.id), name: r.name ?? 'Clinic', createdAt: r.created_at,
    kind: r.org_type === 'hospital' ? 'Hospital' : r.owner_role === 'clinic_manager' ? 'Clinic (managed)' : "Doctor's own clinic",
    address: [r.address, r.city, r.state, r.pincode].filter(Boolean).join(', '), city: r.city ?? '', pinned: !!r.pinned,
    phone: r.phone ?? '', fee: r.fee == null ? null : Number(r.fee),
    org: r.org_id ? { id: String(r.org_id), name: r.org_name ?? '', gstin: r.org_gstin ?? '', email: r.org_email ?? '' } : null,
    owner: r.owner_id ? {
      id: Number(r.owner_id), name: r.owner_name ?? '', role: r.owner_role ?? '', phone: r.owner_phone ?? '', email: r.owner_email ?? '',
      status: r.owner_status ?? '', lastSeen: r.owner_seen ?? null, reg: r.owner_reg ?? '', council: r.owner_council ?? '',
    } : null,
    team: { doctors: Number(r.doctors) || 0, staff: Number(r.staff) || 0, waiting: Number(r.waiting) || 0, online: Number(r.online) || 0 },
    patients: { total: Number(r.patients) || 0, new30: Number(r.patients_30d) || 0 },
    visits: { total: Number(r.visits) || 0, last30: visits30, last: r.last_visit ?? null },
    bookings: { last30: Number(r.bookings_30d) || 0, waiting: Number(r.bookings_waiting) || 0 },
    money: { collected30: (Number(r.appt_paid_30d) || 0) + (Number(r.bills_paid_30d) || 0), dues: Number(r.dues) || 0 },
    partners: (Array.isArray(r.partners) ? r.partners : []).map((p: Row) => ({
      id: Number(p.id), kind: p.kind, name: p.name ?? '', status: p.status ?? '', orders30: Number(p.orders30) || 0, sales30: Number(p.sales30) || 0,
    })),
    activity: activity(visits30),
  };
};

router.get('/', async (_req: Request, res: Response) => {
  try {
    res.json((await clinicRows(null)).map(toApi));
  } catch (e) { console.error('[crm clinics]', e); res.status(500).json({ error: 'Could not load clinics' }); }
});

/** One clinic: everything above, plus its people, six months of growth and its patient mix (counts only). */
router.get('/:id', async (req: Request, res: Response) => {
  const id = String(req.params.id);
  try {
    const [r] = await clinicRows(id);
    if (!r) { res.status(404).json({ error: 'Clinic not found' }); return; }
    const c = toApi(r);
    const people = await sql`
      SELECT u.id, u.name, u.role, u.approval_status, u.last_seen_at, u.phone, u.email, u.profile_slug, u.specialty,
             COALESCE(u.license_number, u.reg_number) AS reg
      FROM users u
      WHERE (u.clinic_id = ${id} OR u.id = ${c.owner?.id ?? 0}
             OR (u.approval_status = 'pending' AND u.invited_by_user_id = ${c.owner?.id ?? 0})
             OR (${c.org?.id ?? ''} <> '' AND u.id IN (SELECT m.user_id FROM org_members m WHERE m.org_id = ${c.org?.id ?? ''})))
        AND u.role NOT IN ('patient', 'pharmacy', 'lab', 'superadmin') AND u.approval_status <> 'rejected'
      ORDER BY CASE WHEN u.id = ${c.owner?.id ?? 0} THEN 0 WHEN u.role IN ('doctor', 'clinic_admin') THEN 1 ELSE 2 END, u.name`;
    const since = daysAgo(183).toISOString();
    const [visitsByMonth, patientsByMonth, mix, bookingMix] = await Promise.all([
      sql`SELECT to_char(date_trunc('month', created_at AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM') AS m, COUNT(*)::int AS n
          FROM visits WHERE clinic_id = ${id} AND created_at > ${since} GROUP BY 1 ORDER BY 1`,
      sql`SELECT to_char(date_trunc('month', created_at AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM') AS m, COUNT(*)::int AS n
          FROM patients WHERE clinic_id = ${id} AND deleted_at IS NULL AND created_at > ${since} GROUP BY 1 ORDER BY 1`,
      sql`SELECT CASE WHEN gender IN ('M', 'Male', 'male') THEN 'Male' WHEN gender IN ('F', 'Female', 'female') THEN 'Female' ELSE 'Other' END AS g,
                 CASE WHEN age IS NULL THEN 'Unknown' WHEN age < 13 THEN '0–12' WHEN age < 19 THEN '13–18' WHEN age < 41 THEN '19–40'
                      WHEN age < 61 THEN '41–60' ELSE '60+' END AS band, COUNT(*)::int AS n
          FROM patients WHERE clinic_id = ${id} AND deleted_at IS NULL GROUP BY 1, 2`,
      sql`SELECT status, COUNT(*)::int AS n FROM booking_requests WHERE clinic_id = ${id} AND created_at > ${daysAgo(30).toISOString()} GROUP BY 1`,
    ]);
    const months: string[] = [];
    for (let i = 5; i >= 0; i--) { const d = new Date(Date.now() + 5.5 * 3_600_000); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - i); months.push(d.toISOString().slice(0, 7)); }
    const pick = (rows: Row[], m: string) => Number(rows.find(x => x.m === m)?.n) || 0;
    const bands = ['0–12', '13–18', '19–40', '41–60', '60+', 'Unknown'];
    res.json({
      ...c,
      people: people.map(p => ({
        id: Number(p.id), name: p.name ?? '', role: p.role, status: p.approval_status, lastSeen: p.last_seen_at ?? null,
        phone: p.phone ?? '', email: p.email ?? '', specialty: p.specialty ?? '', reg: p.reg ?? '',
        publicUrl: p.profile_slug && ['doctor', 'clinic_admin'].includes(p.role) ? `https://vyasaa.com/dr/${p.profile_slug}` : '',
      })),
      trend: months.map(m => ({ month: m, visits: pick(visitsByMonth, m), newPatients: pick(patientsByMonth, m) })),
      mix: {
        gender: ['Female', 'Male', 'Other'].map(g => ({ label: g, n: mix.filter(x => x.g === g).reduce((a, x) => a + Number(x.n), 0) })),
        age: bands.map(b => ({ label: b, n: mix.filter(x => x.band === b).reduce((a, x) => a + Number(x.n), 0) })).filter(x => x.label !== 'Unknown' || x.n > 0),
      },
      bookingsByStatus: bookingMix.map(b => ({ status: String(b.status), n: Number(b.n) })),
    });
  } catch (e) { console.error('[crm clinic]', e); res.status(500).json({ error: 'Could not load the clinic' }); }
});

export default router;
