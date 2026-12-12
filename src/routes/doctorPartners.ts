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

function linkToApi(l: Row) {
  return {
    id: Number(l.id), kind: l.kind, name: l.name ?? '', phone: l.phone ?? '', email: l.email ?? '',
    status: l.status as 'invited' | 'requested' | 'linked' | 'declined',
    // Linked, but prescriptions wait until Vyasa has checked the licence.
    live: l.status === 'linked' && l.partner_status === 'approved',
    partnerId: l.partner_id == null ? null : Number(l.partner_id), partnerStatus: l.partner_status ?? null,
    address: l.p_address ? [l.p_address, l.p_city].filter(Boolean).join(', ') : '', homeService: !!l.p_home,
    inviteLink: l.token && l.status === 'invited' ? `${APP}/partner-invite/${l.token}` : '',
    createdAt: l.created_at, linkedAt: l.linked_at ?? null,
  };
}

async function doctorInfo(id: number) {
  const [d] = await sql`
    SELECT u.name, (SELECT c.name FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) AND COALESCE(c.address, '') <> '' ORDER BY c.created_at LIMIT 1) AS clinic
    FROM users u WHERE u.id = ${id}`;
  return { name: String(d?.name ?? 'Your doctor'), clinic: String(d?.clinic ?? '') };
}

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

doctorSide.get('/', wrap(async (req, res) => {
  const doc = await ownerDoctor(req);
  const links = await sql`
    SELECT l.*, u.approval_status AS partner_status, p.address AS p_address, p.city AS p_city, p.home_service AS p_home
    FROM doctor_partners l LEFT JOIN users u ON u.id = l.partner_id LEFT JOIN partners p ON p.user_id = l.partner_id
    WHERE l.doctor_id = ${doc} AND l.status <> 'removed' ORDER BY l.created_at DESC`;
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

/** Add a pharmacy / lab by name, phone and email. */
doctorSide.post('/', wrap(async (req, res) => {
  const doc = await ownerDoctor(req);
  const kind = req.body?.kind === 'lab' ? 'lab' : req.body?.kind === 'pharmacy' ? 'pharmacy' : bad('Choose pharmacy or lab');
  const name = str(req.body?.name, 160);
  const email = str(req.body?.email, 160).toLowerCase();
  const phone = digits(req.body?.phone).slice(-10);
  if (name.length < 2) bad(`Enter the ${kind}'s name`);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad('Enter their email — the invite goes there');
  if (phone.length !== 10) bad('Enter their 10-digit mobile number');
  const [dup] = await sql`SELECT id FROM doctor_partners WHERE doctor_id = ${doc} AND kind = ${kind} AND lower(email) = ${email} AND status <> 'removed'`;
  if (dup) bad(`You've already added this ${kind}`);
  // Already on Vyasa? Then it's a request they accept.
  const [existing] = await sql`
    SELECT u.id, u.role FROM users u LEFT JOIN partners p ON p.user_id = u.id
    WHERE u.role = ${kind} AND (lower(u.email) = ${email} OR (p.phone IS NOT NULL AND right(p.phone, 10) = ${phone})) LIMIT 1`;
  const me = await doctorInfo(doc);
  const token = existing ? null : randomBytes(18).toString('base64url');
  const [l] = await sql`
    INSERT INTO doctor_partners (doctor_id, kind, name, phone, email, partner_id, status, token)
    VALUES (${doc}, ${kind}, ${name}, ${phone}, ${email}, ${existing ? Number(existing.id) : null}, ${existing ? 'requested' : 'invited'}, ${token})
    RETURNING *`;
  const link = existing ? `${APP}/partner` : `${APP}/partner-invite/${token}`;
  const m = partnerInviteEmail({ partnerName: name, kind, doctorName: me.name, clinicName: me.clinic, link, existing: !!existing });
  sendMail(email, m.subject, m.html);
  if (existing) {
    await addNotification(Number(existing.id), {
      type: 'partner_link', title: `${me.name} wants to send you ${kind === 'lab' ? 'test orders' : 'prescriptions'}`,
      message: 'Accept on your dashboard to start receiving them', entityType: 'doctor_partner', entityId: String(l.id), link: '/partner',
    });
  }
  res.status(201).json({
    link: linkToApi(l),
    // Ready to send on WhatsApp too.
    whatsapp: `Hello ${name}, this is ${me.name}${me.clinic ? ` (${me.clinic})` : ''}. I'd like to send my patients' ${kind === 'lab' ? 'test orders' : 'prescriptions'} to you through Vyasa — you'll see each one exactly as I wrote it and can mark it ${kind === 'lab' ? 'done and upload the report' : 'dispensed or delivered'}. ${existing ? 'Please accept my request in your Vyasa app' : 'Join here (free)'}: ${link}`,
  });
}));

doctorSide.post('/:id/resend', wrap(async (req, res) => {
  const doc = await ownerDoctor(req);
  const [l] = await sql`SELECT * FROM doctor_partners WHERE id = ${Number(req.params.id)} AND doctor_id = ${doc} AND status IN ('invited', 'requested')`;
  if (!l) { res.status(404).json({ error: 'Nothing to resend' }); return; }
  const me = await doctorInfo(doc);
  const link = l.status === 'invited' ? `${APP}/partner-invite/${l.token}` : `${APP}/partner`;
  const m = partnerInviteEmail({ partnerName: l.name, kind: l.kind, doctorName: me.name, clinicName: me.clinic, link, existing: l.status === 'requested' });
  if (l.email) sendMail(String(l.email), m.subject, m.html);
  await sql`UPDATE doctor_partners SET updated_at = NOW() WHERE id = ${l.id}`;
  res.json({ ok: true });
}));

doctorSide.delete('/:id', wrap(async (req, res) => {
  const doc = await ownerDoctor(req);
  await sql`UPDATE doctor_partners SET status = 'removed', token = NULL, updated_at = NOW() WHERE id = ${Number(req.params.id)} AND doctor_id = ${doc}`;
  res.json({ ok: true });
}));

/** What was sent from one prescription, for the visit screen. */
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

/** Send a prescription's medicines (pharmacy) or tests (lab) to a linked partner — with the patient's agreement. */
doctorSide.post('/send', wrap(async (req, res) => {
  const me = req.user!.userId;
  const doc = await ownerDoctor(req);
  if (req.body?.consent !== true) bad('Ask the patient first, then tick that they agreed');
  const [l] = await sql`
    SELECT l.*, u.approval_status AS partner_status, u.email AS partner_email, p.name AS p_name, p.home_service, p.tests AS p_tests
    FROM doctor_partners l JOIN users u ON u.id = l.partner_id JOIN partners p ON p.user_id = l.partner_id
    WHERE l.id = ${Number(req.body?.linkId)} AND l.doctor_id = ${doc} AND l.status = 'linked'`;
  if (!l) bad('Choose one of your linked partners');
  if (l.partner_status !== 'approved') bad(`${l.p_name} is waiting for its licence check — you can send once Vyasa has approved it`);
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
    WHERE l.partner_id = ${req.user!.userId} AND l.status IN ('requested', 'linked')
    ORDER BY (l.status = 'requested') DESC, l.created_at DESC`;
  res.json(rows.map(r => ({
    id: Number(r.id), status: r.status, doctorName: r.doctor_name ?? '', specialty: r.specialty ?? '', clinic: r.clinic ?? '',
    doctorPhone: r.doctor_phone ?? '', orders: Number(r.orders) || 0, createdAt: r.created_at, linkedAt: r.linked_at ?? null,
  })));
}));

partnerSide.post('/:id/:action(accept|decline)', wrap(async (req, res) => {
  const accept = req.params.action === 'accept';
  const [l] = await sql`
    UPDATE doctor_partners SET status = ${accept ? 'linked' : 'declined'}, linked_at = CASE WHEN ${accept} THEN NOW() ELSE linked_at END, updated_at = NOW()
    WHERE id = ${Number(req.params.id)} AND partner_id = ${req.user!.userId} AND status = 'requested' RETURNING doctor_id, name, kind`;
  if (!l) { res.status(404).json({ error: 'No such request' }); return; }
  await addNotification(Number(l.doctor_id), {
    type: 'partner_link', title: accept ? `${l.name} accepted — you can send ${l.kind === 'lab' ? 'test orders' : 'prescriptions'}` : `${l.name} declined your request`,
    message: accept ? 'Use “Send to partner” on a prescription' : '', entityType: 'doctor_partner', entityId: String(req.params.id), link: '/app/partners',
  });
  res.json({ ok: true });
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

/** When Vyasa approves a partner's licence, the doctors linked to it hear they can send now. */
export async function tellLinkedDoctors(partnerId: number): Promise<void> {
  try {
    const rows = await sql`SELECT l.id, l.doctor_id, l.name, l.kind FROM doctor_partners l WHERE l.partner_id = ${partnerId} AND l.status = 'linked'`;
    for (const r of rows) {
      await addNotification(Number(r.doctor_id), {
        type: 'partner_link', title: `${r.name} is approved — you can send ${r.kind === 'lab' ? 'test orders' : 'prescriptions'} now`,
        message: 'Use “Send to partner” on a prescription', entityType: 'doctor_partner', entityId: String(r.id), link: '/app/partners',
      });
    }
  } catch (e) { console.error('[linked doctors]', e); }
}
