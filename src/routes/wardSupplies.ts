import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { alertWard } from '../lib/wardAlerts';
import { addNotification } from '../lib/notify';
import { maybeDecrypt } from '../lib/crypto';

// Ward supplies: a nurse (or doctor) asks the hospital's pharmacy for things other than
// medicines — gloves, glucometer strips, cannulas, catheters… The pharmacy issues them
// (and may add what else it had to give, or items without a request). Everything issued
// is priced and goes on the patient's bill by itself.
const router = Router();
router.use(requireAuth);
// Of the portal accounts only a pharmacy shop works here (patients and labs do not).
router.use((req, res, next) => { if (['patient', 'lab'].includes(req.user!.role)) { res.status(403).json({ error: 'Not available for this account' }); return; } next(); });

const ASK = ['nurse', 'doctor', 'clinic_admin', 'clinic_manager', 'admin', 'receptionist'];
const ISSUE = ['pharmacist', 'clinic_admin', 'clinic_manager', 'admin'];
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };

interface Item { name: string; qty: number; unit?: string; rate?: number; gst?: number; extra?: boolean }

/** Requested items: a name and a quantity (1–500). */
function cleanItems(raw: unknown, priced: boolean): Item[] | string {
  if (!Array.isArray(raw) || !raw.length) return 'Add at least one item';
  const out: Item[] = [];
  for (const r of raw.slice(0, 40) as Record<string, unknown>[]) {
    const name = str(r?.name, 80);
    if (!name) continue;
    const qty = num(r?.qty ?? 1);
    if (!(qty > 0 && qty <= 500)) return `Check the quantity for ${name}`;
    const it: Item = { name, qty: Math.round(qty * 100) / 100, unit: str(r?.unit, 20) || undefined };
    if (priced) {
      const rate = r?.rate === '' || r?.rate == null ? 0 : num(r.rate);
      if (!(rate >= 0 && rate <= 100000)) return `Check the price for ${name}`;
      const gst = r?.gst == null || r?.gst === '' ? 0 : num(r.gst);
      it.rate = Math.round(rate * 100) / 100;
      it.gst = [0, 5, 12, 18, 28].includes(gst) ? gst : 0;
      if (r?.extra === true) it.extra = true;
    }
    out.push(it);
  }
  return out.length ? out : 'Add at least one item';
}

/** The patient, when this person works where they are (staff) or is the hospital's own pharmacy shop. */
async function patientFor(req: Request, patientId: string) {
  const u = req.user!;
  const [p] = await sql`
    SELECT id, clinic_id, name, mrn, ward, bed, status FROM patients
    WHERE id = ${patientId} AND deleted_at IS NULL
      AND (clinic_id = ${u.clinicId ?? ''} OR clinic_id IN (SELECT visible_clinics(${u.userId}::int))
        OR clinic_id IN (SELECT clinic_id FROM partners WHERE user_id = ${u.userId} AND kind = 'pharmacy' AND clinic_id IS NOT NULL))`;
  return p;
}
const isShop = async (req: Request, clinicId: string) => {
  if (req.user!.role !== 'pharmacy') return false;
  const [s] = await sql`SELECT 1 AS x FROM partners WHERE user_id = ${req.user!.userId} AND kind = 'pharmacy' AND clinic_id = ${clinicId}`;
  return !!s;
};
const canIssue = async (req: Request, clinicId: string) => ISSUE.includes(req.user!.role) || isShop(req, clinicId);

function toApi(r: Record<string, any>) {
  return {
    id: Number(r.id), patientId: r.patient_id, status: r.status,
    items: (r.items ?? []) as Item[], issuedItems: (r.issued_items ?? null) as Item[] | null,
    note: r.note ?? '', pharmacyNote: r.pharmacy_note ?? '',
    requestedBy: r.requested_by_name ?? '', requestedAt: r.created_at,
    issuedBy: r.issued_by_name ?? '', issuedAt: r.issued_at ?? null,
    patient: r.p_name !== undefined ? { name: maybeDecrypt(r.p_name as string | null) ?? '', mrn: r.p_mrn ?? '', ward: r.p_ward ?? '', bed: r.p_bed ?? '' } : undefined,
  };
}

/** A patient's supplies (for their page and their bill). */
router.get('/patient/:patientId', async (req: Request, res: Response) => {
  const p = await patientFor(req, String(req.params.patientId));
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const rows = await sql`SELECT * FROM ward_supplies WHERE patient_id = ${p.id} ORDER BY created_at DESC LIMIT 200`;
  res.json(rows.map(toApi));
});

/** For the pharmacy: requests waiting (and the last 2 days issued), across the hospital. */
router.get('/', async (req: Request, res: Response) => {
  const u = req.user!;
  const rows = await sql`
    SELECT s.*, pt.name AS p_name, pt.mrn AS p_mrn, pt.ward AS p_ward,
           COALESCE((SELECT b->>'number' FROM clinics c, jsonb_array_elements(COALESCE(c.beds, '[]'::jsonb)) b
                     WHERE c.id = pt.clinic_id AND b->>'id' = pt.bed LIMIT 1), pt.bed) AS p_bed
    FROM ward_supplies s JOIN patients pt ON pt.id = s.patient_id
    WHERE (s.status = 'requested' OR s.updated_at > NOW() - INTERVAL '2 days')
      AND (s.clinic_id = ${u.clinicId ?? ''} OR s.clinic_id IN (SELECT visible_clinics(${u.userId}::int))
        OR s.clinic_id IN (SELECT clinic_id FROM partners WHERE user_id = ${u.userId} AND kind = 'pharmacy' AND clinic_id IS NOT NULL))
    ORDER BY (s.status = 'requested') DESC, s.created_at DESC LIMIT 200`;
  res.json(rows.map(toApi));
});

/**
 * Ask the pharmacy for supplies (nurse / doctor). The pharmacy itself may also add
 * items given without a request: `issueNow: true` with prices.
 */
router.post('/', async (req: Request, res: Response) => {
  const p = await patientFor(req, str(req.body?.patientId, 100));
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  if (!['IPD', 'Critical'].includes(String(p.status))) return res.status(400).json({ error: 'Supplies are for admitted patients' });
  const issueNow = req.body?.issueNow === true;
  if (issueNow ? !(await canIssue(req, String(p.clinic_id))) : !ASK.includes(req.user!.role)) {
    return res.status(403).json({ error: issueNow ? 'Only the pharmacy can issue supplies' : 'Nurses and doctors ask for supplies' });
  }
  const items = cleanItems(req.body?.items, issueNow);
  if (typeof items === 'string') return res.status(400).json({ error: items });
  const note = str(req.body?.note, 300);
  const json = JSON.stringify(items);
  const [row] = issueNow
    ? await sql`
        INSERT INTO ward_supplies (clinic_id, patient_id, status, items, issued_items, pharmacy_note, requested_by, requested_by_name, issued_by, issued_by_name, issued_at)
        VALUES (${p.clinic_id}, ${p.id}, 'issued', ${json}::jsonb, ${json}::jsonb, ${note || null}, ${req.user!.userId}, ${req.user!.name ?? ''}, ${req.user!.userId}, ${req.user!.name ?? ''}, NOW())
        RETURNING *`
    : await sql`
        INSERT INTO ward_supplies (clinic_id, patient_id, status, items, note, requested_by, requested_by_name)
        VALUES (${p.clinic_id}, ${p.id}, 'requested', ${json}::jsonb, ${note || null}, ${req.user!.userId}, ${req.user!.name ?? ''})
        RETURNING *`;
  if (!issueNow) {
    const what = items.map(i => `${i.name} × ${i.qty}`).join(', ');
    await alertWard('pharmacy', String(p.id), what.slice(0, 200), req.user!.name ?? '', 'Ward supplies needed');
  }
  res.status(201).json(toApi(row));
});

/** The pharmacy issues a request: what it actually gave, with prices (it may add extra lines). */
router.post('/:id/issue', async (req: Request, res: Response) => {
  const [s] = await sql`SELECT * FROM ward_supplies WHERE id = ${Number(req.params.id)}`;
  if (!s || !(await patientFor(req, String(s.patient_id)))) return res.status(404).json({ error: 'Request not found' });
  if (!(await canIssue(req, String(s.clinic_id)))) return res.status(403).json({ error: 'Only the pharmacy can issue supplies' });
  if (s.status !== 'requested') return res.status(400).json({ error: 'This request was already handled' });
  const items = cleanItems(req.body?.items, true);
  if (typeof items === 'string') return res.status(400).json({ error: items });
  const [row] = await sql`
    UPDATE ward_supplies SET status = 'issued', issued_items = ${JSON.stringify(items)}::jsonb, pharmacy_note = ${str(req.body?.note, 300) || null},
      issued_by = ${req.user!.userId}, issued_by_name = ${req.user!.name ?? ''}, issued_at = NOW(), updated_at = NOW()
    WHERE id = ${s.id} AND status = 'requested' RETURNING *`;
  if (!row) return res.status(409).json({ error: 'Someone else handled it meanwhile — refresh' });
  if (s.requested_by && Number(s.requested_by) !== req.user!.userId) {
    await addNotification(Number(s.requested_by), {
      type: 'team', title: 'Supplies issued', link: `/app/patients/${s.patient_id}`,
      message: `${req.user!.name ?? 'The pharmacy'} issued: ${items.map(i => `${i.name} × ${i.qty}`).join(', ')}`.slice(0, 300),
    });
  }
  res.json(toApi(row));
});

/** Cancel a request not yet issued (the person who asked, or the pharmacy). */
router.post('/:id/cancel', async (req: Request, res: Response) => {
  const [s] = await sql`SELECT * FROM ward_supplies WHERE id = ${Number(req.params.id)}`;
  if (!s || !(await patientFor(req, String(s.patient_id)))) return res.status(404).json({ error: 'Request not found' });
  if (Number(s.requested_by) !== req.user!.userId && !(await canIssue(req, String(s.clinic_id)))) return res.status(403).json({ error: 'Not allowed' });
  const [row] = await sql`
    UPDATE ward_supplies SET status = 'cancelled', pharmacy_note = ${str(req.body?.note, 300) || null}, updated_at = NOW()
    WHERE id = ${s.id} AND status = 'requested' RETURNING *`;
  if (!row) return res.status(400).json({ error: 'Only a waiting request can be cancelled' });
  res.json(toApi(row));
});

export default router;
