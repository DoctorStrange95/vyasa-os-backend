import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import sql from '../db';
import { requireAuth, AuthPayload, setBlocked } from '../middleware/auth';
import { cleanPartner } from './portal';
import { makeTokens, logLoginSession } from './auth';
import { newPartnerSignupEmail, sendMail, teamEmail } from '../lib/mailer';
import { addNotification } from '../lib/notify';
import { notifyUser } from '../lib/realtime';
import { myClinics, actorLevel, MANAGER_ROLES, USE_ROLES } from '../lib/partnerStaff';
import { readCertificate, storeCertificate, recordCertificate } from '../lib/regCertificate';

// ─── A clinic's own pharmacy and lab ─────────────────────────────────────────
// The clinic admin opens a pharmacy and/or lab for their clinic. Each is a full
// partner account (orders, quotes, stock, GST bills, tests, analytics) at the
// clinic's address, linked to the clinic. It has no login of its own: the
// clinic's pharmacist / lab tech / admin switch into it. Patients nearby see it
// once the super admin has approved its licence, like any pharmacy or lab.
// A licence number and a photo / scan of the licence are required; the super
// admin sees which clinic and doctor each one belongs to before approving.

const router = Router();
router.use(requireAuth);

const ADMIN_ROLES = MANAGER_ROLES;

/** Clinics where this person may open a pharmacy / lab: ones they own, or run as clinic admin / manager. */
async function clinicsICanAddTo(userId: number, role: string): Promise<string[]> {
  const owned = (await sql`SELECT id FROM clinics WHERE owner_id = ${userId}`).map(r => String(r.id));
  return ADMIN_ROLES.includes(role) ? [...new Set([...owned, ...(await myClinics(userId))])] : owned;
}

router.get('/', async (req: Request, res: Response) => {
  const me = req.user!.userId;
  try {
    const ids = await myClinics(me);
    const clinics = ids.length ? await sql`
      SELECT id, name, address, city, state, pincode, phone, (lat IS NOT NULL) AS pinned FROM clinics WHERE id = ANY(${ids}::text[]) ORDER BY created_at ASC` : [];
    const partners = ids.length ? await sql`
      SELECT p.user_id, p.kind, p.name, p.clinic_id, p.licence_no, p.nabl_no, p.hours, p.home_service, p.patient_orders, u.approval_status, u.rejection_reason,
        (SELECT COUNT(*)::int FROM partner_orders o WHERE o.partner_id = p.user_id AND o.status = 'sent') AS waiting
      FROM partners p JOIN users u ON u.id = p.user_id WHERE p.clinic_id = ANY(${ids}::text[])` : [];
    const canAdd = new Set(await clinicsICanAddTo(me, req.user!.role));
    res.json({
      canCreate: canAdd.size > 0,
      clinics: clinics.map(c => ({ id: c.id, name: c.name ?? 'Clinic', address: [c.address, c.city, c.pincode].filter(Boolean).join(', '),
        ready: !!(c.address && c.city && c.pincode), canAdd: canAdd.has(String(c.id)) })),
      partners: partners
        .filter(p => USE_ROLES[p.kind as 'pharmacy' | 'lab']?.includes(req.user!.role))
        .map(p => ({ id: Number(p.user_id), kind: p.kind, name: p.name, clinicId: p.clinic_id, licence: p.licence_no ?? '', nabl: p.nabl_no ?? '', hours: p.hours ?? '',
          homeService: !!p.home_service, patientOrders: p.patient_orders !== false, canManage: canAdd.has(String(p.clinic_id)), status: p.approval_status, rejectionReason: p.rejection_reason ?? '', waiting: Number(p.waiting) || 0 })),
    });
  } catch (e) { console.error('[clinic partners]', e); res.status(500).json({ error: 'Could not load' }); }
});

router.post('/', async (req: Request, res: Response) => {
  const me = req.user!.userId;
  const kind = req.body?.kind === 'lab' ? 'lab' : req.body?.kind === 'pharmacy' ? 'pharmacy' : null;
  const clinicId = typeof req.body?.clinicId === 'string' ? req.body.clinicId : '';
  if (!kind) { res.status(400).json({ error: 'Choose pharmacy or lab' }); return; }
  try {
    if (!(await clinicsICanAddTo(me, req.user!.role)).includes(clinicId)) {
      res.status(403).json({ error: 'Only the doctor who owns this clinic or its clinic admin can add a pharmacy or lab' }); return;
    }
    const [exists] = await sql`SELECT 1 FROM partners WHERE clinic_id = ${clinicId} AND kind = ${kind}`;
    if (exists) { res.status(409).json({ error: `This clinic already has a ${kind}` }); return; }
    const [c] = await sql`SELECT name, address, city, state, pincode, phone, lat, lng FROM clinics WHERE id = ${clinicId}`;
    if (!c?.address || !c?.city || !c?.pincode) { res.status(400).json({ error: "Add your clinic's full address and pincode first (Settings → My Clinics)" }); return; }
    const [owner] = await sql`SELECT name, phone FROM users WHERE id = ${me}`;
    let partner: ReturnType<typeof cleanPartner>;
    try {
      partner = cleanPartner(kind, {
        name: req.body?.name || `${c.name} ${kind === 'lab' ? 'Lab' : 'Pharmacy'}`,
        contactName: req.body?.contactName || owner?.name || '',
        phone: req.body?.phone || c.phone || owner?.phone || '',
        licenceNo: req.body?.licenceNo, nablNo: req.body?.nablNo, gstin: req.body?.gstin,
        address: c.address, city: c.city, state: c.state, pincode: c.pincode, lat: c.lat, lng: c.lng,
        hours: req.body?.hours, homeService: req.body?.homeService === true, radiusKm: req.body?.radiusKm,
      }, { pinOptional: true });
    } catch (e) { res.status(400).json({ error: e instanceof Error ? e.message : 'Check the details' }); return; }
    // A licence is required for both, so the super admin can verify it.
    if (kind === 'pharmacy' && !partner.licence_no) { res.status(400).json({ error: 'Enter the drug licence number' }); return; }
    if (kind === 'lab' && !partner.licence_no) { res.status(400).json({ error: "Enter the lab's licence / clinical establishment registration number" }); return; }
    const doc = readCertificate(req.body?.licenceFile, kind === 'lab' ? 'lab licence' : 'drug licence');
    if ('error' in doc) { res.status(400).json({ error: doc.error }); return; }
    let docKey: string;
    try { docKey = await storeCertificate(doc); }
    catch (e) { console.error('[clinic partner licence upload]', e); res.status(503).json({ error: 'Could not save the licence file — please try again' }); return; }

    const email = `${kind}.${clinicId.replace(/[^a-z0-9_-]/gi, '')}.${Date.now().toString(36)}@clinic-partner.invalid`;
    const hash = await bcrypt.hash(randomUUID(), 10); // no password login: staff switch in
    const [u] = await sql`
      INSERT INTO users (name, email, password_hash, role, phone, city, state, license_number, approval_status, public_profile_enabled, accepting_patients, show_in_directory)
      VALUES (${partner.name}, ${email}, ${hash}, ${kind}, ${partner.phone}, ${partner.city}, ${partner.state}, ${partner.licence_no ?? partner.nabl_no}, 'pending', false, false, false)
      RETURNING id`;
    await sql`
      INSERT INTO partners (user_id, kind, name, contact_name, licence_no, nabl_no, gstin, phone, address, city, state, pincode, lat, lng, hours, home_service, radius_km, tests, clinic_id, added_by, patient_orders)
      VALUES (${u.id}, ${kind}, ${partner.name}, ${partner.contact_name}, ${partner.licence_no}, ${partner.nabl_no}, ${partner.gstin},
              ${partner.phone}, ${partner.address}, ${partner.city}, ${partner.state}, ${partner.pincode}, ${partner.lat}, ${partner.lng},
              ${partner.hours}, ${partner.home_service}, ${partner.radius_km}, '[]'::jsonb, ${clinicId}, ${me}, false)`;
    await recordCertificate(Number(u.id), docKey, doc);
    // Linked with the clinic's owner (and whoever opened it, if a doctor) at once — no request to accept.
    await sql`
      INSERT INTO doctor_partners (doctor_id, kind, name, phone, email, partner_id, status, linked_at)
      SELECT d.id, ${kind}, ${partner.name}, ${partner.phone}, ${email}, ${u.id}, 'linked', NOW()
      FROM users d
      WHERE d.id IN (SELECT owner_id FROM clinics WHERE id = ${clinicId}) OR (d.id = ${me} AND d.role IN ('doctor', 'clinic_admin'))`;
    const [sa] = await sql`SELECT email FROM users WHERE role = 'superadmin' LIMIT 1`;
    if (sa?.email) {
      const m = newPartnerSignupEmail({ kind, name: `${partner.name} — ${c.name ?? 'clinic'}'s own ${kind}`, contactName: partner.contact_name, email: `added by ${owner?.name ?? 'the clinic'}`, phone: partner.phone,
        licence: partner.licence_no ?? partner.nabl_no ?? '', address: `${partner.address}, ${partner.city} ${partner.pincode}` });
      sendMail(String(sa.email), m.subject, m.html);
    }
    res.status(201).json({ id: Number(u.id) });
  } catch (e) { console.error('[clinic partner create]', e); res.status(500).json({ error: 'Could not open it' }); }
});

/**
 * Delete (close) the clinic's own pharmacy / lab. Not while orders are open.
 * Anyone working in it is signed out; doctors' links end; patients stop
 * seeing it. Past orders stay on record. The clinic can open a new one.
 */
router.delete('/:id', async (req: Request, res: Response) => {
  const me = req.user!.userId;
  try {
    const [p] = await sql`SELECT p.user_id, p.kind, p.name, p.clinic_id FROM partners p WHERE p.user_id = ${Number(req.params.id)} AND p.clinic_id IS NOT NULL`;
    if (!p || !(await clinicsICanAddTo(me, req.user!.role)).includes(String(p.clinic_id))) {
      res.status(403).json({ error: 'Only the doctor who owns this clinic or its clinic admin can delete it' }); return;
    }
    const [{ n }] = await sql`
      SELECT COUNT(*)::int AS n FROM partner_orders
      WHERE partner_id = ${p.user_id} AND status IN ('sent', 'quoted', 'confirmed', 'ready', 'out_for_delivery', 'sample_collected')`;
    if (n > 0) {
      res.status(409).json({ error: `${p.name} has ${n} open order${n === 1 ? '' : 's'} — finish or decline ${n === 1 ? 'it' : 'them'} first` }); return;
    }
    await sql`UPDATE partners SET clinic_id = NULL, updated_at = NOW() WHERE user_id = ${p.user_id}`;
    await sql`UPDATE users SET approval_status = 'suspended', rejection_reason = 'Closed by the clinic' WHERE id = ${p.user_id}`;
    await sql`DELETE FROM refresh_tokens WHERE user_id = ${p.user_id}`;
    await sql`UPDATE doctor_partners SET status = 'removed', updated_at = NOW() WHERE partner_id = ${p.user_id} AND status <> 'removed'`;
    setBlocked(Number(p.user_id), true);
    res.json({ ok: true });
  } catch (e) { console.error('[clinic partner delete]', e); res.status(500).json({ error: 'Could not delete it' }); }
});

/** The clinic admin decides whether its own pharmacy / lab takes orders from patients (nearby search, uploads, test bookings). */
router.post('/:id/patient-orders', async (req: Request, res: Response) => {
  const me = req.user!.userId;
  const on = req.body?.on === true;
  try {
    const [p] = await sql`SELECT user_id, clinic_id, name FROM partners WHERE user_id = ${Number(req.params.id)} AND clinic_id IS NOT NULL`;
    if (!p || !(await clinicsICanAddTo(me, req.user!.role)).includes(String(p.clinic_id))) {
      res.status(403).json({ error: 'Only the clinic owner or its admin can change this' }); return;
    }
    await sql`UPDATE partners SET patient_orders = ${on}, updated_at = NOW() WHERE user_id = ${p.user_id}`;
    res.json({ ok: true, patientOrders: on });
  } catch (e) { console.error('[clinic partner patient orders]', e); res.status(500).json({ error: 'Could not change it' }); }
});

/** Switch into the clinic pharmacy / lab (a normal pharmacy/lab session). */
router.post('/:id/switch', async (req: Request, res: Response) => {
  const me = req.user!.userId;
  try {
    const [p] = await sql`
      SELECT p.user_id, p.kind, p.name, p.clinic_id, u.email, u.approval_status FROM partners p JOIN users u ON u.id = p.user_id
      WHERE p.user_id = ${Number(req.params.id)} AND p.clinic_id IS NOT NULL`;
    if (!p || !(await myClinics(me)).includes(String(p.clinic_id)) || !USE_ROLES[p.kind as 'pharmacy' | 'lab'].includes(req.user!.role)) {
      res.status(403).json({ error: 'Not your clinic' }); return;
    }
    const level = await actorLevel(me, Number(p.user_id));
    if (!level) { res.status(403).json({ error: 'Not your clinic' }); return; }
    const actorName = String(req.user!.name ?? '');
    const payload: AuthPayload = { userId: Number(p.user_id), email: String(p.email), role: String(p.kind), clinicId: '', name: String(p.name), approvalStatus: String(p.approval_status),
      actorId: me, actorName, actorLevel: level };
    const { accessToken, refreshToken } = makeTokens(payload);
    await sql`INSERT INTO refresh_tokens (user_id, token, expires_at, actor_id, actor_name) VALUES (${p.user_id}, ${refreshToken}, ${new Date(Date.now() + 30 * 86_400_000).toISOString()}, ${me}, ${actorName})`;
    logLoginSession(req, { id: Number(p.user_id), name: `${p.name} (by ${req.user!.name})`, email: String(p.email), role: String(p.kind) }).catch(() => {});
    res.json({ accessToken, refreshToken, actingAs: { name: actorName, level }, user: { id: Number(p.user_id), name: p.name, email: p.email, role: p.kind, clinicId: '', approvalStatus: p.approval_status } });
  } catch (e) { console.error('[clinic partner switch]', e); res.status(500).json({ error: 'Could not open it' }); }
});

export default router;

/** A new order at a clinic pharmacy / lab: alert the clinic's people who run it. */
export async function alertClinicTeam(partnerUserId: number, orderId: string): Promise<void> {
  try {
    const [p] = await sql`SELECT kind, name, clinic_id FROM partners WHERE user_id = ${partnerUserId} AND clinic_id IS NOT NULL`;
    if (!p) return;
    const roles = USE_ROLES[p.kind as 'pharmacy' | 'lab'];
    const team = await sql`
      SELECT id FROM users WHERE approval_status = 'approved' AND role = ANY(${roles}::text[])
        AND (clinic_id = ${p.clinic_id} OR id IN (SELECT owner_id FROM clinics WHERE id = ${p.clinic_id}))`;
    for (const t of team) {
      notifyUser(Number(t.id), 'partner_order', { id: orderId, kind: p.kind });
      await addNotification(Number(t.id), {
        type: 'clinic_partner_order', title: `New ${p.kind === 'lab' ? 'test booking' : 'prescription order'} at ${p.name}`,
        message: 'Open the clinic workspace to send a quote', entityType: 'partner_order', entityId: orderId, link: '/app/clinic-partners',
      });
    }
  } catch (e) { console.error('[clinic partner alert]', e); }
}

/** The super admin approved / rejected a clinic's pharmacy or lab: tell the clinic's owner and whoever added it. */
export async function tellClinicDecision(partnerUserId: number, decision: 'approved' | 'rejected', reason = ''): Promise<void> {
  try {
    const [p] = await sql`
      SELECT p.kind, p.name, c.name AS clinic_name, c.owner_id, p.added_by FROM partners p JOIN clinics c ON c.id = p.clinic_id
      WHERE p.user_id = ${partnerUserId}`;
    if (!p) return;
    const what = p.kind === 'lab' ? 'lab' : 'pharmacy';
    const title = decision === 'approved' ? `Your clinic ${what} is approved` : `Your clinic ${what} was not approved`;
    const text = decision === 'approved'
      ? `${p.name} at ${p.clinic_name} passed the licence check. Patients nearby can now find it and send ${what === 'lab' ? 'test bookings' : 'prescription orders'}. Open Clinic pharmacy & lab in Vyasa to start.`
      : `${p.name} at ${p.clinic_name} could not be approved.${reason ? ` Reason: ${reason}.` : ''} Reply to this email or contact the Vyasa team to fix the details.`;
    const ids = [...new Set([p.owner_id, p.added_by].filter(Boolean).map(Number))];
    for (const id of ids) {
      await addNotification(id, { type: 'clinic_partner_status', title, message: text, entityType: 'partner', entityId: String(partnerUserId), link: '/app/clinic-partners' });
      const [u] = await sql`SELECT email FROM users WHERE id = ${id}`;
      if (u?.email) sendMail(String(u.email), title, teamEmail(title, text));
    }
  } catch (e) { console.error('[clinic partner decision]', e); }
}
