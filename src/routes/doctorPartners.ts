import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { randomBytes, randomUUID } from 'crypto';
import sql from '../db';
import { requireAuth, AuthPayload } from '../middleware/auth';
import { maybeDecrypt, maybeEncrypt } from '../lib/crypto';
import { addNotification } from '../lib/notify';
import { notifyUser } from '../lib/realtime';
import { sendPush } from '../lib/push';
import { newPartnerOrderEmail, newPartnerSignupEmail, partnerInviteEmail, sendMail } from '../lib/mailer';
import { splitTests, matchTests } from '../lib/partnerMatch';
import { readCertificate, storeCertificate, recordCertificate } from '../lib/regCertificate';
import { cleanPartner, FULFIL, FULFIL_LABEL, ORDER_OPEN, issuersFor, orderById, orderToApi, recordVisit } from './portal';
import { makeTokens } from './auth';
import { bookWithDoctor } from './public';

// ─── A doctor's partner pharmacies and labs ──────────────────────────────────
// The doctor adds the pharmacy / lab they already work with (name, phone,
// email). One already on Vyasa gets a request to accept; a new one gets an
// invite that signs them straight in after a short sign-up with their licence.
// After a consultation the doctor sends the prescription's medicines or tests
// to a linked partner — only with the patient's agreement, one prescription at
// a time; the partner never sees the doctor's patient list. Prescriptions reach
// a partner only once Vyasa has checked its licence. No money passes between
// doctor and partner through Vyasa.

const APP = 'https://app.vyasaa.com';
const DOCTOR_ROLES = ['doctor', 'clinic_admin', 'clinic_manager', 'receptionist', 'nurse'];
const LIVE = ['approved', 'pending']; // waiting for licence check still works — shown as Unverified
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
type Row = Record<string, any>;

class Bad extends Error {}
const bad = (m: string): never => { throw new Bad(m); };
const wrap = (fn: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
  try { await fn(req, res); }
  catch (e) {
    if (e instanceof Bad) { res.status(400).json({ error: e.message }); return; }
    console.error('[doctor partners]', e); res.status(500).json({ error: 'Something went wrong — please try again' });
  }
};

/** A single-use link that signs the pharmacy / lab straight into its dashboard (14 days). */
export async function issueLoginLink(userId: number): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  await sql`INSERT INTO login_links (token, user_id, expires_at) VALUES (${token}, ${userId}, ${new Date(Date.now() + 14 * 86_400_000).toISOString()})`;
  return `${APP}/go/${token}`;
}

/** A doctor's invite opens the pharmacy / lab account at once (Unverified, no password yet), so prescriptions can wait for it. */
async function openPartnerAccount(kind: 'pharmacy' | 'lab', name: string, phone: string, email: string): Promise<number> {
  const [u] = await sql`
    INSERT INTO users (name, email, password_hash, role, phone, approval_status, public_profile_enabled, accepting_patients, show_in_directory, password_set)
    VALUES (${name}, ${email}, ${await bcrypt.hash(randomBytes(18).toString('base64url'), 10)}, ${kind}, ${phone}, 'pending', false, false, false, false)
    RETURNING id`;
  await sql`
    INSERT INTO partners (user_id, kind, name, contact_name, phone, address, tests)
    VALUES (${u.id}, ${kind}, ${name}, ${name}, ${phone}, '', '[]'::jsonb)`;
  return Number(u.id);
}

function linkToApi(l: Row) {
  const live = l.status === 'linked' && LIVE.includes(String(l.partner_status));
  return {
    id: Number(l.id), kind: l.kind, name: l.p_name || l.name || '', phone: l.phone ?? '', email: l.email ?? '',
    status: l.status as 'invited' | 'requested' | 'asked' | 'linked' | 'declined',
    live, verified: l.partner_status === 'approved',
    partnerId: l.partner_id == null ? null : Number(l.partner_id), partnerStatus: l.partner_status ?? null,
    // Opened their dashboard yet? (else: send the login link again)
    opened: !!l.partner_seen || l.password_set !== false,
    // Signed in with a password of their own yet (else a new login link helps).
    passwordSet: l.password_set !== false,
    // The clinic's own pharmacy / lab.
    ownClinic: !!l.own_clinic,
    // Shared from the clinic / hospital this doctor works at (managed by its owner).
    viaClinic: !!l.via_clinic,
    address: l.p_address ? [l.p_address, l.p_city].filter(Boolean).join(', ') : '', homeService: !!l.p_home,
    inviteLink: l.token && l.status === 'invited' ? `${APP}/partner-invite/${l.token}` : '',
    createdAt: l.created_at, linkedAt: l.linked_at ?? null,
  };
}

async function doctorInfo(id: number) {
  const [d] = await sql`
    SELECT u.name, u.specialty, (SELECT c.name FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) AND COALESCE(c.address, '') <> '' ORDER BY c.created_at LIMIT 1) AS clinic,
           (SELECT c.city FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) AND COALESCE(c.address, '') <> '' ORDER BY c.created_at LIMIT 1) AS city,
           (SELECT c.pincode FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) AND COALESCE(c.address, '') <> '' ORDER BY c.created_at LIMIT 1) AS pincode, u.city AS u_city
    FROM users u WHERE u.id = ${id}`;
  return { name: String(d?.name ?? 'Your doctor'), clinic: String(d?.clinic ?? ''), city: String(d?.city || d?.u_city || ''), pincode: String(d?.pincode ?? ''), specialty: String(d?.specialty ?? '') };
}

const inviteText = (me: { name: string; clinic: string }, name: string, kind: string, link: string, existing: boolean) =>
  `Hello ${name}, this is ${me.name}${me.clinic ? ` (${me.clinic})` : ''}. I'll send my patients' ${kind === 'lab' ? 'test orders' : 'prescriptions'} to you through Vyasa — you open each one exactly as I wrote it and mark it ${kind === 'lab' ? 'done with the report' : 'dispensed or delivered'}. ${existing ? 'Please accept my request in your Vyasa app' : 'Tap to open your dashboard (free, no sign-up needed)'}: ${link}`;

// ─── For doctors ─────────────────────────────────────────────────────────────
export const doctorSide = Router();
doctorSide.use(requireAuth);
doctorSide.use((req, res, next) => {
  if (!DOCTOR_ROLES.includes(req.user!.role)) { res.status(403).json({ error: 'For doctors and their clinic' }); return; }
  next();
});

/** The doctor whose partners these are: a doctor themself, or — for clinic staff — the doctor who added them. */
async function ownerDoctor(req: Request): Promise<number> {
  const r = req.user!.role;
  if (r === 'doctor' || r === 'clinic_admin') return req.user!.userId;
  const [u] = await sql`SELECT COALESCE(invited_by_user_id, (SELECT owner_id FROM clinics WHERE id = users.clinic_id)) AS doc FROM users WHERE id = ${req.user!.userId}`;
  return Number(u?.doc) || req.user!.userId;
}

/**
 * A doctor's partners: their own links, plus the live links of the clinics /
 * hospitals they work at (the owner's links — the hospital's own pharmacy and
 * lab, and shops the hospital works with). One row per shop, own link first.
 */
async function linksOf(doc: number) {
  return sql`
    SELECT * FROM (
      SELECT DISTINCT ON (COALESCE(l.partner_id, -l.id))
             l.*, u.approval_status AS partner_status, u.password_set, u.last_seen_at AS partner_seen,
             p.name AS p_name, p.address AS p_address, p.city AS p_city, p.home_service AS p_home,
             (p.clinic_id IS NOT NULL AND p.clinic_id IN (SELECT doctor_clinics(${doc}::int))) AS own_clinic,
             (l.doctor_id <> ${doc}) AS via_clinic
      FROM doctor_partners l LEFT JOIN users u ON u.id = l.partner_id LEFT JOIN partners p ON p.user_id = l.partner_id
      WHERE l.status <> 'removed'
        AND (l.doctor_id = ${doc}
             OR (l.status = 'linked' AND l.doctor_id IN (SELECT c.owner_id FROM clinics c WHERE c.id IN (SELECT doctor_clinics(${doc}::int)))))
      ORDER BY COALESCE(l.partner_id, -l.id), (l.doctor_id = ${doc}) DESC
    ) x
    ORDER BY (x.status = 'asked') DESC, x.own_clinic DESC, x.created_at DESC`;
}

doctorSide.get('/', wrap(async (req, res) => {
  const doc = await ownerDoctor(req);
  const links = await linksOf(doc);
  const orders = await sql`
    SELECT o.id, o.kind, o.status, o.visit_id, o.visit_date, o.patient_name, o.fulfilment, o.items, o.quote_total, o.partner_note, o.slot,
           (o.report_data_url IS NOT NULL) AS has_report, o.created_at, o.updated_at, o.completed_at, p.name AS partner_name
    FROM partner_orders o LEFT JOIN partners p ON p.user_id = o.partner_id
    WHERE o.source = 'doctor' AND (o.sent_by = ${req.user!.userId} OR o.doctor_id = ${doc})
    ORDER BY o.created_at DESC LIMIT 100`;
  res.json({
    links: links.map(linkToApi),
    orders: orders.map(o => ({
      id: o.id, kind: o.kind, status: o.status, visitId: o.visit_id, visitDate: o.visit_date ?? '', partnerName: o.partner_name ?? '',
      patientName: maybeDecrypt(o.patient_name as string | null) ?? '', fulfilment: o.fulfilment, items: Array.isArray(o.items) ? o.items.length : 0,
      price: o.quote_total == null ? null : Number(o.quote_total), note: o.partner_note ?? '', slot: o.slot ?? '', hasReport: !!o.has_report,
      createdAt: o.created_at, updatedAt: o.updated_at, completedAt: o.completed_at ?? null,
    })),
  });
}));

/** Pharmacies / labs on Vyasa: nearest the doctor's clinic first (pincode, city, area, state, then anywhere) — or by name, area, pincode or phone. */
doctorSide.get('/search', wrap(async (req, res) => {
  const doc = await ownerDoctor(req);
  const kind = req.query.kind === 'lab' ? 'lab' : 'pharmacy';
  const q = str(req.query.q, 80).toLowerCase();
  const me = await doctorInfo(doc);
  const [st] = await sql`SELECT COALESCE((SELECT c.state FROM clinics c WHERE c.id IN (SELECT doctor_clinics(${doc}::int)) AND COALESCE(c.address, '') <> '' LIMIT 1), state, '') AS state FROM users WHERE id = ${doc}`;
  const city = me.city.toLowerCase(), pin = me.pincode, state = String(st?.state ?? '').toLowerCase();
  const like = `%${q}%`;
  const rows = await sql`
    SELECT * FROM (
      SELECT p.user_id, p.name, p.address, p.city, p.pincode, p.home_service, u.approval_status,
             (SELECT l.status FROM doctor_partners l WHERE l.doctor_id = ${doc} AND l.partner_id = p.user_id AND l.status <> 'removed' LIMIT 1) AS link_status,
             (p.clinic_id IS NOT NULL AND p.clinic_id IN (SELECT doctor_clinics(${doc}::int))) AS own_clinic,
             CASE WHEN p.clinic_id IS NOT NULL AND p.clinic_id IN (SELECT doctor_clinics(${doc}::int)) THEN -1
                  WHEN ${pin} <> '' AND COALESCE(p.pincode, '') = ${pin} THEN 0
                  WHEN ${city} <> '' AND lower(COALESCE(p.city, '')) = ${city} THEN 1
                  WHEN ${pin} <> '' AND left(COALESCE(p.pincode, ''), 3) = left(${pin}, 3) THEN 2
                  WHEN ${state} <> '' AND lower(COALESCE(p.state, '')) = ${state} THEN 3 ELSE 4 END AS dist
      FROM partners p JOIN users u ON u.id = p.user_id
      WHERE p.kind = ${kind} AND u.role = ${kind} AND u.approval_status IN ('approved', 'pending')
        -- Hidden by the super admin: still found by a doctor already linked with it, or by its own clinic.
        AND (p.public_hidden IS NOT TRUE OR p.clinic_id IN (SELECT doctor_clinics(${doc}::int))
             OR EXISTS (SELECT 1 FROM doctor_partners l WHERE l.doctor_id = ${doc} AND l.partner_id = p.user_id AND l.status <> 'removed'))
        AND (${q} = '' OR lower(p.name) LIKE ${like} OR lower(COALESCE(p.city, '')) LIKE ${like} OR COALESCE(p.pincode, '') LIKE ${like}
             OR right(COALESCE(p.phone, ''), 10) LIKE ${like} OR lower(COALESCE(p.address, '')) LIKE ${like})
    ) x
    ORDER BY x.dist, (x.approval_status = 'approved') DESC, x.name
    LIMIT 25`;
  const first = rows[0] ? Number(rows[0].dist) : 4;
  res.json({
    near: q ? '' : first <= 1 ? (me.city || me.pincode) : first === 2 ? 'your area' : first === 3 ? (st?.state || 'your state') : 'all of Vyasa',
    results: rows.map(r => ({
      id: Number(r.user_id), name: r.name ?? '', place: [r.address, r.city, r.pincode].filter(Boolean).join(', '), homeService: !!r.home_service,
      verified: r.approval_status === 'approved', linkStatus: r.link_status ?? (r.own_clinic ? 'linked' : null), nearby: Number(r.dist) <= 2, ownClinic: !!r.own_clinic,
    })),
  });
}));

/** Connect with a pharmacy / lab already on Vyasa (found by search): they accept. If they had asked first, it's linked at once. */
doctorSide.post('/connect', wrap(async (req, res) => {
  const doc = await ownerDoctor(req);
  const [p] = await sql`
    SELECT p.user_id, p.kind, p.name, p.phone, u.email,
           (p.clinic_id IS NOT NULL AND p.clinic_id IN (SELECT doctor_clinics(${doc}::int))) AS own_clinic
    FROM partners p JOIN users u ON u.id = p.user_id
    WHERE p.user_id = ${Number(req.body?.partnerId)} AND u.approval_status IN ('approved', 'pending')`;
  if (!p) bad('That pharmacy / lab is not on Vyasa any more');
  const [prev] = await sql`SELECT id, status FROM doctor_partners WHERE doctor_id = ${doc} AND partner_id = ${p.user_id} AND status <> 'removed' LIMIT 1`;
  if (prev && prev.status === 'linked') bad(`You're already linked with ${p.name}`);
  if (prev && prev.status === 'requested') bad(`Already asked — waiting for ${p.name} to accept`);
  const me = await doctorInfo(doc);
  // Your own clinic's pharmacy / lab: linked at once, nothing to accept.
  if (p.own_clinic) {
    if (prev) await sql`UPDATE doctor_partners SET status = 'linked', linked_at = NOW(), updated_at = NOW() WHERE id = ${prev.id}`;
    else await sql`
      INSERT INTO doctor_partners (doctor_id, kind, name, phone, email, partner_id, status, linked_at)
      VALUES (${doc}, ${p.kind}, ${p.name}, ${digits(p.phone).slice(-10)}, ${p.email ?? ''}, ${p.user_id}, 'linked', NOW())`;
    res.status(201).json({ ok: true, linked: true }); return;
  }
  if (prev && prev.status === 'asked') {
    await sql`UPDATE doctor_partners SET status = 'linked', linked_at = NOW(), updated_at = NOW() WHERE id = ${prev.id}`;
  } else {
    await sql`
      INSERT INTO doctor_partners (doctor_id, kind, name, phone, email, partner_id, status)
      VALUES (${doc}, ${p.kind}, ${p.name}, ${digits(p.phone).slice(-10)}, ${p.email ?? ''}, ${p.user_id}, 'requested')`;
    const m = partnerInviteEmail({ partnerName: p.name, kind: p.kind, doctorName: me.name, clinicName: me.clinic, link: `${APP}/partner/doctors`, existing: true });
    if (p.email && !/\.invalid$/i.test(String(p.email))) sendMail(String(p.email), m.subject, m.html);
  }
  await addNotification(Number(p.user_id), {
    type: 'partner_link', title: prev?.status === 'asked' ? `${me.name} accepted — you're linked` : `${me.name} wants to send you ${p.kind === 'lab' ? 'test orders' : 'prescriptions'}`,
    message: prev?.status === 'asked' ? 'Their prescriptions will reach you here' : 'Open Doctors in your Vyasa menu to accept', entityType: 'doctor_partner', entityId: String(p.user_id), link: '/partner/doctors',
  });
  res.status(201).json({ ok: true, linked: prev?.status === 'asked' });
}));

/** Add a pharmacy / lab that isn't on Vyasa yet (or isn't found): name, mobile, email. Their account opens at once; the link signs them in. */
doctorSide.post('/', wrap(async (req, res) => {
  const doc = await ownerDoctor(req);
  const kind = req.body?.kind === 'lab' ? 'lab' : req.body?.kind === 'pharmacy' ? 'pharmacy' : bad('Choose pharmacy or lab');
  const name = str(req.body?.name, 160);
  const email = str(req.body?.email, 160).toLowerCase();
  const phone = digits(req.body?.phone).slice(-10);
  if (name.length < 2) bad(`Enter the ${kind}'s name`);
  if (phone.length !== 10) bad('Enter their 10-digit mobile number');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad('Enter their email — their login link goes there too');
  const [dup] = await sql`SELECT id FROM doctor_partners WHERE doctor_id = ${doc} AND kind = ${kind} AND (lower(email) = ${email} OR phone = ${phone}) AND status <> 'removed'`;
  if (dup) bad(`You've already added this ${kind}`);
  const [existing] = await sql`
    SELECT u.id, u.role FROM users u LEFT JOIN partners p ON p.user_id = u.id
    WHERE lower(u.email) = ${email} OR (u.role = ${kind} AND p.phone IS NOT NULL AND right(p.phone, 10) = ${phone}) LIMIT 1`;
  if (existing && existing.role !== kind) bad(`This email belongs to another kind of Vyasa account — use the ${kind}'s own email`);
  const me = await doctorInfo(doc);
  let partnerId: number, status: string, link: string;
  if (existing) {
    partnerId = Number(existing.id); status = 'requested'; link = `${APP}/partner/doctors`;
    await addNotification(partnerId, {
      type: 'partner_link', title: `${me.name} wants to send you ${kind === 'lab' ? 'test orders' : 'prescriptions'}`,
      message: 'Open Doctors in your Vyasa menu to accept', entityType: 'doctor_partner', entityId: String(partnerId), link: '/partner/doctors',
    });
  } else {
    partnerId = await openPartnerAccount(kind, name, phone, email);
    status = 'linked'; link = await issueLoginLink(partnerId);
  }
  const [l] = await sql`
    INSERT INTO doctor_partners (doctor_id, kind, name, phone, email, partner_id, status, linked_at)
    VALUES (${doc}, ${kind}, ${name}, ${phone}, ${email}, ${partnerId}, ${status}, ${status === 'linked' ? new Date().toISOString() : null})
    RETURNING id`;
  const m = partnerInviteEmail({ partnerName: name, kind, doctorName: me.name, clinicName: me.clinic, link, existing: !!existing });
  sendMail(email, m.subject, m.html);
  const [row] = (await linksOf(doc)).filter(x => Number(x.id) === Number(l.id));
  res.status(201).json({ link: linkToApi(row), whatsapp: inviteText(me, name, kind, link, !!existing) });
}));

/** Send the invite again — a fresh login link for one who hasn't opened it yet. */
doctorSide.post('/:id/resend', wrap(async (req, res) => {
  const doc = await ownerDoctor(req);
  const [l] = (await linksOf(doc)).filter(x => Number(x.id) === Number(req.params.id) && !x.via_clinic);
  if (!l || !['invited', 'requested', 'linked'].includes(l.status)) { res.status(404).json({ error: 'Nothing to resend' }); return; }
  const me = await doctorInfo(doc);
  let link = `${APP}/partner/doctors`, existing = true;
  if (l.status === 'invited') { // from before login links: open their account now
    const pid = await openPartnerAccount(l.kind, l.name, digits(l.phone).slice(-10), String(l.email ?? '').toLowerCase());
    await sql`UPDATE doctor_partners SET partner_id = ${pid}, status = 'linked', token = NULL, linked_at = NOW() WHERE id = ${l.id}`;
    link = await issueLoginLink(pid); existing = false;
  } else if (l.status === 'linked' && l.password_set === false && l.partner_id) {
    link = await issueLoginLink(Number(l.partner_id)); existing = false;
  }
  const m = partnerInviteEmail({ partnerName: l.p_name || l.name, kind: l.kind, doctorName: me.name, clinicName: me.clinic, link, existing });
  if (l.email) sendMail(String(l.email), m.subject, m.html);
  await sql`UPDATE doctor_partners SET updated_at = NOW() WHERE id = ${l.id}`;
  res.json({ ok: true, whatsapp: inviteText(me, l.p_name || l.name, l.kind, link, existing) });
}));

/** A pharmacy / lab asked to work with this doctor: accept or decline. */
doctorSide.post('/:id/:answer(accept|decline)', wrap(async (req, res) => {
  const doc = await ownerDoctor(req);
  const accept = req.params.answer === 'accept';
  const [l] = await sql`
    UPDATE doctor_partners SET status = ${accept ? 'linked' : 'declined'}, linked_at = CASE WHEN ${accept} THEN NOW() ELSE linked_at END, updated_at = NOW()
    WHERE id = ${Number(req.params.id)} AND doctor_id = ${doc} AND status = 'asked' RETURNING partner_id, kind`;
  if (!l) { res.status(404).json({ error: 'No such request' }); return; }
  const me = await doctorInfo(doc);
  await addNotification(Number(l.partner_id), {
    type: 'partner_link', title: accept ? `${me.name} accepted — you're linked` : `${me.name} declined`, message: accept ? 'Their prescriptions will reach you here' : '',
    entityType: 'doctor_partner', entityId: String(req.params.id), link: '/partner/doctors',
  });
  res.json({ ok: true });
}));

doctorSide.delete('/:id', wrap(async (req, res) => {
  const doc = await ownerDoctor(req);
  await sql`UPDATE doctor_partners SET status = 'removed', token = NULL, updated_at = NOW() WHERE id = ${Number(req.params.id)} AND doctor_id = ${doc}`;
  res.json({ ok: true });
}));

/** What was sent from one prescription, for the visit screen and the printed line. */
doctorSide.get('/visit/:visitId', wrap(async (req, res) => {
  const rows = await sql`
    SELECT o.id, o.kind, o.status, (o.report_data_url IS NOT NULL) AS has_report, o.updated_at, o.consent_at, o.consent_how,
           p.name AS partner_name, p.address AS partner_address, p.city AS partner_city, p.phone AS partner_phone
    FROM partner_orders o LEFT JOIN partners p ON p.user_id = o.partner_id
    WHERE o.visit_id = ${String(req.params.visitId)} AND o.source = 'doctor'
      AND (o.clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)) OR o.doctor_id = ${req.user!.userId} OR o.sent_by = ${req.user!.userId})
    ORDER BY o.created_at DESC`;
  res.json(rows.map(o => ({
    id: o.id, kind: o.kind, status: o.status, hasReport: !!o.has_report, partnerName: o.partner_name ?? '', updatedAt: o.updated_at,
    partnerPlace: [o.partner_address, o.partner_city].filter(Boolean).join(', '), partnerPhone: o.partner_phone ?? '',
    consentAt: o.consent_at ?? null, consentHow: o.consent_how ?? null,
  })));
}));

doctorSide.post('/send', wrap(async (req, res) => {
  const me = req.user!.userId;
  const doc = await ownerDoctor(req);
  if (req.body?.consent !== true) bad('Ask the patient first, then tick that they agreed');
  const [l] = await sql`
    SELECT l.*, u.approval_status AS partner_status, u.email AS partner_email, p.name AS p_name, p.home_service, p.tests AS p_tests
    FROM doctor_partners l JOIN users u ON u.id = l.partner_id JOIN partners p ON p.user_id = l.partner_id
    WHERE l.id = ${Number(req.body?.linkId)} AND l.status = 'linked'
      AND (l.doctor_id = ${doc} OR l.doctor_id IN (SELECT c.owner_id FROM clinics c WHERE c.id IN (SELECT doctor_clinics(${doc}::int))))`;
  if (!l) bad('Choose one of your linked partners');
  if (!['approved', 'pending'].includes(String(l.partner_status))) bad(`${l.p_name} is not available on Vyasa any more`);
  const kind = l.kind as 'pharmacy' | 'lab';
  const [v] = await sql`
    SELECT v.id, v.patient_id, v.clinic_id, v.date, v.doctor_name, v.doctor_id, v.data, v.created_at, v.updated_at,
           jsonb_array_length(COALESCE(v.history, '[]'::jsonb)) AS edits, NULL AS profile_id,
           c.name AS clinic_name, c.address AS clinic_address, c.phone AS clinic_phone, o.name AS org_name,
           du.degrees, du.reg_number, du.specialty,
           p.name AS p_name, p.age AS p_age, p.gender AS p_gender, p.mrn AS p_mrn, p.allergies AS p_allergies, p.phone AS p_phone
    FROM visits v
    LEFT JOIN patients p ON p.id = v.patient_id
    LEFT JOIN clinics c ON c.id = COALESCE(NULLIF(v.data->>'atClinicId', ''), v.clinic_id)
    LEFT JOIN organizations o ON o.owner_id = c.owner_id
    LEFT JOIN users du ON du.id = v.doctor_id
    WHERE v.id = ${str(req.body?.visitId, 100)} AND v.voided_at IS NULL
      AND (v.clinic_id IN (SELECT visible_clinics(${me}::int)) OR v.doctor_id = ${me} OR v.doctor_id = ${doc})`;
  if (!v) bad('Save the prescription first, then send it');
  const rec = recordVisit(v);
  const tests = splitTests(rec.investigation);
  if (kind === 'pharmacy' && !rec.drugs.length) bad('This prescription has no medicines');
  if (kind === 'lab' && !tests.length) bad('This prescription has no tests');
  const fulfilment = str(req.body?.fulfilment, 20);
  if (!FULFIL[kind].includes(fulfilment)) bad('Choose how the patient gets it');
  const atHome = fulfilment === 'delivery' || fulfilment === 'home_collection';
  if (atHome && !l.home_service) bad(`${l.p_name} does not offer ${FULFIL_LABEL[fulfilment]}`);
  const address = str(req.body?.address, 300);
  if (atHome && address.length < 8) bad('Enter the patient’s full address');
  const phone = (digits(req.body?.phone) || digits(maybeDecrypt(v.p_phone as string | null))).slice(-10);
  if (phone.length !== 10) bad('Enter the patient’s 10-digit mobile number');
  const [open] = await sql`SELECT id FROM partner_orders WHERE visit_id = ${v.id} AND kind = ${kind} AND status = ANY(${ORDER_OPEN}::text[])`;
  if (open) bad(kind === 'pharmacy' ? 'These medicines are already with a pharmacy' : 'These tests are already with a lab');

  const items = kind === 'pharmacy'
    ? rec.drugs.map((d: Row) => ({ drug: d.drug ?? '', form: d.form ?? '', strength: d.strength ?? '', dose: d.dose ?? '', route: d.route ?? '',
        frequency: d.frequency ?? '', duration: d.duration ?? '', instructions: d.instructions ?? '' }))
    : matchTests(tests, Array.isArray(l.p_tests) ? l.p_tests : []).map(m => ({ name: m.requested, labTest: m.name, price: m.price }));
  const rx = kind === 'pharmacy' ? { visit: rec, issuer: (await issuersFor([Number(v.doctor_id)]))[String(v.doctor_id)] ?? null } : null;
  // If the patient has a Vyasa account linked to this record, they follow it in My orders too.
  const [acct] = await sql`SELECT account_id FROM patient_links WHERE patient_id = ${v.patient_id} ORDER BY created_at ASC LIMIT 1`;
  // How the patient agreed — from the consultation itself, so the doctor answers nothing extra.
  const consentHow = rec.consultationType === 'video' ? 'video_call' : rec.consultationType === 'phone' ? 'phone_call' : 'in_clinic';
  const id = `po-${randomUUID()}`;
  await sql`
    INSERT INTO partner_orders (id, kind, account_id, profile_id, partner_id, visit_id, patient_record_id, clinic_id, doctor_id, doctor_name,
      visit_date, patient_name, patient_age, patient_sex, phone, address, fulfilment, note, items, rx, source, sent_by, consent_at, consent_how)
    VALUES (${id}, ${kind}, ${acct?.account_id ?? null}, NULL, ${Number(l.partner_id)}, ${v.id}, ${v.patient_id}, ${v.clinic_id ?? null},
      ${v.doctor_id ?? null}, ${v.doctor_name ?? null}, ${v.date ?? null}, ${maybeEncrypt(rec.patient.name || null)},
      ${rec.patient.age == null ? null : Number(rec.patient.age) || null}, ${rec.patient.gender || null},
      ${maybeEncrypt(phone)}, ${maybeEncrypt(address || null)}, ${fulfilment}, ${str(req.body?.note, 300) || null},
      ${JSON.stringify(items)}::jsonb, ${rx ? JSON.stringify(rx) : null}::jsonb, 'doctor', ${me}, NOW(), ${consentHow})`;
  const pid = Number(l.partner_id);
  notifyUser(pid, 'partner_order', { id, kind });
  void sendPush(pid, { title: kind === 'lab' ? `Test order from ${v.doctor_name ?? 'a doctor'}` : `Prescription from ${v.doctor_name ?? 'a doctor'}`, body: 'Tap to open it', link: '/partner/orders', tag: `order:${id}`, urgent: true });
  await addNotification(pid, {
    type: 'partner_order', title: `${kind === 'lab' ? 'Test order' : 'Prescription'} from ${v.doctor_name ?? 'a doctor'}`,
    message: `${items.length} ${kind === 'lab' ? 'test' : 'medicine'}${items.length === 1 ? '' : 's'} · ${FULFIL_LABEL[fulfilment]}`, entityType: 'partner_order', entityId: id, link: '/partner/orders',
  });
  if (l.partner_email) {
    const m = newPartnerOrderEmail({ partnerName: l.p_name, kind, patientName: rec.patient.name || 'A patient', count: items.length, fulfilment: FULFIL_LABEL[fulfilment] });
    sendMail(String(l.partner_email), m.subject, m.html);
  }
  const o = (await orderById(id))!;
  res.status(201).json(orderToApi(o, 'patient'));
}));


// ─── For pharmacies and labs ─────────────────────────────────────────────────
export const partnerSide = Router();
partnerSide.use(requireAuth);
partnerSide.use((req, res, next) => {
  if (req.user!.role !== 'pharmacy' && req.user!.role !== 'lab') { res.status(403).json({ error: 'For pharmacies and labs' }); return; }
  next();
});

partnerSide.get('/', wrap(async (req, res) => {
  const rows = await sql`
    SELECT l.id, l.status, l.created_at, l.linked_at, u.name AS doctor_name, u.specialty, u.phone AS doctor_phone,
           (SELECT c.name FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) AND COALESCE(c.address, '') <> '' ORDER BY c.created_at LIMIT 1) AS clinic,
           (SELECT COUNT(*)::int FROM partner_orders o WHERE o.partner_id = l.partner_id AND o.doctor_id = l.doctor_id AND o.source = 'doctor') AS orders
    FROM doctor_partners l JOIN users u ON u.id = l.doctor_id
    WHERE l.partner_id = ${req.user!.userId} AND l.status IN ('requested', 'linked', 'asked')
    ORDER BY (l.status = 'requested') DESC, l.created_at DESC`;
  res.json(rows.map(r => ({
    id: Number(r.id), status: r.status, doctorName: r.doctor_name ?? '', specialty: r.specialty ?? '', clinic: r.clinic ?? '',
    doctorPhone: r.doctor_phone ?? '', orders: Number(r.orders) || 0, createdAt: r.created_at, linkedAt: r.linked_at ?? null,
  })));
}));

/** Doctors on Vyasa, to ask to work with: nearest first — same city, then the pincode area, then the state, then anywhere. */
partnerSide.get('/doctors', wrap(async (req, res) => {
  const q = str(req.query.q, 80).toLowerCase();
  // Near the shop — or, before it has an address, near the doctors it already works with.
  const [me] = await sql`
    SELECT p.city, p.pincode, p.state,
           (SELECT c.city FROM doctor_partners l JOIN clinics c ON c.id IN (SELECT doctor_clinics(l.doctor_id))
            WHERE l.partner_id = p.user_id AND l.status = 'linked' AND COALESCE(c.city, '') <> '' LIMIT 1) AS doctor_city
    FROM partners p WHERE p.user_id = ${req.user!.userId}`;
  const city = String(me?.city || me?.doctor_city || '').toLowerCase(), pin = String(me?.pincode ?? ''), state = String(me?.state ?? '').toLowerCase();
  const like = `%${q}%`;
  const rows = await sql`
    SELECT * FROM (
      SELECT u.id, u.name, u.specialty, u.degrees, u.city, cl.name AS clinic, cl.city AS clinic_city,
             (SELECT l.status FROM doctor_partners l WHERE l.doctor_id = u.id AND l.partner_id = ${req.user!.userId} AND l.status <> 'removed' LIMIT 1) AS link_status,
             CASE WHEN ${city} <> '' AND lower(COALESCE(cl.city, u.city, '')) = ${city} THEN 0
                  WHEN ${pin} <> '' AND left(COALESCE(cl.pincode, ''), 3) = left(${pin}, 3) THEN 1
                  WHEN ${state} <> '' AND lower(COALESCE(cl.state, u.state, '')) = ${state} THEN 2 ELSE 3 END AS dist
      FROM users u
      LEFT JOIN LATERAL (SELECT c.name, c.city, c.pincode, c.state FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) AND COALESCE(c.address, '') <> '' ORDER BY c.created_at LIMIT 1) cl ON TRUE
      WHERE u.role IN ('doctor', 'clinic_admin') AND u.approval_status = 'approved' AND u.public_profile_enabled IS NOT FALSE
        AND (${q} = '' OR lower(u.name) LIKE ${like} OR lower(COALESCE(u.specialty, '')) LIKE ${like} OR lower(COALESCE(cl.name, '')) LIKE ${like}
             OR lower(COALESCE(cl.city, u.city, '')) LIKE ${like})
    ) d
    ORDER BY d.dist, d.name LIMIT 25`;
  const first = rows[0] ? Number(rows[0].dist) : 3;
  res.json({
    near: q ? '' : first === 0 ? (me?.city || me?.doctor_city || '') : first === 2 ? (me?.state || '') : first === 3 ? 'all of Vyasa' : 'your area',
    results: rows.map(r => ({
      id: Number(r.id), name: r.name ?? '', specialty: r.specialty ?? '', degrees: r.degrees ?? '', clinic: r.clinic ?? '',
      city: r.clinic_city || r.city || '', linkStatus: r.link_status ?? null, nearby: Number(r.dist) <= 1,
    })),
  });
}));

/** Ask a doctor to work with you (they accept). If they had asked first, it's linked at once. */
partnerSide.post('/ask', wrap(async (req, res) => {
  const me = req.user!.userId;
  const [d] = await sql`SELECT id, name FROM users WHERE id = ${Number(req.body?.doctorId)} AND role IN ('doctor', 'clinic_admin') AND approval_status = 'approved'`;
  if (!d) bad('That doctor is not on Vyasa');
  const [p] = await sql`SELECT p.kind, p.name, p.phone, u.email FROM partners p JOIN users u ON u.id = p.user_id WHERE p.user_id = ${me}`;
  const [prev] = await sql`SELECT id, status FROM doctor_partners WHERE doctor_id = ${d.id} AND partner_id = ${me} AND status <> 'removed' LIMIT 1`;
  if (prev?.status === 'linked') bad(`You're already linked with ${d.name}`);
  if (prev?.status === 'asked') bad(`Already asked — waiting for ${d.name}`);
  if (prev?.status === 'requested') {
    await sql`UPDATE doctor_partners SET status = 'linked', linked_at = NOW(), updated_at = NOW() WHERE id = ${prev.id}`;
  } else {
    await sql`
      INSERT INTO doctor_partners (doctor_id, kind, name, phone, email, partner_id, status)
      VALUES (${d.id}, ${p.kind}, ${p.name}, ${digits(p.phone).slice(-10)}, ${p.email ?? ''}, ${me}, 'asked')`;
  }
  await addNotification(Number(d.id), {
    type: 'partner_link', title: prev?.status === 'requested' ? `${p.name} accepted — you can send` : `${p.name} would like to receive your ${p.kind === 'lab' ? 'test orders' : 'prescriptions'}`,
    message: prev?.status === 'requested' ? 'Use “Send to pharmacy / lab” on a prescription' : 'Accept on Pharmacy & lab partners', entityType: 'doctor_partner', entityId: String(me), link: '/app/partners',
  });
  res.status(201).json({ ok: true, linked: prev?.status === 'requested' });
}));

partnerSide.post('/:id/:action(accept|decline)', wrap(async (req, res) => {
  const accept = req.params.action === 'accept';
  const [l] = await sql`
    UPDATE doctor_partners SET status = ${accept ? 'linked' : 'declined'}, linked_at = CASE WHEN ${accept} THEN NOW() ELSE linked_at END, updated_at = NOW()
    WHERE id = ${Number(req.params.id)} AND partner_id = ${req.user!.userId} AND status = 'requested' RETURNING doctor_id, name, kind`;
  if (!l) { res.status(404).json({ error: 'No such request' }); return; }
  await addNotification(Number(l.doctor_id), {
    type: 'partner_link', title: accept ? `${l.name} accepted — you can send ${l.kind === 'lab' ? 'test orders' : 'prescriptions'}` : `${l.name} declined your request`,
    message: accept ? 'Use “Send to pharmacy / lab” on a prescription' : '', entityType: 'doctor_partner', entityId: String(req.params.id), link: '/app/partners',
  });
  res.json({ ok: true });
}));

/** A linked doctor, as the pharmacy / lab needs them: who they are, where and when they see patients, fees — and whether they can be booked. */
async function linkedDoctor(req: Request, id: number) {
  const [l] = await sql`SELECT doctor_id FROM doctor_partners WHERE id = ${id} AND partner_id = ${req.user!.userId} AND status = 'linked'`;
  return l ? Number(l.doctor_id) : null;
}

partnerSide.get('/:id/doctor', wrap(async (req, res) => {
  const docId = await linkedDoctor(req, Number(req.params.id));
  if (!docId) { res.status(404).json({ error: 'Not a doctor you work with' }); return; }
  const [u] = await sql`
    SELECT id, name, specialty, degrees, phone, email, years_experience, languages, profile_slug, public_profile_enabled, accepting_patients,
           consultation_fee, tele_fee, remote_phone, remote_video, bio,
           CASE WHEN profile_photo_url LIKE 'data:%' THEN left(md5(profile_photo_url), 10) END AS photo_v,
           CASE WHEN profile_photo_url LIKE 'data:%' THEN NULL ELSE profile_photo_url END AS photo_url
    FROM users WHERE id = ${docId}`;
  const clinics = await sql`
    SELECT id, name, address, city, pincode, phone, fee, schedule, timings FROM clinics
    WHERE id IN (SELECT doctor_clinics(${docId}::int)) AND COALESCE(address, '') <> '' ORDER BY created_at ASC`;
  const bookable = !!u.profile_slug && u.public_profile_enabled !== false && u.accepting_patients !== false;
  res.json({
    id: Number(u.id), name: u.name ?? '', specialty: u.specialty ?? '', degrees: u.degrees ?? '', phone: u.phone ?? '', email: u.email ?? '',
    experience: u.years_experience ?? null, languages: u.languages ?? '', bio: u.bio ?? '',
    photoUrl: u.photo_url || (u.photo_v && u.public_profile_enabled !== false ? `https://vyasa-os-backend.onrender.com/public/doctor-photo/${u.id}?v=${u.photo_v}` : ''),
    fee: u.consultation_fee == null ? null : Number(u.consultation_fee), teleFee: u.tele_fee == null ? null : Number(u.tele_fee),
    video: !!u.remote_video, phoneConsult: !!u.remote_phone,
    slug: bookable ? u.profile_slug : '', publicUrl: u.profile_slug ? `https://vyasaa.com/dr/${u.profile_slug}` : '', bookable,
    clinics: clinics.map(c => ({
      id: String(c.id), name: c.name ?? '', address: [c.address, c.city, c.pincode].filter(Boolean).join(', '), phone: c.phone ?? '',
      fee: c.fee == null ? null : Number(c.fee), timings: c.timings ?? '',
      days: (Array.isArray(c.schedule) ? c.schedule : []).filter((d: Row) => d?.open).map((d: Row) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][Number(d.day)] ?? '').filter(Boolean),
    })),
  });
}));

/** Book a visit with a linked doctor for a patient at the counter — the doctor and their front desk see who booked it. */
partnerSide.post('/:id/book', wrap(async (req, res) => {
  const docId = await linkedDoctor(req, Number(req.params.id));
  if (!docId) { res.status(404).json({ error: 'Not a doctor you work with' }); return; }
  const [d] = await sql`SELECT profile_slug FROM users WHERE id = ${docId}`;
  const [p] = await sql`SELECT name FROM partners WHERE user_id = ${req.user!.userId}`;
  if (!d?.profile_slug) bad('This doctor does not take bookings on Vyasa yet');
  const r = await bookWithDoctor(String(d.profile_slug), req.body ?? {}, { partnerId: req.user!.userId, partnerName: String(p?.name ?? 'a pharmacy') });
  res.status(r.status).json(r.body);
}));

/** Finish setting up: a password (opened from a login link), and the licence for the Verified badge. */
partnerSide.post('/setup', wrap(async (req, res) => {
  const me = req.user!.userId;
  const kind = req.user!.role as 'pharmacy' | 'lab';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (password) {
    if (password.length < 8) bad('Choose a password of at least 8 characters');
    await sql`UPDATE users SET password_hash = ${await bcrypt.hash(password, 10)}, password_set = true WHERE id = ${me}`;
  }
  const licenceNo = str(req.body?.licenceNo, 80), nablNo = str(req.body?.nablNo, 80);
  if (licenceNo || nablNo) {
    await sql`UPDATE partners SET licence_no = COALESCE(NULLIF(${licenceNo}, ''), licence_no), nabl_no = COALESCE(NULLIF(${nablNo}, ''), nabl_no), updated_at = NOW() WHERE user_id = ${me}`;
    await sql`UPDATE users SET license_number = COALESCE(NULLIF(${licenceNo}, ''), license_number) WHERE id = ${me}`;
  }
  let licenceAdded = false;
  if (req.body?.licenceFile) {
    const doc = readCertificate(req.body.licenceFile, kind === 'lab' ? 'lab licence' : 'drug licence');
    if ('error' in doc) bad(doc.error);
    const cert = doc as Exclude<typeof doc, { error: string }>;
    await recordCertificate(me, await storeCertificate(cert), cert);
    licenceAdded = true;
    // Verification had failed: a corrected licence goes back for review.
    await sql`UPDATE users SET approval_status = 'pending', rejection_reason = NULL WHERE id = ${me} AND approval_status = 'rejected'`;
  }
  if (licenceAdded || licenceNo) {
    const [p] = await sql`SELECT p.name, p.contact_name, p.phone, p.address, p.city, p.pincode, p.licence_no, u.email FROM partners p JOIN users u ON u.id = p.user_id WHERE p.user_id = ${me}`;
    const [sa] = await sql`SELECT email FROM users WHERE role = 'superadmin' LIMIT 1`;
    if (sa?.email && p) {
      const m = newPartnerSignupEmail({ kind, name: `${p.name} — licence added, please verify`, contactName: p.contact_name ?? '', email: p.email ?? '', phone: p.phone ?? '',
        licence: p.licence_no ?? '', address: [p.address, p.city, p.pincode].filter(Boolean).join(', ') });
      sendMail(String(sa.email), m.subject, m.html);
    }
  }
  res.json({ ok: true });
}));

// ─── One-tap login links ─────────────────────────────────────────────────────
export const loginLinkSide = Router();

/**
 * Exchange a login link for a session, within 14 days. Tapped in WhatsApp, a
 * link usually opens in WhatsApp's own browser, which keeps the sign-in to
 * itself; so the same link opens again, up to 3 times in all, for 30 minutes
 * after the first time — enough to move to the phone's real browser — and then
 * never again. Old sign-up invites open the account the same way.
 */
const REOPEN_MINUTES = 30, MAX_OPENS = 3;
loginLinkSide.post('/:token', wrap(async (req, res) => {
  const token = String(req.params.token);
  let userId: number | null = null;
  const [ll] = await sql`
    UPDATE login_links SET used_at = COALESCE(used_at, NOW()), opens = opens + 1
    WHERE token = ${token} AND expires_at > NOW()
      AND (used_at IS NULL OR (used_at > NOW() - make_interval(mins => ${REOPEN_MINUTES}) AND opens < ${MAX_OPENS}))
    RETURNING user_id`;
  if (ll) userId = Number(ll.user_id);
  if (!userId) {
    const [inv] = await sql`SELECT * FROM doctor_partners WHERE token = ${token} AND status = 'invited'`;
    if (inv) {
      const [taken] = await sql`SELECT id, role FROM users WHERE lower(email) = ${String(inv.email ?? '').toLowerCase()}`;
      if (taken) bad('This email already has a Vyasa account — sign in instead');
      userId = await openPartnerAccount(inv.kind, inv.name, digits(inv.phone).slice(-10), String(inv.email ?? '').toLowerCase());
      await sql`UPDATE doctor_partners SET partner_id = ${userId}, status = 'linked', token = NULL, linked_at = NOW() WHERE id = ${inv.id}`;
    }
  }
  if (!userId) { res.status(404).json({ error: 'This link has been used or has expired. Ask the doctor to send it again, or sign in.' }); return; }
  const [u] = await sql`SELECT id, name, email, phone, role, approval_status, clinic_id, password_set FROM users WHERE id = ${userId}`;
  const role = String(u?.role ?? '');
  const partner = ['pharmacy', 'lab'].includes(role);
  // Clinic and hospital staff can be sent a sign-in link too (by their admin or the Vyasa team).
  const staff = ['doctor', 'clinic_admin', 'clinic_manager', 'nurse', 'receptionist', 'pharmacist', 'labtech', 'billing', 'admin'].includes(role);
  if (!u || (!partner && !staff) || !['approved', 'pending', 'rejected'].includes(String(u.approval_status)) || (partner && u.approval_status === 'rejected')) {
    res.status(403).json({ error: 'This account cannot be opened with a link' }); return;
  }
  if (partner) {
    const [own] = await sql`SELECT 1 AS x FROM partners WHERE user_id = ${u.id} AND clinic_id IS NOT NULL`;
    if (own) { res.status(403).json({ error: "This is a clinic's own pharmacy / lab — open it from your own account." }); return; }
  }
  const status = String(u.approval_status);
  const payload: AuthPayload = {
    userId: Number(u.id), email: String(u.email), role, clinicId: partner ? '' : String(u.clinic_id ?? ''), name: String(u.name),
    ...(partner ? { approvalStatus: status } : ['clinic_admin', 'doctor'].includes(role) && status !== 'approved' ? { approvalStatus: status } : {}),
  };
  const { accessToken, refreshToken } = makeTokens(payload);
  await sql`INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (${u.id}, ${refreshToken}, ${new Date(Date.now() + 30 * 86_400_000).toISOString()})`;
  const realEmail = String(u.email ?? '').endsWith('.invalid') ? '' : String(u.email ?? '');
  res.json({ accessToken, refreshToken, passwordSet: u.password_set !== false,
    login: { email: realEmail, phone: String(u.phone ?? '').replace(/\D/g, '').slice(-10) },
    user: { id: Number(u.id), name: u.name, email: u.email, role, clinicId: payload.clinicId, approvalStatus: status } });
}));

// ─── The invite link (no account yet) ────────────────────────────────────────
export const inviteSide = Router();

async function invite(token: string) {
  const [l] = await sql`
    SELECT l.*, u.name AS doctor_name FROM doctor_partners l JOIN users u ON u.id = l.doctor_id
    WHERE l.token = ${token} AND l.status = 'invited'`;
  return l ?? null;
}

inviteSide.get('/:token', wrap(async (req, res) => {
  const l = await invite(String(req.params.token));
  if (!l) { res.status(404).json({ error: 'This invite has been used or withdrawn. Sign in instead, or ask the doctor to invite you again.' }); return; }
  const me = await doctorInfo(Number(l.doctor_id));
  res.json({ kind: l.kind, name: l.name, phone: l.phone ?? '', email: l.email ?? '', doctorName: me.name, clinic: me.clinic });
}));

/** Join from the invite: the account opens at once (signed in); prescriptions flow once the licence is checked. */
inviteSide.post('/:token', wrap(async (req, res) => {
  const l = await invite(String(req.params.token));
  if (!l) { res.status(404).json({ error: 'This invite has been used or withdrawn' }); return; }
  const kind = l.kind as 'pharmacy' | 'lab';
  const email = (str(req.body?.email, 160) || String(l.email ?? '')).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad('Enter a valid email');
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (password.length < 8) bad('Choose a password of at least 8 characters');
  const [taken] = await sql`SELECT id, role FROM users WHERE lower(email) = ${email}`;
  if (taken) {
    if (taken.role === kind) {
      await sql`UPDATE doctor_partners SET partner_id = ${taken.id}, status = 'requested', token = NULL, updated_at = NOW() WHERE id = ${l.id}`;
      bad(`This email already has a ${kind} account on Vyasa — sign in and accept ${l.doctor_name}'s request on your dashboard`);
    }
    bad('This email is already used by another Vyasa account — use your business email');
  }
  let p: ReturnType<typeof cleanPartner>;
  try { p = cleanPartner(kind, { ...req.body, name: str(req.body?.name, 160) || l.name, phone: req.body?.phone || l.phone }); }
  catch (e) { bad(e instanceof Error ? e.message : 'Check the details'); throw e; }
  if (!p.licence_no) bad(kind === 'lab' ? "Enter the lab's licence / registration number" : 'Enter the drug licence number');
  const doc = readCertificate(req.body?.licenceFile, kind === 'lab' ? 'lab licence' : 'drug licence');
  if ('error' in doc) bad(doc.error);
  const cert = doc as Exclude<typeof doc, { error: string }>;
  const key = await storeCertificate(cert);
  const [u] = await sql`
    INSERT INTO users (name, email, password_hash, role, phone, city, state, license_number, approval_status, public_profile_enabled, accepting_patients, show_in_directory, consent_given_at)
    VALUES (${p.name}, ${email}, ${await bcrypt.hash(password, 10)}, ${kind}, ${p.phone}, ${p.city}, ${p.state}, ${p.licence_no}, 'pending', false, false, false, NOW())
    RETURNING id, name, email, role, approval_status`;
  await sql`
    INSERT INTO partners (user_id, kind, name, contact_name, licence_no, nabl_no, gstin, phone, address, city, state, pincode, lat, lng, hours, home_service, radius_km, tests)
    VALUES (${u.id}, ${kind}, ${p.name}, ${p.contact_name}, ${p.licence_no}, ${p.nabl_no}, ${p.gstin}, ${p.phone}, ${p.address}, ${p.city}, ${p.state},
            ${p.pincode}, ${p.lat}, ${p.lng}, ${p.hours}, ${p.home_service}, ${p.radius_km}, ${JSON.stringify(p.tests)}::jsonb)`;
  await recordCertificate(Number(u.id), key, cert);
  await sql`UPDATE doctor_partners SET partner_id = ${u.id}, status = 'linked', token = NULL, linked_at = NOW(), updated_at = NOW() WHERE id = ${l.id}`;
  const [sa] = await sql`SELECT email FROM users WHERE role = 'superadmin' LIMIT 1`;
  if (sa?.email) {
    const m = newPartnerSignupEmail({ kind, name: `${p.name} (invited by ${l.doctor_name})`, contactName: p.contact_name, email, phone: p.phone, licence: p.licence_no ?? '', address: `${p.address}, ${p.city} ${p.pincode}` });
    sendMail(String(sa.email), m.subject, m.html);
  }
  await addNotification(Number(l.doctor_id), {
    type: 'partner_link', title: `${p.name} joined Vyasa from your invite`, message: 'You can send to them once Vyasa has checked their licence (usually within a day)',
    entityType: 'doctor_partner', entityId: String(l.id), link: '/app/partners',
  });
  // Signed in straight away.
  const payload: AuthPayload = { userId: Number(u.id), email, role: kind, clinicId: '', name: String(u.name), approvalStatus: 'pending' };
  const { accessToken, refreshToken } = makeTokens(payload);
  await sql`INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (${u.id}, ${refreshToken}, ${new Date(Date.now() + 30 * 86_400_000).toISOString()})`;
  res.status(201).json({ accessToken, refreshToken, user: { id: Number(u.id), name: u.name, email, role: kind, clinicId: '', approvalStatus: 'pending' } });
}));

/** When Vyasa verifies a partner's licence, the doctors linked to it hear it is verified. */
export async function tellLinkedDoctors(partnerId: number): Promise<void> {
  try {
    const rows = await sql`SELECT l.id, l.doctor_id, l.name, l.kind FROM doctor_partners l WHERE l.partner_id = ${partnerId} AND l.status = 'linked'`;
    for (const r of rows) {
      await addNotification(Number(r.doctor_id), {
        type: 'partner_link', title: `${r.name} is now verified by Vyasa`,
        message: 'Their licence has been checked', entityType: 'doctor_partner', entityId: String(r.id), link: '/app/partners',
      });
    }
  } catch (e) { console.error('[linked doctors]', e); }
}
