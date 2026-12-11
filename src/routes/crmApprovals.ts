import { Router, Request, Response } from 'express';
import sql from '../db';
import { requireAuth, requireSuperAdmin } from '../middleware/auth';
import { certificateRequestEmail, sendReplyableMail, teamEmail } from '../lib/mailer';
import { fileLink } from '../lib/storage';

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
           pt.pincode AS partner_pincode, pt.gstin AS partner_gstin, pt.nabl_no AS partner_nabl, pt.licence_no AS partner_licence
    FROM users u
    LEFT JOIN partners pt ON pt.user_id = u.id
    WHERE u.role NOT IN ('patient', 'superadmin')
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
    sameRegAs: twins.map(x => ({ id: Number(x.id), name: x.name ?? '' })),
    certificateAt: r.cert_at ?? null,
    partner: r.partner_kind ? {
      kind: r.partner_kind, name: r.partner_name ?? '', contact: r.partner_contact ?? '', address: r.partner_address ?? '',
      pincode: r.partner_pincode ?? '', gstin: r.partner_gstin ?? '', nabl: r.partner_nabl ?? '', licence: r.partner_licence ?? '',
    } : null,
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

/** Waiting count for the menu badge. */
router.get('/count', async (_req: Request, res: Response) => {
  try {
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE approval_status = 'pending' AND role NOT IN ('patient', 'superadmin')`;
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
      r.approval_status === 'pending' && group(r) === 'doctor' && r.email && !r.cert_at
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

/** A short-lived link to the doctor's registration certificate (private storage). */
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
