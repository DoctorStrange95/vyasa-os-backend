import { Router, Request, Response } from 'express';
import sql from '../db';
import { requireAuth, requireSuperAdmin, setBlocked } from '../middleware/auth';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { notifyUser } from '../lib/realtime';
import { sendPush } from '../lib/push';
import { sendMail, teamEmail } from '../lib/mailer';
import { issueLoginLink } from './doctorPartners';
import { addHospitalDoctor, checkHospitalDoctor, clearDoctorDetails, convertToHospital, createHospital, doctorDetailsOf, newTempPassword, SetupError } from '../lib/orgSetup';

// Super admin CRM: everyone on Vyasa in one list (patients, doctors, clinics,
// staff, pharmacies, labs), ready-made segments, each person's activity
// timeline, and the team's notes, tags and follow-ups.
//
// The list is computed in one query (activity per person) and filtered in code:
// it keeps every segment consistent with its count, and avoids building SQL
// from pieces (the Neon driver can't nest sql`` fragments).
// Clinical content (diagnoses, medicines) is never shown here — only activity.
const router = Router();
router.use(requireAuth);
router.use(requireSuperAdmin);

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const DAY = 86_400_000;

type RoleGroup = 'patient' | 'doctor' | 'staff' | 'pharmacy' | 'lab';
const roleGroup = (role: string): RoleGroup =>
  role === 'patient' ? 'patient' : role === 'pharmacy' ? 'pharmacy' : role === 'lab' ? 'lab'
  : role === 'doctor' || role === 'clinic_admin' ? 'doctor' : 'staff';

export interface Person {
  id: number; name: string; email: string; phone: string; role: string; group: RoleGroup; city: string; state: string; specialty: string;
  business: string; status: string; joinedAt: string; approvedAt: string | null; lastLogin: string | null; logins: number;
  stage: 'pending' | 'blocked' | 'new' | 'active' | 'loyal' | 'inactive';
  activity: number; activityLabel: string;
  flags: { booked: boolean; ordered: boolean; clinicReady: boolean; hasStock: boolean; hasPartnerOrders: boolean; recentDoctorBookings: boolean };
  tags: string[]; openFollowups: number; dueFollowups: number; notes: number;
  /** Who invited them (Invite & Recommend), and how many people they brought. */
  invitedBy: { id: number; name: string } | null; invited: number;
}

export async function loadPeople(): Promise<Person[]> {
  const rows = await sql`
    SELECT u.id, u.name, u.email, u.phone, u.role, u.city, u.state, u.specialty, u.approval_status, u.created_at, u.approved_at,
      ls.last_login, ls.logins, COALESCE(pa.name, og.name) AS business, pa.city AS business_city,
      (SELECT COUNT(*)::int FROM booking_requests b WHERE b.account_id = u.id)
        + (SELECT COUNT(*)::int FROM care_requests c WHERE c.account_id = u.id) AS patient_bookings,
      (SELECT COUNT(*)::int FROM partner_orders o WHERE o.account_id = u.id) AS patient_orders,
      (SELECT COUNT(*)::int FROM booking_requests b WHERE b.doctor_id = u.id) AS doctor_bookings,
      EXISTS (SELECT 1 FROM booking_requests b WHERE b.doctor_id = u.id AND b.created_at > NOW() - INTERVAL '30 days') AS doctor_recent_bookings,
      (SELECT COUNT(*)::int FROM visits v WHERE v.doctor_id = u.id AND v.voided_at IS NULL) AS doctor_visits,
      (SELECT COUNT(*)::int FROM partner_orders o WHERE o.partner_id = u.id) AS partner_orders,
      (SELECT COUNT(*)::int FROM partner_bills pb WHERE pb.partner_id = u.id AND pb.voided_at IS NULL) AS partner_bills,
      (SELECT COUNT(*)::int FROM partner_items pi WHERE pi.partner_id = u.id AND NOT pi.archived) AS partner_items,
      EXISTS (
        SELECT 1 FROM clinics c, jsonb_array_elements(CASE WHEN jsonb_typeof(c.schedule) = 'array' THEN c.schedule ELSE '[]'::jsonb END) d
        WHERE c.id IN (SELECT doctor_clinics(u.id)) AND (d->>'open')::boolean AND COALESCE(TRIM(c.address), '') <> ''
      ) AS clinic_ready,
      COALESCE((SELECT array_agg(t.tag ORDER BY t.tag) FROM crm_tags t WHERE t.user_id = u.id), '{}') AS tags,
      (SELECT COUNT(*)::int FROM crm_followups f WHERE f.user_id = u.id AND f.done_at IS NULL) AS open_followups,
      (SELECT COUNT(*)::int FROM crm_followups f WHERE f.user_id = u.id AND f.done_at IS NULL AND f.due_date <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date) AS due_followups,
      (SELECT COUNT(*)::int FROM crm_notes n WHERE n.user_id = u.id) AS notes,
      u.referred_by, (SELECT r.name FROM users r WHERE r.id = u.referred_by) AS referred_by_name,
      (SELECT COUNT(*)::int FROM users x WHERE x.referred_by = u.id) AS invited
    FROM users u
    LEFT JOIN LATERAL (SELECT MAX(l.logged_in_at) AS last_login, COUNT(*)::int AS logins FROM login_sessions l WHERE l.user_id = u.id) ls ON TRUE
    LEFT JOIN partners pa ON pa.user_id = u.id
    LEFT JOIN organizations og ON og.id = u.org_id
    WHERE u.role <> 'superadmin' AND u.approval_status <> 'deleted'`;
  const now = Date.now();
  return rows.map(r => {
    const group = roleGroup(r.role as string);
    const activity = group === 'patient' ? r.patient_bookings + r.patient_orders
      : group === 'doctor' ? r.doctor_bookings + r.doctor_visits
      : group === 'pharmacy' || group === 'lab' ? r.partner_orders + r.partner_bills : 0;
    const activityLabel = group === 'patient' ? `${r.patient_bookings} bookings · ${r.patient_orders} orders`
      : group === 'doctor' ? `${r.doctor_visits} consults · ${r.doctor_bookings} bookings`
      : group === 'pharmacy' ? `${r.partner_orders} orders · ${r.partner_bills} bills · ${r.partner_items} in stock list`
      : group === 'lab' ? `${r.partner_orders} bookings` : `${r.logins} sign-ins`;
    const joined = new Date(r.created_at).getTime();
    const last = r.last_login ? new Date(r.last_login).getTime() : null;
    const status = (r.approval_status as string) ?? '';
    const stage: Person['stage'] =
      status === 'pending' ? 'pending'
      : ['suspended', 'rejected', 'blocked'].includes(status) ? 'blocked'
      : (last == null ? now - joined > 7 * DAY : now - last > 30 * DAY) ? 'inactive'
      : now - joined <= 7 * DAY ? 'new'
      : activity >= 10 && last != null && now - last <= 14 * DAY ? 'loyal'
      : 'active';
    return {
      id: Number(r.id), name: r.name ?? '', email: r.email ?? '', phone: r.phone ?? '', role: r.role, group,
      city: r.city || r.business_city || '', state: r.state ?? '', specialty: r.specialty ?? '', business: r.business ?? '',
      status, joinedAt: r.created_at, approvedAt: r.approved_at ?? null, lastLogin: r.last_login ?? null, logins: Number(r.logins) || 0,
      stage, activity, activityLabel,
      flags: {
        booked: r.patient_bookings > 0, ordered: r.patient_orders > 0, clinicReady: !!r.clinic_ready, hasStock: r.partner_items > 0,
        hasPartnerOrders: r.partner_orders > 0, recentDoctorBookings: !!r.doctor_recent_bookings,
      },
      tags: (r.tags as string[]) ?? [], openFollowups: r.open_followups, dueFollowups: r.due_followups, notes: r.notes,
      invitedBy: r.referred_by ? { id: Number(r.referred_by), name: r.referred_by_name ?? '' } : null, invited: Number(r.invited) || 0,
    };
  });
}

// Ready-made segments: who they are, and who needs attention.
const SEGMENTS: { key: string; label: string; hint: string; test: (p: Person) => boolean }[] = [
  { key: 'all', label: 'Everyone', hint: '', test: () => true },
  { key: 'followups', label: 'Follow-ups due', hint: 'Your reminders due today or earlier', test: p => p.dueFollowups > 0 },
  { key: 'new7', label: 'Joined in the last 7 days', hint: '', test: p => Date.now() - new Date(p.joinedAt).getTime() <= 7 * DAY },
  { key: 'pending2', label: 'Waiting for approval > 2 days', hint: 'Approve or reject them', test: p => p.status === 'pending' && Date.now() - new Date(p.joinedAt).getTime() > 2 * DAY },
  { key: 'patients_no_booking', label: 'Patients who never booked', hint: 'Signed up but no booking or consult yet', test: p => p.group === 'patient' && !p.flags.booked },
  { key: 'patients_no_order', label: 'Patients who booked but never ordered', hint: 'Could use medicines / tests ordering', test: p => p.group === 'patient' && p.flags.booked && !p.flags.ordered },
  { key: 'doctors_no_clinic', label: 'Doctors without clinic hours', hint: 'Nearby patients can’t find or book them', test: p => p.group === 'doctor' && p.status === 'approved' && !p.flags.clinicReady },
  { key: 'doctors_no_bookings', label: 'Doctors with no bookings in 30 days', hint: '', test: p => p.group === 'doctor' && p.status === 'approved' && !p.flags.recentDoctorBookings },
  { key: 'partners_no_orders', label: 'Pharmacies & labs with no orders yet', hint: '', test: p => (p.group === 'pharmacy' || p.group === 'lab') && p.status === 'approved' && !p.flags.hasPartnerOrders },
  { key: 'pharmacy_no_stock', label: 'Pharmacies without a stock list', hint: 'Not using stock or billing yet', test: p => p.group === 'pharmacy' && p.status === 'approved' && !p.flags.hasStock },
  { key: 'never_logged_in', label: 'Never signed in after joining', hint: '', test: p => p.logins === 0 && p.status === 'approved' },
  { key: 'inactive30', label: 'Inactive for 30+ days', hint: 'No sign-in for a month', test: p => p.stage === 'inactive' },
  { key: 'loyal', label: 'Loyal users', hint: 'Active and using Vyasa a lot', test: p => p.stage === 'loyal' },
  { key: 'inviters', label: 'Brought people to Vyasa', hint: 'Someone joined from their invite — say thanks', test: p => p.invited > 0 },
  { key: 'invited', label: 'Joined from an invite', hint: '', test: p => p.invitedBy != null },
];

export function filterPeople(all: Person[], q: Record<string, unknown>) {
  const seg = SEGMENTS.find(s => s.key === str(q.segment, 40)) ?? SEGMENTS[0];
  const role = str(q.role, 20) as RoleGroup | '';
  const tag = str(q.tag, 40).toLowerCase();
  const city = str(q.city, 60).toLowerCase();
  const stage = str(q.stage, 20);
  const text = str(q.q, 80).toLowerCase();
  const digits = text.replace(/\D/g, '');
  let list = all.filter(p => seg.test(p)
    && (!role || p.group === role)
    && (!tag || p.tags.some(t => t.toLowerCase() === tag))
    && (!city || p.city.toLowerCase().includes(city))
    && (!stage || p.stage === stage)
    && (!text || [p.name, p.email, p.city, p.business, p.specialty].some(x => x.toLowerCase().includes(text))
        || (digits.length >= 4 && p.phone.replace(/\D/g, '').includes(digits))));
  const sort = str(q.sort, 20);
  const t = (d: string | null) => (d ? new Date(d).getTime() : 0);
  list = [...list].sort(
    sort === 'name' ? (a, b) => a.name.localeCompare(b.name)
    : sort === 'activity' ? (a, b) => b.activity - a.activity
    : sort === 'last_active' ? (a, b) => t(b.lastLogin) - t(a.lastLogin)
    : sort === 'invited' || (!sort && seg.key === 'inviters') ? (a, b) => b.invited - a.invited || t(b.joinedAt) - t(a.joinedAt)
    : (a, b) => t(b.joinedAt) - t(a.joinedAt));
  return list;
}

router.get('/people', async (req: Request, res: Response) => {
  try {
    const all = await loadPeople();
    const list = filterPeople(all, req.query as Record<string, unknown>);
    const page = Math.max(0, Number(req.query.page) || 0), size = 50;
    const tagCounts = new Map<string, number>();
    for (const p of all) for (const t of p.tags) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
    const groups: RoleGroup[] = ['patient', 'doctor', 'staff', 'pharmacy', 'lab'];
    res.json({
      total: list.length, page, pageSize: size,
      people: list.slice(page * size, page * size + size),
      segments: SEGMENTS.map(s => ({ key: s.key, label: s.label, hint: s.hint, count: all.filter(s.test).length })),
      roles: groups.map(g => ({ key: g, count: all.filter(p => p.group === g).length })),
      tags: [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).map(([tag, count]) => ({ tag, count })),
    });
  } catch (e) {
    console.error('[crm people]', e);
    res.status(500).json({ error: 'Could not load people' });
  }
});

/** The home of the CRM: each role at a glance, what needs attention, who joined lately. */
router.get('/overview', async (_req: Request, res: Response) => {
  try {
    const all = await loadPeople();
    const now = Date.now();
    const groups: RoleGroup[] = ['patient', 'doctor', 'staff', 'pharmacy', 'lab'];
    const roles = groups.map(g => {
      const ps = all.filter(p => p.group === g);
      return {
        key: g, total: ps.length,
        new7: ps.filter(p => now - new Date(p.joinedAt).getTime() <= 7 * DAY).length,
        active: ps.filter(p => p.stage === 'active' || p.stage === 'loyal' || p.stage === 'new').length,
        inactive: ps.filter(p => p.stage === 'inactive').length,
        pending: ps.filter(p => p.stage === 'pending').length,
      };
    });
    // Sign-ups per day, last 30 days (India time), all roles together and by role.
    const ist = (d: string | number) => new Date(new Date(d).getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
    const days: { day: string; total: number; byRole: Record<RoleGroup, number> }[] = [];
    for (let k = 29; k >= 0; k--) days.push({ day: ist(now - k * DAY), total: 0, byRole: { patient: 0, doctor: 0, staff: 0, pharmacy: 0, lab: 0 } });
    const idx = new Map(days.map((d, i) => [d.day, i]));
    for (const p of all) {
      const i = idx.get(ist(p.joinedAt));
      if (i != null) { days[i].total++; days[i].byRole[p.group]++; }
    }
    const stages: Record<string, number> = {};
    for (const p of all) stages[p.stage] = (stages[p.stage] ?? 0) + 1;
    res.json({
      total: all.length, roles, stages, signups: days,
      attention: SEGMENTS.filter(s => !['all', 'loyal', 'new7'].includes(s.key)).map(s => ({ key: s.key, label: s.label, hint: s.hint, count: all.filter(s.test).length })),
      latest: [...all].sort((a, b) => new Date(b.joinedAt).getTime() - new Date(a.joinedAt).getTime()).slice(0, 10),
      dueFollowups: all.reduce((n, p) => n + p.dueFollowups, 0),
    });
  } catch (e) {
    console.error('[crm overview]', e);
    res.status(500).json({ error: 'Could not load the overview' });
  }
});

/** The current list as a spreadsheet (CSV opens in Excel / Google Sheets). */
router.get('/people.csv', async (req: Request, res: Response) => {
  try {
    const list = filterPeople(await loadPeople(), req.query as Record<string, unknown>);
    const cell = (v: unknown) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const head = ['Name', 'Role', 'Business', 'Email', 'Phone', 'City', 'State', 'Stage', 'Status', 'Joined', 'Last sign-in', 'Sign-ins', 'Activity', 'Tags'];
    const lines = list.map(p => [p.name, p.role, p.business, p.email, p.phone, p.city, p.state, p.stage, p.status,
      p.joinedAt ? new Date(p.joinedAt).toISOString().slice(0, 10) : '', p.lastLogin ? new Date(p.lastLogin).toISOString().slice(0, 10) : '',
      p.logins, p.activityLabel, p.tags.join('; ')].map(cell).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="vyasa-people-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send('﻿' + [head.join(','), ...lines].join('\n'));
  } catch (e) {
    console.error('[crm csv]', e);
    res.status(500).json({ error: 'Could not export' });
  }
});

// ─── Everything a person filled in, for the CRM panel ────────────────────────
type Item = { label: string; value: string; warn?: boolean };
type Section = { title: string; items: Item[]; text?: string };
const yes = (b: unknown) => (b === true ? 'Yes' : b === false ? 'No' : '—');
const rupees = (n: unknown) => (n == null || n === '' ? '' : `₹${Number(n).toLocaleString('en-IN')}`);
const day = (d: unknown) => (d ? new Date(String(d)).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '');

async function profileFor(id: number, group: string) {
  const sections: Section[] = [];
  let clinics: Record<string, unknown>[] = [];
  let photoUrl = ''; let publicUrl = '';
  if (group === 'doctor' || group === 'staff') {
    const [u] = await sql`
      SELECT u.degrees, u.specialty, u.department, u.medical_council, u.license_number, u.reg_number, u.reg_state,
             u.years_experience, u.languages, u.education, u.services, u.awards, u.bio,
             u.consultation_fee, u.tele_fee, u.remote_phone, u.remote_video, u.accepting_patients,
             u.public_profile_enabled, u.show_in_directory, u.is_featured, u.profile_slug, u.profile_photo_url,
             u.video_meet_link, u.upi_id, u.payment_qr_url, u.advance_payment, u.advance_amount, u.gbp_url, u.show_reg_number,
             u.approval_status, u.approved_at, u.rejected_at, u.rejection_reason, u.consent_given_at,
             o.name AS org_name, o.type AS org_type, o.id AS org_id, u.role
      FROM users u LEFT JOIN organizations o ON o.id = u.org_id WHERE u.id = ${id}`;
    if (u && u.role === 'clinic_manager' && u.org_id) {
      // A hospital / clinic account: the hospital, its team — and any doctor details still waiting to move to a doctor.
      const [t] = await sql`
        SELECT COUNT(*) FILTER (WHERE x.role IN ('doctor', 'clinic_admin'))::int AS doctors, COUNT(*)::int AS team,
               (SELECT COUNT(*)::int FROM clinics c WHERE c.owner_id = ${id}) AS clinics
        FROM org_members m JOIN users x ON x.id = m.user_id WHERE m.org_id = ${u.org_id} AND x.id <> ${id} AND x.approval_status <> 'deleted'`;
      sections.push({ title: u.org_type === 'clinic' ? 'Clinic account' : 'Hospital account', items: [
        { label: 'Name', value: u.org_name ?? '' },
        { label: 'Doctors', value: String(t?.doctors ?? 0), warn: !t?.doctors },
        { label: 'Team (all roles)', value: String(t?.team ?? 0) },
        { label: 'Branches', value: String(t?.clinics ?? 0) },
      ] });
      const left = u.license_number || u.reg_number || u.degrees || u.specialty;
      if (left) sections.push({ title: 'Doctor details still on this login', items: [
        { label: 'Registration no.', value: u.license_number || u.reg_number || '' },
        { label: 'Degrees', value: u.degrees ?? '' },
        { label: 'Specialty', value: u.specialty ?? '' },
        { label: 'Next step', value: 'Use “Move to a doctor” to list them as a doctor of this hospital', warn: true },
      ] });
    } else if (u) {
      const isDoc = group === 'doctor';
      photoUrl = u.profile_photo_url ?? '';
      publicUrl = u.profile_slug ? `https://vyasaa.com/dr/${u.profile_slug}` : '';
      sections.push({ title: 'Registration', items: [
        { label: 'Medical council', value: u.medical_council ?? '', warn: isDoc },
        { label: 'Registration no.', value: u.license_number || u.reg_number || '', warn: isDoc },
        { label: 'State of registration', value: u.reg_state ?? '', warn: isDoc },
        { label: 'Approval', value: `${({ pending: 'Waiting', approved: 'Approved', rejected: 'Rejected', suspended: 'Blocked' } as Record<string, string>)[String(u.approval_status)] ?? String(u.approval_status ?? '')}${u.approved_at ? ` · ${day(u.approved_at)}` : u.rejected_at ? ` · ${day(u.rejected_at)}` : ''}` },
        ...(u.rejection_reason && u.approval_status === 'rejected' ? [{ label: 'Rejection reason', value: u.rejection_reason }] : []),
        { label: 'Agreed to terms', value: day(u.consent_given_at) || 'Not yet' },
      ] });
      sections.push({ title: 'Qualifications', items: [
        { label: 'Degrees', value: u.degrees ?? '', warn: isDoc },
        { label: 'Specialty', value: u.specialty ?? '' },
        ...(u.department ? [{ label: 'Department', value: u.department }] : []),
        { label: 'Experience', value: u.years_experience ? `${u.years_experience} years` : '' },
        { label: 'Languages', value: u.languages ?? '' },
        ...(u.org_name ? [{ label: 'Hospital / organisation', value: u.org_name }] : []),
      ], text: [u.education && `Education: ${u.education}`, u.services && `Services: ${u.services}`, u.awards && `Awards: ${u.awards}`].filter(Boolean).join('\n') || undefined });
      if (isDoc) {
        sections.push({ title: 'Consultations', items: [
          { label: 'Accepting patients', value: yes(u.accepting_patients !== false) },
          { label: 'Clinic fee', value: rupees(u.consultation_fee) },
          { label: 'Phone consults', value: yes(!!u.remote_phone) },
          { label: 'Video consults', value: yes(!!u.remote_video) },
          { label: 'Phone / video fee', value: rupees(u.tele_fee) },
          { label: 'Video room link', value: u.video_meet_link ? 'Set' : 'Not set' },
          { label: 'Payment (UPI / QR)', value: u.upi_id || u.payment_qr_url ? 'Set' : 'Not set' },
          { label: 'Advance payment', value: u.advance_payment ? `Yes${u.advance_amount ? ` · ${rupees(u.advance_amount)}` : ''}` : 'No' },
        ] });
        sections.push({ title: 'Public profile', items: [
          { label: 'Public page', value: u.public_profile_enabled === false ? 'Off' : u.profile_slug ? 'On' : 'Not created' },
          { label: 'In doctor directory', value: yes(!!u.show_in_directory) },
          { label: 'Featured', value: yes(!!u.is_featured) },
          { label: 'Shows registration no.', value: yes(!!u.show_reg_number) },
          { label: 'Profile photo', value: u.profile_photo_url ? 'Added' : 'None' },
          { label: 'Google business page', value: u.gbp_url ? 'Linked' : '—' },
        ], text: u.bio ? `About: ${u.bio}` : undefined });
      }
    }
    const own = await sql`
      SELECT p.user_id, p.kind, p.name, c.name AS clinic_name, pu.approval_status
      FROM partners p JOIN users pu ON pu.id = p.user_id JOIN clinics c ON c.id = p.clinic_id
      WHERE p.clinic_id IN (SELECT doctor_clinics(${id}::int)) ORDER BY c.name, p.kind`;
    if (own.length) sections.push({ title: 'Clinic pharmacy & lab', items: own.map(o => ({
      label: `${o.kind === 'lab' ? 'Lab' : 'Pharmacy'} · ${o.clinic_name ?? ''}`,
      value: `${o.name ?? ''} (#${o.user_id}) · ${({ pending: 'Waiting for licence check', approved: 'Approved', rejected: 'Rejected', suspended: 'Blocked' } as Record<string, string>)[String(o.approval_status)] ?? String(o.approval_status ?? '')}`,
    })) });
    clinics = (await sql`
      SELECT id, name, address, city, state, pincode, phone, fee, schedule, (lat IS NOT NULL) AS pinned, public_enabled
      FROM clinics WHERE id IN (SELECT doctor_clinics(${id}::int)) ORDER BY created_at ASC`).map(c => ({
      id: c.id, name: c.name ?? '', address: c.address ?? '', place: [c.city, c.state, c.pincode].filter(Boolean).join(', '),
      phone: c.phone ?? '', fee: c.fee == null ? null : Number(c.fee), pinned: !!c.pinned, public: c.public_enabled !== false,
      schedule: Array.isArray(c.schedule) ? c.schedule : [],
    }));
  } else if (group === 'pharmacy' || group === 'lab') {
    const [p] = await sql`
      SELECT p.kind, p.name, p.contact_name, p.licence_no, p.nabl_no, p.gstin, p.phone, p.address, p.city, p.state, p.pincode, p.hours, p.home_service,
             (p.lat IS NOT NULL) AS pinned, p.clinic_id, c.name AS clinic_name,
             o.id AS owner_id, o.name AS owner_name, o.approval_status AS owner_status, COALESCE(o.license_number, o.reg_number) AS owner_reg, o.medical_council AS owner_council,
             a.name AS added_by_name, a.role AS added_by_role,
             EXISTS (SELECT 1 FROM doctor_documents d WHERE d.user_id = p.user_id AND d.kind = 'registration') AS has_licence_file
      FROM partners p LEFT JOIN clinics c ON c.id = p.clinic_id LEFT JOIN users o ON o.id = c.owner_id LEFT JOIN users a ON a.id = p.added_by
      WHERE p.user_id = ${id}`;
    if (p) sections.push({ title: p.kind === 'lab' ? 'Lab' : 'Pharmacy', items: [
      { label: 'Business name', value: p.name ?? '' },
      { label: 'Contact person', value: p.contact_name ?? '' },
      { label: p.kind === 'lab' ? 'Lab licence / registration' : 'Drug licence no.', value: p.licence_no ?? '', warn: true },
      ...(p.kind === 'lab' ? [{ label: 'NABL no.', value: p.nabl_no ?? '' }] : []),
      { label: 'GSTIN', value: p.gstin ?? '' },
      { label: 'Shop phone', value: p.phone ?? '' },
      { label: 'Address', value: [p.address, p.city, p.state, p.pincode].filter(Boolean).join(', '), warn: true },
      { label: 'Map pin', value: p.pinned ? 'Set' : 'Not set' },
      { label: 'Hours', value: p.hours ?? '' },
      { label: p.kind === 'lab' ? 'Home sample collection' : 'Home delivery', value: yes(!!p.home_service) },
    ] });
    if (p?.clinic_id) sections.push({ title: 'Belongs to a clinic', items: [
      { label: 'Clinic', value: p.clinic_name ?? '' },
      { label: 'Clinic owner', value: p.owner_id ? `${p.owner_name ?? ''} (#${p.owner_id})` : '—', warn: true },
      { label: "Owner's registration", value: [p.owner_reg, p.owner_council].filter(Boolean).join(' · '), warn: true },
      { label: "Owner's approval", value: ({ pending: 'Waiting', approved: 'Approved', rejected: 'Rejected', suspended: 'Blocked' } as Record<string, string>)[String(p.owner_status)] ?? String(p.owner_status ?? '') },
      { label: 'Added by', value: p.added_by_name ? `${p.added_by_name} (${String(p.added_by_role ?? '').replace('_', ' ')})` : '—' },
      { label: 'Licence document', value: p.has_licence_file ? 'Uploaded — open it from Approvals' : 'Not uploaded', warn: true },
    ] });
  }
  return { sections, clinics, photoUrl, publicUrl };
}

// ─── Correct someone's details (as per their certificate) ────────────────────
// The super admin fixes what was typed wrongly. Every change is kept as a CRM
// note (old → new), and the person is told what changed and why.
type EditField = { key: string; label: string; max: number; kind?: 'int' };
const PERSON_FIELDS: EditField[] = [
  { key: 'name', label: 'Name', max: 120 },
  { key: 'email', label: 'Login email', max: 160 },
  { key: 'phone', label: 'Phone', max: 20 },
  { key: 'city', label: 'City', max: 80 },
  { key: 'state', label: 'State', max: 80 },
];
const DOCTOR_FIELDS: EditField[] = [
  { key: 'medical_council', label: 'Medical council', max: 120 },
  { key: 'license_number', label: 'Registration no.', max: 40 },
  { key: 'reg_state', label: 'State of registration', max: 80 },
  { key: 'degrees', label: 'Degrees', max: 200 },
  { key: 'specialty', label: 'Specialty', max: 120 },
  { key: 'years_experience', label: 'Experience (years)', max: 3, kind: 'int' },
  { key: 'languages', label: 'Languages', max: 200 },
];
const PARTNER_FIELDS: EditField[] = [
  { key: 'name', label: 'Business name', max: 120 },
  { key: 'contact_name', label: 'Contact person', max: 120 },
  { key: 'licence_no', label: 'Licence no.', max: 60 },
  { key: 'nabl_no', label: 'NABL no.', max: 60 },
  { key: 'gstin', label: 'GSTIN', max: 20 },
  { key: 'phone', label: 'Shop phone', max: 20 },
  { key: 'address', label: 'Address', max: 300 },
  { key: 'city', label: 'City', max: 80 },
  { key: 'state', label: 'State', max: 80 },
  { key: 'pincode', label: 'Pincode', max: 10 },
];
const fieldsFor = (group: RoleGroup) =>
  group === 'pharmacy' || group === 'lab' ? PARTNER_FIELDS
  : group === 'doctor' ? [...PERSON_FIELDS, ...DOCTOR_FIELDS]
  : group === 'staff' ? [...PERSON_FIELDS, ...DOCTOR_FIELDS.filter(f => ['degrees', 'specialty'].includes(f.key))]
  : [];
const asText = (v: unknown) => (v == null ? '' : String(v));

async function editableOf(id: number) {
  const [u] = await sql`
    SELECT u.id, u.role, u.name, u.email, u.phone, u.city, u.state, u.medical_council, u.license_number, u.reg_number, u.reg_state,
           u.degrees, u.specialty, u.years_experience, u.languages, u.org_id, o.name AS org_name
    FROM users u LEFT JOIN organizations o ON o.id = u.org_id WHERE u.id = ${id} AND u.approval_status <> 'deleted'`;
  if (!u || u.role === 'superadmin') return null;
  const group = roleGroup(String(u.role));
  // A hospital / clinic account: its login details and the hospital's name — no doctor fields.
  if (u.role === 'clinic_manager' && u.org_id) {
    const fields: EditField[] = [...PERSON_FIELDS, { key: 'org_name', label: 'Hospital / clinic name', max: 120 }];
    const values = Object.fromEntries(fields.map(f => [f.key, asText(u[f.key])]));
    return { u, group, fields, values, clinicId: '' };
  }
  const fields = fieldsFor(group);
  if (!fields.length) return null;
  let values: Record<string, string> = {};
  if (group === 'pharmacy' || group === 'lab') {
    const [p] = await sql`SELECT name, contact_name, licence_no, nabl_no, gstin, phone, address, city, state, pincode, kind FROM partners WHERE user_id = ${id}`;
    if (!p) return null;
    for (const f of fields) values[f.key] = asText(p[f.key]);
    return { u, group, fields: p.kind === 'lab' ? fields : fields.filter(f => f.key !== 'nabl_no'), values, clinicId: '' };
  }
  values = Object.fromEntries(fields.map(f => [f.key, f.key === 'license_number' ? asText(u.license_number || u.reg_number) : asText(u[f.key])]));
  // A doctor's own (main) clinic: its name is what patients see, e.g. when a hospital signed up as a doctor.
  let clinicId = '';
  if (group === 'doctor') {
    const [c] = await sql`
      SELECT c.id, c.name FROM clinics c JOIN users u ON u.id = c.owner_id
      WHERE c.owner_id = ${id} ORDER BY (c.id = u.clinic_id) DESC, c.created_at ASC LIMIT 1`;
    if (c) { clinicId = String(c.id); values.clinic_name = asText(c.name); }
  }
  const all = clinicId ? [...fields, { key: 'clinic_name', label: 'Clinic / hospital name', max: 120 }] : fields;
  return { u, group, fields: all, values, clinicId };
}

router.get('/people/:id/details', async (req: Request, res: Response) => {
  try {
    const e = await editableOf(Number(req.params.id));
    if (!e) { res.status(404).json({ error: 'These details can’t be edited here' }); return; }
    res.json({ group: e.group, fields: e.fields.map(f => ({ key: f.key, label: f.label, max: f.max, kind: f.kind ?? 'text' })), values: e.values });
  } catch (err) { console.error('[crm details]', err); res.status(500).json({ error: 'Could not load details' }); }
});

router.patch('/people/:id/details', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const reason = str(req.body?.reason, 200) || 'as per your registration certificate';
  const tell = req.body?.notify !== false;
  try {
    const e = await editableOf(id);
    if (!e) { res.status(404).json({ error: 'These details can’t be edited here' }); return; }
    const incoming = (req.body?.values ?? {}) as Record<string, unknown>;
    const next = { ...e.values };
    const changes: { label: string; from: string; to: string }[] = [];
    for (const f of e.fields) {
      if (!(f.key in incoming)) continue;
      let v = typeof incoming[f.key] === 'string' ? (incoming[f.key] as string).trim().slice(0, f.max) : '';
      if (f.kind === 'int' && v && !/^\d{1,2}$/.test(v)) { res.status(400).json({ error: `${f.label}: enter a number of years` }); return; }
      if ((f.key === 'name' || f.key === 'clinic_name' || f.key === 'org_name') && v.length < 2) { res.status(400).json({ error: `${f.label} can’t be empty` }); return; }
      if (f.key === 'pincode' && v && !/^\d{6}$/.test(v)) { res.status(400).json({ error: 'Pincode must be 6 digits' }); return; }
      if (f.key === 'phone') v = v.replace(/[^\d+]/g, '');
      if (f.key === 'email') {
        v = v.toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { res.status(400).json({ error: 'Enter a valid login email' }); return; }
        if (v !== next.email) {
          const [taken] = await sql`SELECT id FROM users WHERE LOWER(email) = ${v} AND id <> ${id}`;
          if (taken) { res.status(409).json({ error: 'That email is already used by another Vyasa account' }); return; }
        }
      }
      if (v !== next[f.key]) { changes.push({ label: f.label, from: next[f.key], to: v }); next[f.key] = v; }
    }
    if (!changes.length) { res.json({ ok: true, changed: 0 }); return; }

    if (e.group === 'pharmacy' || e.group === 'lab') {
      await sql`
        UPDATE partners SET name = ${next.name}, contact_name = ${next.contact_name || null}, licence_no = ${next.licence_no || null},
          nabl_no = ${next.nabl_no || null}, gstin = ${next.gstin || null}, phone = ${next.phone || null}, address = ${next.address || null},
          city = ${next.city || null}, state = ${next.state || null}, pincode = ${next.pincode || null}
        WHERE user_id = ${id}`;
      await sql`UPDATE users SET name = ${next.name} WHERE id = ${id}`;
    } else {
      const years = next.years_experience ? Number(next.years_experience) : null;
      await sql`
        UPDATE users SET name = ${next.name}, email = ${next.email || e.u.email}, phone = ${next.phone || null}, city = ${next.city || null}, state = ${next.state || null},
          medical_council = ${next.medical_council ?? e.u.medical_council ?? null},
          license_number = ${next.license_number ?? e.u.license_number ?? null},
          reg_number = CASE WHEN COALESCE(reg_number, '') = '' THEN reg_number ELSE ${next.license_number ?? e.u.reg_number ?? null} END,
          reg_state = ${next.reg_state ?? e.u.reg_state ?? null},
          degrees = ${next.degrees ?? e.u.degrees ?? null}, specialty = ${next.specialty ?? e.u.specialty ?? null},
          years_experience = ${'years_experience' in next ? years : e.u.years_experience ?? null},
          languages = ${next.languages ?? e.u.languages ?? null}
        WHERE id = ${id}`;
      if (e.clinicId && changes.some(c => c.label === 'Clinic / hospital name')) {
        await sql`UPDATE clinics SET name = ${next.clinic_name} WHERE id = ${e.clinicId} AND owner_id = ${id}`;
      }
      if (e.u.org_id && 'org_name' in next && changes.some(c => c.label === 'Hospital / clinic name')) {
        await sql`UPDATE organizations SET name = ${next.org_name} WHERE id = ${e.u.org_id}`;
        await sql`UPDATE clinics SET name = ${next.org_name} WHERE owner_id = ${id} AND id = (SELECT clinic_id FROM users WHERE id = ${id})`;
      }
    }

    const lines = changes.map(c => `${c.label}: ${c.from || '(empty)'} → ${c.to || '(empty)'}`);
    await sql`INSERT INTO crm_notes (user_id, author_id, body) VALUES (${id}, ${req.user!.userId}, ${`Details corrected (${reason}):\n${lines.join('\n')}`})`;

    if (tell) {
      const title = 'Your profile details were updated';
      const what = changes.map(c => c.label).join(', ');
      const message = `The Vyasa team updated your ${what} ${reason}. If anything looks wrong, reply from Feedback or contact us.`;
      const link = e.group === 'pharmacy' || e.group === 'lab' ? '/partner/profile' : '/app/profile';
      await sql`
        INSERT INTO notifications (user_id, type, title, message, entity_type, entity_id, link)
        VALUES (${id}, 'campaign', ${title}, ${message}, 'crm', ${String(req.user!.userId)}, ${link})`;
      notifyUser(id, 'notification', { type: 'campaign' });
      void sendPush(id, { title, body: message.slice(0, 140), link, tag: `profile-fix:${id}` });
      const email = asText(e.u.email);
      if (email && !/\.invalid$/i.test(email)) {
        sendMail(email, title, teamEmail(title, `Hello ${next.name || asText(e.u.name)},\n\n${message}\n\nWhat changed:\n${lines.join('\n')}`));
      }
    }
    res.json({ ok: true, changed: changes.length });
  } catch (err) { console.error('[crm details save]', err); res.status(500).json({ error: 'Could not save the details' }); }
});

// ─── Hospitals set up by the super admin ─────────────────────────────────────
const setupFail = (res: Response, e: unknown, what: string) => {
  if (e instanceof SetupError) { res.status(e.status).json({ error: e.message }); return; }
  console.error(`[crm ${what}]`, e); res.status(500).json({ error: `Could not ${what}` });
};
async function tellAccount(id: number, title: string, message: string, link: string) {
  await sql`INSERT INTO notifications (user_id, type, title, message, entity_type, link) VALUES (${id}, 'campaign', ${title}, ${message}, 'crm', ${link})`;
  notifyUser(id, 'notification', { type: 'campaign' });
  const [u] = await sql`SELECT name, email FROM users WHERE id = ${id}`;
  const email = String(u?.email ?? '');
  if (email && !/\.invalid$/i.test(email)) sendMail(email, title, teamEmail(title, `Hello ${u?.name ?? ''},\n\n${message}`));
}

/** Create a hospital / clinic account for someone (admin login with a temporary password). */
router.post('/hospitals', async (req: Request, res: Response) => {
  try {
    const h = await createHospital(req.body ?? {});
    await sql`INSERT INTO crm_notes (user_id, author_id, body) VALUES (${h.userId}, ${req.user!.userId}, ${'Hospital account created by the Vyasa team.'})`;
    res.status(201).json(h);
  } catch (e) { setupFail(res, e, 'create the hospital'); }
});

/**
 * A doctor sign-up that is really a hospital: switch the login to the hospital's
 * admin account, and (optionally) add the doctor named on the uploaded
 * certificate under it, each with a temporary password to share.
 */
router.post('/people/:id/convert-to-hospital', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const b = req.body ?? {};
  try {
    const [before] = await sql`SELECT license_number, reg_number, medical_council, reg_state, degrees, specialty FROM users WHERE id = ${id}`;
    const withDoctor = !!(b.doctor && typeof b.doctor === 'object' && (b.doctor.name || b.doctor.regNo || b.doctor.phone || b.doctor.email));
    // The doctor inside the hospital takes the account's doctor details (degrees, specialty, registration…).
    const snap = await doctorDetailsOf(id);
    const docIn = withDoctor ? { ...snap, ...Object.fromEntries(Object.entries(b.doctor).filter(([, v]) => v !== '' && v != null)) } : null;
    // Everything is checked before anything changes, so a mistake never leaves the account half-switched.
    if (docIn) await checkHospitalDoctor(docIn);
    const h = await convertToHospital(id, { orgType: b.orgType, orgName: b.orgName });
    let doctor: Awaited<ReturnType<typeof addHospitalDoctor>> | null = null;
    if (docIn) {
      doctor = await addHospitalDoctor(h.orgId, h.clinicId, req.user!.userId, docIn, { moveCertificateFrom: id });
      // The hospital's login keeps no doctor details: they now belong to the doctor.
      await clearDoctorDetails(id, h.orgName);
    }
    await sql`INSERT INTO crm_notes (user_id, author_id, body) VALUES (${id}, ${req.user!.userId},
      ${`Switched to a ${b.orgType === 'clinic' ? 'clinic' : 'hospital'} account: ${h.orgName}.${doctor ? ` Doctor added from the certificate: ${doctor.name} (#${doctor.id}).` : ''}${before?.license_number ? ` Registration no. was ${before.license_number}.` : ''}`})`;
    await tellAccount(id, `Your account is now ${h.orgName}`,
      `The Vyasa team set your account up as ${h.orgName}. Sign in with ${h.login} and the temporary password we shared with you, then choose your own. From My Team you can add your doctors, nurses and staff.`, '/app/team');
    res.json({ hospital: h, doctor });
  } catch (e) { setupFail(res, e, 'switch the account'); }
});

/** A one-time sign-in link for someone (14 days) — opens their account without an email or password. */
router.post('/people/:id/login-link', async (req: Request, res: Response) => {
  try {
    const [u] = await sql`SELECT id, name, phone, role FROM users WHERE id = ${Number(req.params.id)} AND approval_status <> 'deleted'`;
    if (!u || u.role === 'superadmin' || u.role === 'patient') { res.status(400).json({ error: 'Not for this account' }); return; }
    const url = await issueLoginLink(Number(u.id));
    res.json({ url, name: u.name, phone: String(u.phone ?? '').replace(/\D/g, '').slice(-10) });
  } catch (e) { setupFail(res, e, 'make a link'); }
});

/** A new login password for someone, to share on WhatsApp (they choose their own at sign-in). */
router.post('/people/:id/temp-password', async (req: Request, res: Response) => {
  try {
    const r = await newTempPassword(Number(req.params.id));
    await sql`INSERT INTO crm_notes (user_id, author_id, body) VALUES (${Number(req.params.id)}, ${req.user!.userId}, ${'A new temporary password was made by the Vyasa team.'})`;
    res.json(r);
  } catch (e) { setupFail(res, e, 'make a password'); }
});

/** The doctor details still on a hospital account — to prefill "move them to a doctor". */
router.get('/people/:id/doctor-details', async (req: Request, res: Response) => {
  try { res.json(await doctorDetailsOf(Number(req.params.id))); } catch (e) { setupFail(res, e, 'load'); }
});

/** Add a doctor (name + registration no. from the certificate) to a hospital account. */
router.post('/people/:id/hospital-doctor', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  try {
    const [u] = await sql`SELECT u.id, u.org_id, u.clinic_id, o.name AS org_name FROM users u LEFT JOIN organizations o ON o.id = u.org_id WHERE u.id = ${id} AND u.role = 'clinic_manager' AND u.org_id IS NOT NULL`;
    if (!u) { res.status(400).json({ error: 'This is not a hospital account' }); return; }
    // Anything not typed comes from the doctor details still on this account (finishing a switch).
    const snap = await doctorDetailsOf(id);
    const docIn = { ...snap, ...Object.fromEntries(Object.entries(req.body ?? {}).filter(([, v]) => v !== '' && v != null)) };
    await checkHospitalDoctor(docIn);
    const doctor = await addHospitalDoctor(String(u.org_id), String(u.clinic_id), req.user!.userId, docIn, { moveCertificateFrom: id });
    await clearDoctorDetails(id, String(u.org_name ?? 'Hospital'));
    await sql`INSERT INTO crm_notes (user_id, author_id, body) VALUES (${id}, ${req.user!.userId}, ${`Doctor added by the Vyasa team: ${doctor.name} (#${doctor.id}).`})`;
    res.status(201).json(doctor);
  } catch (e) { setupFail(res, e, 'add the doctor'); }
});

// ─── Remove an account (test / fake profiles) ────────────────────────────────
// Signed out at once, anonymised (name, email, phone, photo, public page) so
// the email can be used again, and hidden from every list, search and
// directory. Medical records (patients, visits, prescriptions) are NOT erased.
router.delete('/people/:id', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (req.body?.confirm !== 'DELETE' && req.query.confirm !== 'DELETE') { res.status(400).json({ error: 'Type DELETE to confirm' }); return; }
  try {
    const [u] = await sql`SELECT id, name, role, approval_status FROM users WHERE id = ${id}`;
    if (!u) { res.status(404).json({ error: 'Not found' }); return; }
    if (u.role === 'superadmin' || id === req.user!.userId) { res.status(403).json({ error: 'This account cannot be deleted here' }); return; }
    if (u.approval_status === 'deleted') { res.json({ ok: true }); return; }
    await sql`
      UPDATE users SET approval_status = 'deleted', rejection_reason = ${`Deleted by Vyasa (was: ${String(u.name).slice(0, 80)})`},
        name = 'Deleted account', email = ${`deleted-${id}-${Date.now().toString(36)}@deleted.invalid`}, phone = NULL,
        password_hash = ${await bcrypt.hash(randomBytes(18).toString('base64url'), 10)}, google_id = NULL,
        profile_slug = NULL, profile_photo_url = NULL, public_profile_enabled = false, show_in_directory = false, accepting_patients = false,
        clinic_id = NULL, org_id = NULL
      WHERE id = ${id}`;
    await sql`DELETE FROM refresh_tokens WHERE user_id = ${id}`;
    await sql`DELETE FROM org_members WHERE user_id = ${id}`;
    await sql`UPDATE doctor_partners SET status = 'removed', updated_at = NOW() WHERE (doctor_id = ${id} OR partner_id = ${id}) AND status <> 'removed'`;
    await sql`UPDATE partners SET clinic_id = NULL WHERE user_id = ${id}`;
    await sql`DELETE FROM push_subscriptions WHERE user_id = ${id}`.catch(() => {});
    setBlocked(id, true);
    console.log(`[crm] account ${id} (${u.role}) deleted by super admin ${req.user!.userId}`);
    res.json({ ok: true });
  } catch (e) { console.error('[crm delete]', e); res.status(500).json({ error: 'Could not delete the account' }); }
});

// ─── One person: profile + timeline ──────────────────────────────────────────
interface Event { at: string; kind: string; text: string }

router.get('/people/:id', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  try {
    const person = (await loadPeople()).find(p => p.id === id);
    if (!person) { res.status(404).json({ error: 'Not found' }); return; }
    const ev: Event[] = [{ at: person.joinedAt, kind: 'joined', text: `Joined Vyasa as ${person.role.replace('_', ' ')}` }];
    if (person.approvedAt) ev.push({ at: person.approvedAt, kind: 'approved', text: 'Approved' });
    for (const l of await sql`SELECT logged_in_at, user_agent FROM login_sessions WHERE user_id = ${id} ORDER BY logged_in_at DESC LIMIT 15`) {
      const ua = String(l.user_agent ?? '');
      ev.push({ at: l.logged_in_at, kind: 'login', text: `Signed in${/android/i.test(ua) ? ' · Android' : /iphone|ipad/i.test(ua) ? ' · iPhone' : /windows|macintosh|linux/i.test(ua) ? ' · computer' : ''}` });
    }
    for (const n of await sql`
      SELECT created_at, title, read, cleared_at, entity_type FROM notifications
      WHERE user_id = ${id} AND type = 'campaign' ORDER BY created_at DESC LIMIT 20`) {
      ev.push({ at: n.created_at, kind: 'notify', text: `${n.entity_type === 'crm' ? 'Messaged' : 'Campaign'} in the bell: ${n.title}${n.read ? ' · seen' : ''}` });
    }
    for (const m of await sql`SELECT sent_at, subject FROM email_logs WHERE recipient_id = ${id} ORDER BY sent_at DESC LIMIT 20`) {
      ev.push({ at: m.sent_at, kind: 'email', text: `Emailed: ${m.subject}` });
    }
    let stats: { label: string; value: string }[] = [];
    if (person.group === 'patient') {
      for (const b of await sql`
        SELECT b.created_at, b.status, b.consultation_type, u.name AS doctor FROM booking_requests b LEFT JOIN users u ON u.id = b.doctor_id
        WHERE b.account_id = ${id} ORDER BY b.created_at DESC LIMIT 20`) {
        ev.push({ at: b.created_at, kind: 'booking', text: `Booked ${b.consultation_type === 'video' ? 'a video consult' : b.consultation_type === 'phone' ? 'a phone consult' : 'a visit'} with ${b.doctor ?? 'a doctor'} · ${b.status}` });
      }
      for (const c of await sql`SELECT created_at, mode, status FROM care_requests WHERE account_id = ${id} ORDER BY created_at DESC LIMIT 20`) {
        ev.push({ at: c.created_at, kind: 'request', text: `Asked doctors for a ${c.mode === 'clinic' ? 'clinic visit' : `${c.mode} consult`} · ${c.status}` });
      }
      for (const v of await sql`
        SELECT DISTINCT ON (v.id) v.created_at, v.date, v.doctor_name FROM patient_links pl JOIN visits v ON v.patient_id = pl.patient_id
        WHERE pl.account_id = ${id} AND v.voided_at IS NULL ORDER BY v.id, v.created_at DESC LIMIT 20`) {
        ev.push({ at: v.created_at ?? v.date, kind: 'visit', text: `Received a prescription from ${v.doctor_name}` });
      }
      for (const o of await sql`
        SELECT o.created_at, o.kind, o.status, p.name AS partner FROM partner_orders o LEFT JOIN partners p ON p.user_id = o.partner_id
        WHERE o.account_id = ${id} ORDER BY o.created_at DESC LIMIT 20`) {
        ev.push({ at: o.created_at, kind: 'order', text: `${o.kind === 'lab' ? 'Booked tests' : 'Ordered medicines'} at ${o.partner ?? 'a partner'} · ${String(o.status).replace(/_/g, ' ')}` });
      }
      const [pr] = await sql`SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE relation <> 'self')::int AS fam FROM patient_profiles WHERE account_id = ${id}`;
      stats = [{ label: 'People on account', value: `${pr.n}${pr.fam ? ` (${pr.fam} family)` : ''}` }, { label: 'Activity', value: person.activityLabel }];
    } else if (person.group === 'doctor') {
      for (const d of await sql`
        SELECT date, COUNT(*)::int AS n FROM visits WHERE doctor_id = ${id} AND voided_at IS NULL
        GROUP BY date ORDER BY date DESC LIMIT 20`) {
        ev.push({ at: `${d.date}T12:00:00+05:30`, kind: 'visit', text: `${d.n} consultation${d.n === 1 ? '' : 's'}` });
      }
      for (const d of await sql`
        SELECT (created_at AT TIME ZONE 'Asia/Kolkata')::date::text AS day, COUNT(*)::int AS n FROM booking_requests WHERE doctor_id = ${id}
        GROUP BY 1 ORDER BY 1 DESC LIMIT 20`) {
        ev.push({ at: `${d.day}T12:00:00+05:30`, kind: 'booking', text: `${d.n} booking request${d.n === 1 ? '' : 's'} received` });
      }
      const [c] = await sql`SELECT COUNT(*)::int AS n FROM clinics WHERE id IN (SELECT doctor_clinics(${id}::int))`;
      stats = [{ label: 'Clinic hours set', value: person.flags.clinicReady ? 'Yes' : 'No' }, { label: 'Clinics', value: String(c.n) }, { label: 'Activity', value: person.activityLabel }];
    } else if (person.group === 'pharmacy' || person.group === 'lab') {
      for (const d of await sql`
        SELECT (created_at AT TIME ZONE 'Asia/Kolkata')::date::text AS day, COUNT(*)::int AS n FROM partner_orders WHERE partner_id = ${id}
        GROUP BY 1 ORDER BY 1 DESC LIMIT 20`) {
        ev.push({ at: `${d.day}T12:00:00+05:30`, kind: 'order', text: `${d.n} ${person.group === 'lab' ? 'booking' : 'order'}${d.n === 1 ? '' : 's'} received` });
      }
      for (const d of await sql`
        SELECT (created_at AT TIME ZONE 'Asia/Kolkata')::date::text AS day, COUNT(*)::int AS n, COALESCE(SUM(total), 0)::int AS total
        FROM partner_bills WHERE partner_id = ${id} AND voided_at IS NULL GROUP BY 1 ORDER BY 1 DESC LIMIT 20`) {
        ev.push({ at: `${d.day}T12:00:00+05:30`, kind: 'bill', text: `${d.n} counter bill${d.n === 1 ? '' : 's'} · ₹${Number(d.total).toLocaleString('en-IN')}` });
      }
      stats = [{ label: 'Activity', value: person.activityLabel }];
    }
    // How they first found Vyasa: the earliest visit of any device they've used while signed in.
    const [came] = await sql`
      SELECT pe.source, pe.campaign, pe.city, pe.created_at FROM page_events pe
      WHERE pe.visitor_id IN (SELECT DISTINCT visitor_id FROM page_events WHERE user_id = ${id} AND visitor_id IS NOT NULL)
      ORDER BY pe.created_at LIMIT 1`;
    if (came) {
      const from = [came.source || 'Direct', came.campaign ? `“${came.campaign}”` : '', came.city ?? ''].filter(Boolean).join(' · ');
      stats.push({ label: 'Came from', value: from });
      ev.push({ at: came.created_at, kind: 'joined', text: `First visit to Vyasa · from ${from}` });
    }
    ev.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

    const notes = await sql`
      SELECT n.id, n.body, n.created_at, a.name AS author FROM crm_notes n LEFT JOIN users a ON a.id = n.author_id
      WHERE n.user_id = ${id} ORDER BY n.created_at DESC`;
    const followups = await sql`
      SELECT f.id, f.due_date::text AS due, f.note, f.done_at, f.created_at, a.name AS author FROM crm_followups f LEFT JOIN users a ON a.id = f.author_id
      WHERE f.user_id = ${id} ORDER BY (f.done_at IS NULL) DESC, f.due_date ASC`;
    res.json({
      person, stats, profile: await profileFor(id, person.group).catch(e => { console.error('[crm profile]', id, e); return undefined; }), timeline: ev.slice(0, 120),
      notes: notes.map(n => ({ id: Number(n.id), body: n.body, at: n.created_at, author: n.author ?? '' })),
      followups: followups.map(f => ({ id: Number(f.id), due: f.due, note: f.note ?? '', done: !!f.done_at, at: f.created_at, author: f.author ?? '' })),
    });
  } catch (e) {
    console.error('[crm person]', e);
    res.status(500).json({ error: 'Could not load this person' });
  }
});

// ─── A message straight to one person's bell ─────────────────────────────────
/** In-app pages only: a path inside Vyasa, never another site. */
const safeLink = (v: unknown) => { const l = str(v, 200); return /^\/(?!\/)[A-Za-z0-9/_\-?=&.]*$/.test(l) ? l : ''; };
router.post('/people/:id/notify', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const title = str(req.body?.title, 120);
  const message = str(req.body?.message, 500);
  if (title.length < 2 || message.length < 2) { res.status(400).json({ error: 'Write a title and a message' }); return; }
  try {
    const [u] = await sql`SELECT id, name FROM users WHERE id = ${id}`;
    if (!u) { res.status(404).json({ error: 'Not found' }); return; }
    const [n] = await sql`
      INSERT INTO notifications (user_id, type, title, message, entity_type, entity_id, link)
      VALUES (${id}, 'campaign', ${title}, ${message}, 'crm', ${String(req.user!.userId)}, ${safeLink(req.body?.link) || null})
      RETURNING id, created_at`;
    notifyUser(id, 'notification', { type: 'campaign' });
    // A personal message from the team also alerts their phone (unless turned off in the sheet).
    const [{ devices }] = await sql`SELECT COUNT(*)::int AS devices FROM push_subscriptions WHERE user_id = ${id}`;
    if (req.body?.push !== false && devices) void sendPush(id, { title, body: message.replace(/\s+/g, ' ').slice(0, 140), link: safeLink(req.body?.link) || '/', tag: `crm:${n.id}` });
    res.status(201).json({ id: Number(n.id), at: n.created_at, alerted: req.body?.push !== false ? devices : 0 });
  } catch (e) { console.error('[crm notify]', e); res.status(500).json({ error: 'Could not send' }); }
});

/** How many devices this person has phone alerts on (shown before messaging them). */
router.get('/people/:id/alerts', async (req: Request, res: Response) => {
  try {
    const [{ devices }] = await sql`SELECT COUNT(*)::int AS devices FROM push_subscriptions WHERE user_id = ${Number(req.params.id)}`;
    res.json({ devices });
  } catch (e) { console.error('[crm alerts]', e); res.status(500).json({ error: 'Could not check' }); }
});

// ─── Notes, tags, follow-ups ─────────────────────────────────────────────────
router.post('/people/:id/notes', async (req: Request, res: Response) => {
  const body = str(req.body?.body, 2000);
  if (body.length < 2) { res.status(400).json({ error: 'Write a note' }); return; }
  try {
    const [n] = await sql`INSERT INTO crm_notes (user_id, author_id, body) VALUES (${Number(req.params.id)}, ${req.user!.userId}, ${body}) RETURNING id, body, created_at`;
    res.status(201).json({ id: Number(n.id), body: n.body, at: n.created_at, author: '' });
  } catch (e) { console.error('[crm note]', e); res.status(500).json({ error: 'Could not save the note' }); }
});
router.delete('/notes/:noteId', async (req: Request, res: Response) => {
  try { await sql`DELETE FROM crm_notes WHERE id = ${Number(req.params.noteId)}`; res.json({ ok: true }); }
  catch (e) { console.error('[crm note delete]', e); res.status(500).json({ error: 'Could not delete' }); }
});

router.put('/people/:id/tags', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const tags = [...new Set((Array.isArray(req.body?.tags) ? req.body.tags : []).map((t: unknown) => str(t, 30).toLowerCase()).filter(Boolean))].slice(0, 15) as string[];
  try {
    await sql.transaction([
      sql`DELETE FROM crm_tags WHERE user_id = ${id}`,
      ...tags.map(t => sql`INSERT INTO crm_tags (user_id, tag) VALUES (${id}, ${t}) ON CONFLICT DO NOTHING`),
    ]);
    res.json({ tags: tags.sort() });
  } catch (e) { console.error('[crm tags]', e); res.status(500).json({ error: 'Could not save tags' }); }
});

router.post('/people/:id/followups', async (req: Request, res: Response) => {
  const due = str(req.body?.due, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) { res.status(400).json({ error: 'Choose a date' }); return; }
  try {
    const [f] = await sql`
      INSERT INTO crm_followups (user_id, author_id, due_date, note) VALUES (${Number(req.params.id)}, ${req.user!.userId}, ${due}, ${str(req.body?.note, 500) || null})
      RETURNING id, due_date::text AS due, note, created_at`;
    res.status(201).json({ id: Number(f.id), due: f.due, note: f.note ?? '', done: false, at: f.created_at, author: '' });
  } catch (e) { console.error('[crm followup]', e); res.status(500).json({ error: 'Could not save' }); }
});
router.patch('/followups/:fid', async (req: Request, res: Response) => {
  try {
    await sql`UPDATE crm_followups SET done_at = CASE WHEN ${req.body?.done === true} THEN NOW() ELSE NULL END WHERE id = ${Number(req.params.fid)}`;
    res.json({ ok: true });
  } catch (e) { console.error('[crm followup done]', e); res.status(500).json({ error: 'Could not update' }); }
});

/** All open follow-ups (overdue first) — the team's to-do list. */
router.get('/followups', async (_req: Request, res: Response) => {
  try {
    const rows = await sql`
      SELECT f.id, f.due_date::text AS due, f.note, f.user_id, u.name, u.role, u.phone
      FROM crm_followups f JOIN users u ON u.id = f.user_id
      WHERE f.done_at IS NULL ORDER BY f.due_date ASC LIMIT 200`;
    res.json(rows.map(r => ({ id: Number(r.id), due: r.due, note: r.note ?? '', userId: Number(r.user_id), name: r.name ?? '', role: r.role, phone: r.phone ?? '' })));
  } catch (e) { console.error('[crm followups]', e); res.status(500).json({ error: 'Could not load follow-ups' }); }
});

export default router;
