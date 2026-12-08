import { Router, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import sql from '../db';
import { requireAuth } from '../middleware/auth';

// Counter billing for pharmacies: GST invoices for walk-in sales.
//  • MRP includes GST (Indian retail): per line, amount = qty × rate − discount;
//    taxable = amount ÷ (1 + GST%); the tax is split equally into CGST and SGST.
//  • Composition-scheme pharmacies issue a "Bill of Supply" — no tax collected.
//  • Stock comes out earliest-expiry first (never an expired batch), in the same
//    transaction as the bill and its number; cancelling puts it back.
//  • Numbers are per pharmacy, per financial year: INV/26-27/00001.
const router = Router();
router.use('/partner/bill', requireAuth);
router.use('/partner/bills', requireAuth);

class Invalid extends Error {}
const fail = (msg: string): never => { throw new Invalid(msg); };
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v: unknown): number | null => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const r2 = (n: number) => Math.round(n * 100) / 100;

function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try { await fn(req, res); }
    catch (e) {
      if (e instanceof Invalid) { res.status(400).json({ error: e.message }); return; }
      if ((e as { code?: string })?.code === '23514') { res.status(409).json({ error: 'Not enough stock — it may have just been sold. Check the quantities and try again.' }); return; }
      console.error('[billing]', e);
      res.status(500).json({ error: 'Something went wrong' });
    }
  };
}
function pharmacy(req: Request, res: Response): number | null {
  if (req.user?.role !== 'pharmacy') { res.status(403).json({ error: 'Billing is for pharmacy accounts' }); return null; }
  return req.user!.userId;
}

export interface BillSettings { scheme: 'regular' | 'composition'; defaultGst: number; prefix: string; paper: '80' | '58' | 'a5'; footer: string; autoPrint: boolean }
const DEFAULTS: BillSettings = { scheme: 'regular', defaultGst: 5, prefix: 'INV', paper: '80', footer: 'Thank you. Get well soon!', autoPrint: true };
function settingsOf(raw: unknown): BillSettings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    scheme: s.scheme === 'composition' ? 'composition' : 'regular',
    defaultGst: [0, 5, 12, 18, 28].includes(Number(s.defaultGst)) ? Number(s.defaultGst) : DEFAULTS.defaultGst,
    prefix: (str(s.prefix, 8).toUpperCase().replace(/[^A-Z0-9]/g, '') || DEFAULTS.prefix),
    paper: s.paper === '58' || s.paper === 'a5' ? s.paper : '80',
    footer: typeof s.footer === 'string' ? str(s.footer, 160) : DEFAULTS.footer,
    autoPrint: s.autoPrint !== false,
  };
}
/** Indian financial year of a date in IST: Apr–Mar → "26-27". */
function fyOf(d = new Date()): string {
  const ist = new Date(d.getTime() + 5.5 * 3_600_000);
  const y = ist.getUTCFullYear(), m = ist.getUTCMonth();
  const start = m >= 3 ? y : y - 1;
  return `${String(start % 100).padStart(2, '0')}-${String((start + 1) % 100).padStart(2, '0')}`;
}

function billToApi(b: Record<string, any>) {
  return {
    id: b.id, number: b.number, scheme: b.scheme, createdAt: b.created_at,
    customerName: b.customer_name ?? '', customerPhone: b.customer_phone ?? '', doctorName: b.doctor_name ?? '',
    lines: Array.isArray(b.lines) ? b.lines : [],
    gross: Number(b.gross), discount: Number(b.discount), taxable: Number(b.taxable), cgst: Number(b.cgst), sgst: Number(b.sgst),
    roundOff: Number(b.round_off), total: Number(b.total), paymentMode: b.payment_mode, received: b.received == null ? null : Number(b.received),
    voidedAt: b.voided_at ?? null, voidReason: b.void_reason ?? '',
  };
}

// ─── Settings ────────────────────────────────────────────────────────────────
router.get('/partner/bill/settings', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const [p] = await sql`SELECT bill_settings FROM partners WHERE user_id = ${me}`;
  res.json(settingsOf(p?.bill_settings));
}));
router.put('/partner/bill/settings', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const s = settingsOf(req.body);
  await sql`UPDATE partners SET bill_settings = ${JSON.stringify(s)}::jsonb, updated_at = NOW() WHERE user_id = ${me}`;
  res.json(s);
}));

// ─── Make a bill ─────────────────────────────────────────────────────────────
interface InLine { itemId?: string; name?: string; qty: number; rate?: number | null; discountPct?: number | null; gstPct?: number | null; hsn?: string }
interface OutLine {
  itemId: string | null; batchId: string | null; name: string; hsn: string; batchNo: string; expiry: string;
  qty: number; rate: number; discountPct: number; gstPct: number; amount: number; taxable: number; tax: number;
}

router.post('/partner/bills', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const [p] = await sql`SELECT bill_settings FROM partners WHERE user_id = ${me}`;
  if (!p) fail('Set up your pharmacy profile first');
  const st = settingsOf(p.bill_settings);
  const input = (Array.isArray(b.lines) ? b.lines : []).slice(0, 80) as InLine[];
  if (!input.length) fail('Add at least one medicine');

  const lines: OutLine[] = [];
  const takes: { batchId: string; itemId: string; qty: number }[] = [];
  for (const l of input) {
    const qty = Math.round(Number(l.qty));
    if (!Number.isFinite(qty) || qty < 1 || qty > 100000) fail('Enter a quantity of 1 or more for each medicine');
    const disc = Math.min(100, Math.max(0, num(l.discountPct) ?? 0));
    const gstIn = num(l.gstPct);
    if (gstIn != null && ![0, 5, 12, 18, 28].includes(gstIn)) fail('GST % must be 0, 5, 12, 18 or 28');

    if (!l.itemId) {
      // Not in the stock list: sold by name and price, no stock change.
      const name = str(l.name, 120);
      const rate = num(l.rate);
      if (name.length < 2) fail('Enter the medicine name');
      if (rate == null || rate <= 0) fail(`Enter the price of ${name}`);
      lines.push(line({ itemId: null, batchId: null, name, hsn: str(l.hsn, 12), batchNo: '', expiry: '', qty, rate: rate!, discountPct: disc, gstPct: gstIn ?? st.defaultGst }, st));
      continue;
    }
    const [item] = await sql`SELECT * FROM partner_items WHERE id = ${str(l.itemId, 80)} AND partner_id = ${me} AND NOT archived`;
    if (!item) fail('A medicine on this bill is no longer in your stock list');
    const title = [item.form, item.name, item.strength].filter(Boolean).join(' ');
    // Earliest expiry first; never an expired batch.
    const batches = await sql`
      SELECT * FROM partner_batches WHERE item_id = ${item.id} AND partner_id = ${me} AND qty > 0 AND (expiry IS NULL OR expiry >= CURRENT_DATE)
      ORDER BY expiry ASC NULLS LAST, received_at ASC`;
    const have = batches.reduce((t, x) => t + Number(x.qty), 0);
    if (have < qty) fail(`Only ${have} of ${title} in stock (unexpired)`);
    let left = qty;
    for (const bt of batches) {
      if (!left) break;
      const take = Math.min(left, Number(bt.qty));
      left -= take;
      const rate = num(l.rate) ?? num(bt.mrp) ?? num(item.mrp);
      if (rate == null || rate <= 0) fail(`Enter the price of ${title} — no MRP is saved for it`);
      lines.push(line({
        itemId: item.id, batchId: bt.id, name: title, hsn: item.hsn ?? '', batchNo: bt.batch_no,
        expiry: bt.expiry ? String(bt.expiry instanceof Date ? bt.expiry.toISOString() : bt.expiry).slice(0, 7) : '',
        qty: take, rate: rate!, discountPct: disc, gstPct: gstIn ?? (num(item.gst_pct) ?? st.defaultGst),
      }, st));
      takes.push({ batchId: bt.id, itemId: item.id, qty: take });
    }
  }

  const gross = r2(lines.reduce((t, l) => t + l.qty * l.rate, 0));
  const net = r2(lines.reduce((t, l) => t + l.amount, 0));
  const taxable = r2(lines.reduce((t, l) => t + l.taxable, 0));
  const tax = r2(net - taxable);
  const cgst = r2(tax / 2), sgst = r2(tax - cgst);
  const total = Math.round(net);
  const roundOff = r2(total - net);
  const mode = ['cash', 'upi', 'card', 'credit'].includes(str(b.paymentMode, 10)) ? str(b.paymentMode, 10) : 'cash';
  const received = num(b.received);

  const id = `pb-${randomUUID()}`;
  const scope = `bill:${me}:${fyOf()}`;
  const prefix = st.prefix, fy = fyOf();
  // NB: the Neon driver can't nest one sql`` inside another (it would be sent as
  // text), so the "number from the counter" subquery is written out in each statement.
  // One transaction: the number, every stock deduction (the qty ≥ 0 check
  // refuses an oversell), the stock log, and the bill — all or nothing.
  const results = await sql.transaction([
    sql`INSERT INTO mrn_counters (scope, n) VALUES (${scope}, 0) ON CONFLICT (scope) DO NOTHING`,
    sql`UPDATE mrn_counters SET n = n + 1 WHERE scope = ${scope}`,
    ...takes.map(t => sql`UPDATE partner_batches SET qty = qty - ${t.qty} WHERE id = ${t.batchId} AND partner_id = ${me}`),
    ...takes.map(t => sql`
      INSERT INTO partner_stock_moves (partner_id, item_id, batch_id, change, reason, ref)
      VALUES (${me}, ${t.itemId}, ${t.batchId}, ${-t.qty}, 'sale',
        (SELECT ${prefix} || '/' || ${fy} || '/' || LPAD(n::text, 5, '0') FROM mrn_counters WHERE scope = ${scope}))`),
    sql`
      INSERT INTO partner_bills (id, partner_id, number, scheme, customer_name, customer_phone, doctor_name, lines,
        gross, discount, taxable, cgst, sgst, round_off, total, payment_mode, received)
      VALUES (${id}, ${me}, (SELECT ${prefix} || '/' || ${fy} || '/' || LPAD(n::text, 5, '0') FROM mrn_counters WHERE scope = ${scope}), ${st.scheme}, ${str(b.customerName, 80) || null}, ${str(b.customerPhone, 15).replace(/\D/g, '') || null},
        ${str(b.doctorName, 80) || null}, ${JSON.stringify(lines)}::jsonb,
        ${gross}, ${r2(gross - net)}, ${st.scheme === 'composition' ? net : taxable}, ${st.scheme === 'composition' ? 0 : cgst},
        ${st.scheme === 'composition' ? 0 : sgst}, ${roundOff}, ${total}, ${mode}, ${received})
      RETURNING *`,
  ]) as Record<string, any>[][];
  res.status(201).json(billToApi(results[results.length - 1][0]));
}));

function line(l: Omit<OutLine, 'amount' | 'taxable' | 'tax'>, st: BillSettings): OutLine {
  const amount = r2(l.qty * l.rate * (1 - l.discountPct / 100));
  const gst = st.scheme === 'composition' ? 0 : l.gstPct;
  const taxable = r2(amount / (1 + gst / 100));
  return { ...l, gstPct: gst, amount, taxable, tax: r2(amount - taxable) };
}

// ─── List, open, cancel ──────────────────────────────────────────────────────
/** A day's bills (India time; today by default), or a search by number / customer / phone. */
router.get('/partner/bills', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const q = str(req.query.q, 60);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(str(req.query.date, 10)) ? str(req.query.date, 10) : '';
  const rows = q
    ? await sql`
        SELECT * FROM partner_bills WHERE partner_id = ${me}
          AND (number ILIKE ${'%' + q + '%'} OR customer_name ILIKE ${'%' + q + '%'} OR customer_phone LIKE ${'%' + q.replace(/\D/g, '') + '%'})
        ORDER BY created_at DESC LIMIT 100`
    : await sql`
        SELECT * FROM partner_bills WHERE partner_id = ${me}
          AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = COALESCE(NULLIF(${day}, '')::date, (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
        ORDER BY created_at DESC LIMIT 500`;
  res.json(rows.map(billToApi));
}));

router.post('/partner/bills/:id/void', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const reason = str(req.body?.reason, 200);
  if (reason.length < 3) fail('Say why the bill is cancelled');
  const [bill] = await sql`SELECT * FROM partner_bills WHERE id = ${req.params.id} AND partner_id = ${me}`;
  if (!bill) { res.status(404).json({ error: 'Bill not found' }); return; }
  if (bill.voided_at) fail('This bill is already cancelled');
  const back = (Array.isArray(bill.lines) ? bill.lines : []).filter((l: OutLine) => l.batchId && l.itemId);
  const results = await sql.transaction([
    sql`UPDATE partner_bills SET voided_at = NOW(), void_reason = ${reason} WHERE id = ${bill.id} AND voided_at IS NULL RETURNING *`,
    // Stock goes back to the batch it came from (if that batch still exists).
    ...back.map((l: OutLine) => sql`UPDATE partner_batches SET qty = qty + ${l.qty} WHERE id = ${l.batchId} AND partner_id = ${me}`),
    ...back.map((l: OutLine) => sql`
      INSERT INTO partner_stock_moves (partner_id, item_id, batch_id, change, reason, ref, note)
      VALUES (${me}, ${l.itemId}, ${l.batchId}, ${l.qty}, 'sale_cancel', ${bill.number}, ${reason})`),
  ]) as Record<string, any>[][];
  if (!results[0].length) fail('This bill is already cancelled');
  res.json(billToApi(results[0][0]));
}));

export default router;
