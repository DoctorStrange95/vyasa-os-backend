import { Router, Request, Response } from 'express';
import sql from '../db';
import { requireAuth, requireSuperAdmin } from '../middleware/auth';
import { certificateRequestEmail, sendReplyableMail, teamEmail } from '../lib/mailer';
import { fileLink } from '../lib/storage';
import { forgetDirectory } from './public';

// ─── CRM: Approvals ──────────────────────────────────────────────────────────
// Everyone who signed up to work on Vyasa (doctors, clinic staff, pharmacies,
// labs) with every detail needed to verify them. Approve / reject / block use
// the existing /admin/users/:id/... actions, which also send the emails.
const router = Router();
router.use(requireAuth);
router.use(requireSuperAdmin);

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const CERT = 'VERIFY_REGISTRATION'; // same name the classic screen logs, so history carries over
const regKey = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

async function loadApplicants() {
  return sql`
    SELECT u.id, u.name, u.email, u.role, u.specialty, u.degrees, u.phone,
           u.reg_number, u.license_number, u.medical_council, u.reg_state,
           u.state, u.city, u.approval_status, u.rejection_reason, u.created_at, u.approved_at, u.rejected_at,
           (SELECT MAX(logged_in_at) FROM login_sessions s WHERE s.user_id = u.id) AS last_login,
           (SELECT COUNT(*)::int FROM login_sessions s WHERE s.user_id = u.id) AS logins,
           (SELECT MAX(sent_at) FROM email_logs e WHERE e.recipient_id = u.id AND e.template_name = 'VERIFY_REGISTRATION') AS proof_asked_at,
           (SELECT COUNT(*)::int FROM email_logs e WHERE e.recipient_id = u.id) AS emails,
           (SELECT d.uploaded_at FROM doctor_documents d WHERE d.user_id = u.id AND d.kind = 'registration' ORDER BY d.uploaded_at DESC LIMIT 1) AS cert_at,
           (SELECT c.name FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) ORDER BY c.created_at ASC LIMIT 1) AS clinic_name,
           pt.kind AS partner_kind, pt.name AS partner_name, pt.contact_name AS partner_contact, pt.address AS partner_address,
           pt.pincode AS partner_pincode, pt.public_hidden AS partner_hidden, pt.gstin AS partner_gstin, pt.nabl_no AS partner_nabl, pt.licence_no AS partner_licence,
           -- Staff and doctors joining a clinic are approved by that clinic, not the super admin.
           (u.role NOT IN ('clinic_admin', 'clinic_manager', 'pharmacy', 'lab')) AS clinic_decides,
           COALESCE(NULLIF(u.invited_clinic_name, ''), (SELECT c.name FROM clinics c WHERE c.id = u.clinic_id)) AS joining_clinic,
           (SELECT i.name FROM users i WHERE i.id = u.invited_by_user_id) AS invited_by_name,
           pt.clinic_id AS partner_clinic_id, pc.name AS partner_clinic_name,
           concat_ws(', ', pc.address, pc.city, pc.pincode) AS partner_clinic_address,
           po.id AS clinic_owner_id, po.name AS clinic_owner_name, po.approval_status AS clinic_owner_status,
           COALESCE(po.license_number, po.reg_number) AS clinic_owner_reg, po.medical_council AS clinic_owner_council,
           pa.id AS added_by_id, pa.name AS added_by_name, pa.role AS added_by_role,
           (SELECT json_agg(json_build_object('id', cp.user_id, 'kind', cp.kind, 'name', cp.name, 'status', cu.approval_status) ORDER BY cp.kind)
              FROM partners cp JOIN users cu ON cu.id = cp.user_id
              WHERE cp.clinic_id IS NOT NULL AND cp.clinic_id IN (SELECT doctor_clinics(u.id))) AS clinic_partners,
           -- The hospital / clinic organisation this person belongs to (its admin is the parent profile).
           og.id AS org_id, og.name AS org_name, og.type AS org_type,
           (SELECT m.id FROM users m WHERE m.org_id = u.org_id AND m.role = 'clinic_manager' AND m.approval_status <> 'deleted' ORDER BY m.id LIMIT 1) AS org_admin_id,
           CASE WHEN u.role = 'clinic_manager' AND u.org_id IS NOT NULL THEN
             (SELECT json_agg(json_build_object('id', d.id, 'name', d.name, 'reg', COALESCE(NULLIF(d.license_number, ''), d.reg_number),
                                                'specialty', d.specialty, 'status', d.approval_status) ORDER BY d.name)
                FROM org_members om JOIN users d ON d.id = om.user_id
                WHERE om.org_id = u.org_id AND d.id <> u.id AND d.role IN ('doctor', 'clinic_admin') AND d.approval_status <> 'deleted')
           END AS org_doctors
    FROM users u
    LEFT JOIN organizations og ON og.id = u.org_id
    LEFT JOIN partners pt ON pt.user_id = u.id
    LEFT JOIN clinics pc ON pc.id = pt.clinic_id
    LEFT JOIN users po ON po.id = pc.owner_id
    LEFT JOIN users pa ON pa.id = pt.added_by
    WHERE u.role NOT IN ('patient', 'superadmin') AND u.approval_status <> 'deleted'
    ORDER BY u.created_at DESC`;
}

type Row = Record<string, any>;
const group = (r: Row) => (r.role === 'pharmacy' || r.role === 'lab' ? r.role : ['doctor', 'clinic_admin'].includes(r.role) ? 'doctor' : 'staff');

function toApi(r: Row, sameReg: Map<string, Row[]>) {
  const reg = r.license_number || r.reg_number || '';
  const twins = reg && regKey(reg).length >= 3 ? (sameReg.get(regKey(reg)) ?? []).filter(x => x.id !== r.id) : [];
  return {
    id: Number(r.id), name: r.name ?? '', email: r.email ?? '', phone: r.phone ?? '', role: r.role, group: group(r),
    status: r.approval_status ?? 'pending', rejectionReason: r.rejection_reason ?? '',
    specialty: r.specialty ?? '', degrees: r.degrees ?? '',
    regNumber: reg, medicalCouncil: r.medical_council ?? '', regState: r.reg_state ?? '',
    city: r.city ?? '', state: r.state ?? '', clinicName: r.clinic_name ?? '',
    joinedAt: r.created_at, approvedAt: r.approved_at, rejectedAt: r.rejected_at,
    lastLogin: r.last_login, logins: Number(r.logins) || 0, emails: Number(r.emails) || 0, proofAskedAt: r.proof_asked_at,
    sameRegAs: twins.map(x => ({ id: Number(x.id), name: x.name ?? '', status: x.approval_status ?? '' })),
    // Belongs to a hospital / clinic: the parent profile (its admin) and, for the admin, its doctors.
    hospital: r.org_id ? {
      id: String(r.org_id), name: r.org_name ?? '', type: r.org_type === 'clinic' ? 'clinic' : 'hospital',
      adminId: r.org_admin_id ? Number(r.org_admin_id) : null, isAdmin: r.role === 'clinic_manager',
      doctors: Array.isArray(r.org_doctors) ? r.org_doctors.map((d: Row) => ({ id: Number(d.id), name: d.name ?? '', reg: d.reg ?? '', specialty: d.specialty ?? '', status: d.status ?? '' })) : [],
    } : null,
    certificateAt: r.cert_at ?? null,
    clinicDecides: !!r.clinic_decides, joiningClinic: r.joining_clinic ?? '', invitedByName: r.invited_by_name ?? '',
    partner: r.partner_kind ? {
      kind: r.partner_kind, name: r.partner_name ?? '', contact: r.partner_contact ?? '', address: r.partner_address ?? '',
      pincode: r.partner_pincode ?? '', gstin: r.partner_gstin ?? '', nabl: r.partner_nabl ?? '', licence: r.partner_licence ?? '',
      // Shown on www.vyasaa.com, in patients' "near me" lists and in doctors' search (an independent shop).
      listed: r.partner_hidden !== true,
      // A clinic's own pharmacy / lab: whose clinic it is and who added it
      clinic: r.partner_clinic_id ? {
        id: String(r.partner_clinic_id), name: r.partner_clinic_name ?? '', address: r.partner_clinic_address ?? '',
        owner: r.clinic_owner_id ? { id: Number(r.clinic_owner_id), name: r.clinic_owner_name ?? '', status: r.clinic_owner_status ?? '',
          reg: r.clinic_owner_reg ?? '', council: r.clinic_owner_council ?? '' } : null,
        addedBy: r.added_by_id ? { id: Number(r.added_by_id), name: r.added_by_name ?? '', role: r.added_by_role ?? '' } : null,
      } : null,
    } : null,
    // A doctor's clinic pharmacy / lab
    clinicPartners: Array.isArray(r.clinic_partners) ? r.clinic_partners.map((c: Row) => ({ id: Number(c.id), kind: c.kind, name: c.name ?? '', status: c.status ?? '' })) : [],
  };
}

router.get('/', async (_req: Request, res: Response) => {
  try {
    const rows = await loadApplicants();
    const sameReg = new Map<string, Row[]>();
    for (const r of rows) {
      const k = regKey(r.license_number || r.reg_number);
      if (k.length >= 3) sameReg.set(k, [...(sameReg.get(k) ?? []), r]);
    }
    res.json(rows.map(r => toApi(r, sameReg)));
  } catch (e) { console.error('[crm approvals]', e); res.status(500).json({ error: 'Could not load approvals' }); }
});

/** Show or hide an independent pharmacy / lab on the public pages and in patients' "near me" lists. Sign-in and links stay. */
router.post('/:id/listed', async (req: Request, res: Response) => {
  try {
    const show = req.body?.show === true;
    const [u] = await sql`
      UPDATE partners SET public_hidden = ${!show}
      WHERE user_id = ${Number(req.params.id)} AND clinic_id IS NULL
      RETURNING user_id`;
    if (!u) { res.status(404).json({ error: 'Only an independent pharmacy or lab can be shown or hidden here' }); return; }
    forgetDirectory();
    res.json({ ok: true, listed: show });
  } catch (e) { console.error('[crm approvals listed]', e); res.status(500).json({ error: 'Could not change that' }); }
});

/** Waiting count for the menu badge. */
router.get('/count', async (_req: Request, res: Response) => {
  try {
    // Only what the super admin decides: doctors' own practices, clinics' managers, pharmacies and labs.
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE approval_status = 'pending' AND role IN ('clinic_admin', 'clinic_manager', 'pharmacy', 'lab')`;
    res.json({ pending: n });
  } catch (e) { console.error('[crm approvals count]', e); res.status(500).json({ error: 'Could not count' }); }
});

/**
 * Ask waiting doctors for their registration certificate (replies reach the
 * team inbox). With no ids: every waiting doctor not asked in the last 2 days.
 */
router.post('/request-proof', async (req: Request, res: Response) => {
  const ids = Array.isArray(req.body?.ids) ? (req.body.ids as unknown[]).map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 500) : null;
  try {
    const rows = (await loadApplicants()).filter(r =>
      r.approval_status === 'pending' && group(r) === 'doctor' && !r.clinic_decides && r.email && !r.cert_at
      && (ids ? ids.includes(Number(r.id)) : !r.proof_asked_at || Date.now() - new Date(r.proof_asked_at).getTime() > 2 * 86_400_000));
    let sent = 0; const failed: string[] = [];
    for (const r of rows) {
      const m = certificateRequestEmail(String(r.name));
      try {
        await sendReplyableMail(String(r.email), m.subject, m.html);
        await sql`
          INSERT INTO email_logs (sent_by, recipient_id, recipient_email, recipient_name, template_name, subject)
          VALUES (${req.user!.userId}, ${r.id}, ${r.email}, ${r.name ?? ''}, ${CERT}, ${m.subject})`;
        sent += 1;
      } catch (e) { console.error('[crm proof]', r.id, e); failed.push(String(r.name)); }
    }
    res.json({ sent, failed });
  } catch (e) { console.error('[crm request-proof]', e); res.status(500).json({ error: 'Could not send' }); }
});

/** A short-lived link to the doctor's registration certificate, or a clinic pharmacy / lab's licence (private storage). */
router.get('/:id/certificate', async (req: Request, res: Response) => {
  try {
    const [d] = await sql`
      SELECT storage_key, file_name, mime FROM doctor_documents
      WHERE user_id = ${Number(req.params.id)} AND kind = 'registration' ORDER BY uploaded_at DESC LIMIT 1`;
    if (!d) { res.status(404).json({ error: 'No certificate uploaded yet' }); return; }
    res.json({ url: await fileLink(String(d.storage_key), String(d.file_name), String(d.mime), 300), fileName: d.file_name });
  } catch (e) { console.error('[crm certificate]', e); res.status(500).json({ error: 'Could not open the certificate' }); }
});

/** A written email to one person; replies go to the team inbox. */
router.post('/:id/email', async (req: Request, res: Response) => {
  const subject = str(req.body?.subject, 160);
  const body = str(req.body?.body, 5000);
  if (subject.length < 2 || body.length < 2) { res.status(400).json({ error: 'Write a subject and a message' }); return; }
  try {
    const [u] = await sql`SELECT id, name, email FROM users WHERE id = ${Number(req.params.id)}`;
    if (!u?.email) { res.status(404).json({ error: 'No email address for this person' }); return; }
    await sendReplyableMail(String(u.email), subject, teamEmail(subject, body));
    await sql`
      INSERT INTO email_logs (sent_by, recipient_id, recipient_email, recipient_name, template_name, subject)
      VALUES (${req.user!.userId}, ${u.id}, ${u.email}, ${u.name ?? ''}, 'direct', ${subject})`;
    res.status(201).json({ ok: true });
  } catch (e) {
    console.error('[crm email]', e);
    res.status(502).json({ error: e instanceof Error && /not set up/.test(e.message) ? e.message : 'The email could not be sent' });
  }
});

export default router;
