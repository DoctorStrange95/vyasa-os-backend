import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { nextBillNo } from '../lib/mrn';

// Patient bills: line items (consultation, bed days, tests, medicines,
// procedures, other), discount and payments. The server owns the totals.
const router = Router();
router.use(requireAuth);

const CATEGORIES = ['consultation', 'bed', 'investigation', 'medicine', 'procedure', 'service', 'other'];
const MODES = ['cash', 'upi', 'card', 'insurance', 'bank', 'other'];
const num = (v: unknown, min = 0, max = 10_000_000) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : 0;
};
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const round2 = (n: number) => Math.round(n * 100) / 100;

interface Item { id: string; category: string; name: string; qty: number; rate: number; amount: number; date?: string; ref?: string }
interface Payment { id: string; amount: number; mode: string; ref?: string; at: string; by?: string }

function cleanItems(raw: unknown): Item[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 300).map((r: any, i) => {
    const qty = num(r?.qty ?? 1, 0, 10_000), rate = num(r?.rate);
    return {
      id: str(r?.id, 80) || `it-${Date.now()}-${i}`,
      category: CATEGORIES.includes(r?.category) ? r.category : 'other',
      name: str(r?.name, 200) || 'Item',
      qty, rate, amount: round2(qty * rate),
      date: str(r?.date, 30) || undefined,
      ref: str(r?.ref, 120) || undefined,
    };
  }).filter(i => i.name);
}

function totals(items: Item[], discount: number, payments: Payment[], cancelled: boolean) {
  const subtotal = round2(items.reduce((s, i) => s + i.amount, 0));
  const total = round2(Math.max(0, subtotal - Math.min(discount, subtotal)));
  const paid = round2(payments.reduce((s, p) => s + p.amount, 0));
  const status = cancelled ? 'cancelled' : total > 0 && paid >= total ? 'paid' : paid > 0 ? 'partial' : 'open';
  return { subtotal, total, paid, status };
}

function toApi(b: Record<string, any>) {
  const total = Number(b.total) || 0, paid = Number(b.paid) || 0;
  return {
    id: b.id, billNo: b.bill_no, clinicId: b.clinic_id, patientId: b.patient_id, patientName: b.patient_name, mrn: b.mrn ?? '',
    items: b.items ?? [], payments: b.payments ?? [], subtotal: Number(b.subtotal) || 0, discount: Number(b.discount) || 0,
    total, paid, balance: round2(Math.max(0, total - paid)), status: b.status, notes: b.notes ?? '',
    createdAt: b.created_at, updatedAt: b.updated_at, clinicName: b.clinic_name ?? '',
  };
}

async function findBill(id: string, userId: number, clinicId: string) {
  const [b] = await sql`
    SELECT b.*, COALESCE(NULLIF(p.mrn, ''), b.mrn) AS mrn, c.name AS clinic_name FROM bills b
    LEFT JOIN clinics c ON c.id = b.clinic_id
    LEFT JOIN patients p ON p.id = b.patient_id
    WHERE b.id = ${id} AND (b.clinic_id = ${clinicId} OR b.clinic_id IN (SELECT visible_clinics(${userId}::int)))`;
  return b;
}

// ─── List ────────────────────────────────────────────────────────────────────
router.get('/bills', async (req: Request, res: Response) => {
  const { userId, clinicId } = req.user!;
  const days = Math.min(730, Math.max(1, Number(req.query.days) || 30));
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const q = str(req.query.q, 80).toLowerCase();
  const patientId = str(req.query.patientId, 80);
  const rows = await sql`
    SELECT b.*, COALESCE(NULLIF(p.mrn, ''), b.mrn) AS mrn, c.name AS clinic_name FROM bills b
    LEFT JOIN clinics c ON c.id = b.clinic_id
    LEFT JOIN patients p ON p.id = b.patient_id
    WHERE (b.clinic_id = ${clinicId} OR b.clinic_id IN (SELECT visible_clinics(${userId}::int)))
      AND (${patientId} <> '' AND b.patient_id = ${patientId} OR ${patientId} = '' AND b.created_at >= ${since})
      AND (${q} = '' OR LOWER(b.patient_name) LIKE ${'%' + q + '%'} OR LOWER(COALESCE(p.mrn, b.mrn, '')) LIKE ${'%' + q + '%'}
           OR LOWER(COALESCE(b.bill_no, '')) LIKE ${'%' + q + '%'})
    ORDER BY b.created_at DESC LIMIT 1000`;
  res.json(rows.map(toApi));
});

router.get('/bills/:id', async (req: Request, res: Response) => {
  const b = await findBill(String(req.params.id), req.user!.userId, req.user!.clinicId);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  res.json(toApi(b));
});

// ─── Create ──────────────────────────────────────────────────────────────────
router.post('/bills', async (req: Request, res: Response) => {
  const { userId, clinicId: tokenClinic } = req.user!;
  const b = req.body ?? {};
  const id = str(b.id, 80) || `bill-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const patientId = str(b.patientId, 80), patientName = str(b.patientName, 160);
  if (!patientId || !patientName) return res.status(400).json({ error: 'Choose the patient' });
  const clinicId = str(b.clinicId, 80) || tokenClinic;
  const [allowed] = await sql`SELECT 1 AS ok WHERE ${clinicId} = ${tokenClinic} OR ${clinicId} IN (SELECT visible_clinics(${userId}::int))`;
  if (!allowed) return res.status(403).json({ error: 'This clinic is not yours' });
  const [existing] = await sql`SELECT id FROM bills WHERE id = ${id}`;
  if (existing) { const e = await findBill(id, userId, tokenClinic); return res.json(e ? toApi(e) : { id }); }

  // The patient's MRN as the server has it (the device copy may be out of date).
  const [pt] = await sql`SELECT mrn FROM patients WHERE id = ${patientId}`;
  const mrn = (pt?.mrn as string | undefined)?.trim() || str(b.mrn, 40);
  const items = cleanItems(b.items);
  const payments: Payment[] = Array.isArray(b.payments)
    ? b.payments.slice(0, 50).map((p: any, i: number) => ({ id: str(p?.id, 80) || `pay-${Date.now()}-${i}`, amount: round2(num(p?.amount)), mode: MODES.includes(p?.mode) ? p.mode : 'cash', ref: str(p?.ref, 120) || undefined, at: new Date().toISOString(), by: req.user!.name })).filter((p: Payment) => p.amount > 0)
    : [];
  const discount = round2(num(b.discount));
  const t = totals(items, discount, payments, false);
  // One running bill number per organisation, e.g. B-2612-0042
  const billNo = await nextBillNo(clinicId);
  const [row] = await sql`
    INSERT INTO bills (id, clinic_id, patient_id, patient_name, mrn, bill_no, items, payments, subtotal, discount, total, paid, status, notes, created_by, updated_at)
    VALUES (${id}, ${clinicId}, ${patientId}, ${patientName}, ${mrn}, ${billNo}, ${JSON.stringify(items)}, ${JSON.stringify(payments)},
            ${t.subtotal}, ${discount}, ${t.total}, ${t.paid}, ${t.status}, ${str(b.notes, 1000)}, ${userId}, NOW())
    RETURNING *`;
  res.status(201).json(toApi(row));
});

// ─── Edit items / discount / notes / cancel ──────────────────────────────────
router.patch('/bills/:id', async (req: Request, res: Response) => {
  const { userId, clinicId } = req.user!;
  const cur = await findBill(String(req.params.id), userId, clinicId);
  if (!cur) return res.status(404).json({ error: 'Bill not found' });
  const b = req.body ?? {};
  const items = b.items !== undefined ? cleanItems(b.items) : (cur.items as Item[]);
  const discount = b.discount !== undefined ? round2(num(b.discount)) : Number(cur.discount) || 0;
  const cancelled = b.status === 'cancelled' ? true : b.status === 'open' ? false : cur.status === 'cancelled';
  const t = totals(items, discount, (cur.payments as Payment[]) ?? [], cancelled);
  const [row] = await sql`
    UPDATE bills SET items = ${JSON.stringify(items)}, discount = ${discount}, subtotal = ${t.subtotal}, total = ${t.total},
      status = ${t.status}, notes = ${b.notes !== undefined ? str(b.notes, 1000) : cur.notes},
      clinic_id = ${str(b.clinicId, 80) || cur.clinic_id}, updated_at = NOW(),
      paid_at = ${t.status === 'paid' ? (cur.paid_at ?? new Date().toISOString()) : null}
    WHERE id = ${cur.id} RETURNING *`;
  res.json(toApi({ ...row, mrn: cur.mrn, clinic_name: cur.clinic_name }));
});

// ─── Payments ────────────────────────────────────────────────────────────────
router.post('/bills/:id/payments', async (req: Request, res: Response) => {
  const { userId, clinicId, name } = req.user!;
  const cur = await findBill(String(req.params.id), userId, clinicId);
  if (!cur) return res.status(404).json({ error: 'Bill not found' });
  if (cur.status === 'cancelled') return res.status(400).json({ error: 'This bill is cancelled' });
  const amount = round2(num(req.body?.amount));
  if (amount <= 0) return res.status(400).json({ error: 'Enter the amount received' });
  const payments: Payment[] = [...((cur.payments as Payment[]) ?? [])];
  const pid = str(req.body?.id, 80) || `pay-${Date.now()}`;
  if (!payments.some(p => p.id === pid)) {
    payments.push({ id: pid, amount, mode: MODES.includes(req.body?.mode) ? req.body.mode : 'cash', ref: str(req.body?.ref, 120) || undefined, at: new Date().toISOString(), by: name });
  }
  const t = totals((cur.items as Item[]) ?? [], Number(cur.discount) || 0, payments, false);
  const [row] = await sql`
    UPDATE bills SET payments = ${JSON.stringify(payments)}, paid = ${t.paid}, status = ${t.status}, updated_at = NOW(),
      paid_at = ${t.status === 'paid' ? new Date().toISOString() : null}
    WHERE id = ${cur.id} RETURNING *`;
  res.json(toApi({ ...row, mrn: cur.mrn, clinic_name: cur.clinic_name }));
});

// Remove a payment entered by mistake.
router.delete('/bills/:id/payments/:pid', async (req: Request, res: Response) => {
  const { userId, clinicId } = req.user!;
  const cur = await findBill(String(req.params.id), userId, clinicId);
  if (!cur) return res.status(404).json({ error: 'Bill not found' });
  const payments = ((cur.payments as Payment[]) ?? []).filter(p => p.id !== req.params.pid);
  const t = totals((cur.items as Item[]) ?? [], Number(cur.discount) || 0, payments, cur.status === 'cancelled');
  const [row] = await sql`
    UPDATE bills SET payments = ${JSON.stringify(payments)}, paid = ${t.paid}, status = ${t.status}, updated_at = NOW()
    WHERE id = ${cur.id} RETURNING *`;
  res.json(toApi({ ...row, mrn: cur.mrn, clinic_name: cur.clinic_name }));
});

// ─── Price list per clinic ───────────────────────────────────────────────────
router.get('/tariff', async (req: Request, res: Response) => {
  const { userId, clinicId } = req.user!;
  const rows = await sql`
    SELECT id, name, tariff, beds FROM clinics
    WHERE id = ${clinicId} OR id IN (SELECT visible_clinics(${userId}::int))`;
  res.json(rows.map(r => ({ clinicId: r.id, clinicName: r.name, items: r.tariff ?? [], bedTypes: [...new Set(((r.beds ?? []) as { type?: string }[]).map(b => b.type || 'General'))] })));
});

router.put('/tariff/:clinicId', async (req: Request, res: Response) => {
  const { userId } = req.user!;
  // Only the clinic's owner (the clinic manager / solo doctor) sets prices.
  const [own] = await sql`SELECT id FROM clinics WHERE id = ${req.params.clinicId} AND owner_id = ${userId}`;
  if (!own) return res.status(403).json({ error: 'Only the clinic manager can change prices' });
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 500).map((r: any, i: number) => ({
    id: str(r?.id, 80) || `t-${i}`, category: CATEGORIES.includes(r?.category) ? r.category : 'other',
    name: str(r?.name, 160), rate: round2(num(r?.rate)), unit: str(r?.unit, 30) || undefined,
  })).filter((r: { name: string }) => r.name) : [];
  await sql`UPDATE clinics SET tariff = ${JSON.stringify(items)}::jsonb WHERE id = ${own.id}`;
  res.json({ ok: true, items });
});

export default router;
