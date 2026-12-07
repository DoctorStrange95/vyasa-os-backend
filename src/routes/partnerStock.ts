import { Router, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import sql from '../db';
import { requireAuth } from '../middleware/auth';

// A pharmacy's stock: medicines, batches with expiry, and a log of every
// change. Every query is limited to the signed-in pharmacy's own rows.
const router = Router();
router.use('/partner', requireAuth);

class Invalid extends Error {}
const fail = (msg: string): never => { throw new Invalid(msg); };
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v: unknown): number | null => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));

function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try { await fn(req, res); }
    catch (e) {
      if (e instanceof Invalid) { res.status(400).json({ error: e.message }); return; }
      const code = (e as { code?: string })?.code;
      if (code === '23505') { res.status(409).json({ error: 'Another medicine already uses this barcode' }); return; }
      if (code === '23514') { res.status(409).json({ error: 'Not enough stock — someone may have just used it. Refresh and try again.' }); return; }
      console.error('[stock]', e);
      res.status(500).json({ error: 'Something went wrong' });
    }
  };
}
function pharmacy(req: Request, res: Response): number | null {
  const r = req.user?.role;
  if (r !== 'pharmacy' && r !== 'lab') { res.status(403).json({ error: 'Only for pharmacy and lab accounts' }); return null; }
  return req.user!.userId;
}

/** "2027-03" → last day of that month; '' → null. */
function expiryDate(v: unknown): string | null {
  const m = /^(\d{4})-(\d{2})$/.exec(str(v, 7));
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0));
  return d.toISOString().slice(0, 10);
}

function itemFields(b: Record<string, unknown>) {
  const name = str(b.name, 120);
  if (name.length < 2) fail('Enter the medicine name');
  const gst = num(b.gstPct);
  if (gst != null && (gst < 0 || gst > 28)) fail('GST % should be between 0 and 28');
  return {
    name, brand: str(b.brand, 80) || null, salt: str(b.salt, 200) || null, form: str(b.form, 30) || null,
    strength: str(b.strength, 40) || null, unit: str(b.unit, 40) || null, barcode: str(b.barcode, 60) || null,
    hsn: str(b.hsn, 12) || null, gst_pct: gst, mrp: num(b.mrp), rack: str(b.rack, 30) || null,
    reorder_level: Math.max(0, Math.round(num(b.reorderLevel) ?? 0)),
  };
}

function itemToApi(i: Record<string, any>, batches: Record<string, any>[] = []) {
  const live = batches.filter(b => Number(b.qty) > 0);
  const nearest = live.map(b => b.expiry).filter(Boolean).sort()[0] ?? null;
  return {
    id: i.id, name: i.name, brand: i.brand ?? '', salt: i.salt ?? '', form: i.form ?? '', strength: i.strength ?? '', unit: i.unit ?? '',
    barcode: i.barcode ?? '', hsn: i.hsn ?? '', gstPct: i.gst_pct == null ? null : Number(i.gst_pct), mrp: i.mrp == null ? null : Number(i.mrp),
    rack: i.rack ?? '', reorderLevel: Number(i.reorder_level ?? 0),
    stock: live.reduce((t, b) => t + Number(b.qty), 0), nearestExpiry: nearest ? String(nearest).slice(0, 10) : null,
    batches: batches.map(b => ({
      id: b.id, batchNo: b.batch_no, expiry: b.expiry ? String(b.expiry).slice(0, 10) : null, qty: Number(b.qty),
      purchasePrice: b.purchase_price == null ? null : Number(b.purchase_price), mrp: b.mrp == null ? null : Number(b.mrp),
      supplier: b.supplier ?? '', receivedAt: b.received_at,
    })),
  };
}

router.get('/partner/stock', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const items = await sql`SELECT * FROM partner_items WHERE partner_id = ${me} AND NOT archived ORDER BY lower(name)`;
  const batches = await sql`SELECT * FROM partner_batches WHERE partner_id = ${me} ORDER BY expiry ASC NULLS LAST, received_at ASC`;
  const byItem = new Map<string, Record<string, any>[]>();
  for (const b of batches) (byItem.get(b.item_id) ?? byItem.set(b.item_id, []).get(b.item_id)!).push(b);
  res.json(items.map(i => itemToApi(i, byItem.get(i.id) ?? [])));
}));

router.get('/partner/items/barcode/:code', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const [i] = await sql`SELECT * FROM partner_items WHERE partner_id = ${me} AND barcode = ${String(req.params.code)} AND NOT archived LIMIT 1`;
  if (!i) { res.status(404).json({ error: 'No medicine with this barcode yet' }); return; }
  const batches = await sql`SELECT * FROM partner_batches WHERE item_id = ${i.id} ORDER BY expiry ASC NULLS LAST`;
  res.json(itemToApi(i, batches));
}));

router.post('/partner/items', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const f = itemFields(req.body ?? {});
  const [i] = await sql`
    INSERT INTO partner_items (id, partner_id, name, brand, salt, form, strength, unit, barcode, hsn, gst_pct, mrp, rack, reorder_level)
    VALUES (${`pi-${randomUUID()}`}, ${me}, ${f.name}, ${f.brand}, ${f.salt}, ${f.form}, ${f.strength}, ${f.unit}, ${f.barcode}, ${f.hsn},
            ${f.gst_pct}, ${f.mrp}, ${f.rack}, ${f.reorder_level})
    RETURNING *`;
  res.status(201).json(itemToApi(i));
}));

router.patch('/partner/items/:id', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const f = itemFields(req.body ?? {});
  const [i] = await sql`
    UPDATE partner_items SET name = ${f.name}, brand = ${f.brand}, salt = ${f.salt}, form = ${f.form}, strength = ${f.strength}, unit = ${f.unit},
      barcode = ${f.barcode}, hsn = ${f.hsn}, gst_pct = ${f.gst_pct}, mrp = ${f.mrp}, rack = ${f.rack}, reorder_level = ${f.reorder_level}, updated_at = NOW()
    WHERE id = ${String(req.params.id)} AND partner_id = ${me} RETURNING *`;
  if (!i) { res.status(404).json({ error: 'Medicine not found' }); return; }
  const batches = await sql`SELECT * FROM partner_batches WHERE item_id = ${i.id} ORDER BY expiry ASC NULLS LAST`;
  res.json(itemToApi(i, batches));
}));

router.delete('/partner/items/:id', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  // Archived, not deleted: past stock moves keep pointing at it.
  await sql`UPDATE partner_items SET archived = true, updated_at = NOW() WHERE id = ${String(req.params.id)} AND partner_id = ${me}`;
  res.json({ ok: true });
}));

/** Stock received (a purchase bill line): adds to the batch, or creates it. */
router.post('/partner/stock/receive', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const b = req.body ?? {};
  const [item] = await sql`SELECT id, mrp FROM partner_items WHERE id = ${str(b.itemId, 80)} AND partner_id = ${me} AND NOT archived`;
  if (!item) fail('Choose the medicine');
  const batchNo = str(b.batchNo, 40).toUpperCase();
  if (!batchNo) fail('Enter the batch number');
  const qty = Math.round(num(b.qty) ?? 0);
  if (qty <= 0 || qty > 100000) fail('Enter the quantity received');
  const expiry = expiryDate(b.expiry);
  if (!expiry) fail('Enter the expiry month');
  const mrp = num(b.mrp), cost = num(b.purchasePrice);
  const id = `pb-${randomUUID()}`;
  const [batch] = await sql`
    INSERT INTO partner_batches (id, partner_id, item_id, batch_no, expiry, qty, purchase_price, mrp, supplier)
    VALUES (${id}, ${me}, ${item.id}, ${batchNo}, ${expiry}, ${qty}, ${cost}, ${mrp}, ${str(b.supplier, 80) || null})
    ON CONFLICT (item_id, batch_no) DO UPDATE SET qty = partner_batches.qty + EXCLUDED.qty, expiry = EXCLUDED.expiry,
      purchase_price = COALESCE(EXCLUDED.purchase_price, partner_batches.purchase_price), mrp = COALESCE(EXCLUDED.mrp, partner_batches.mrp),
      supplier = COALESCE(EXCLUDED.supplier, partner_batches.supplier)
    RETURNING id`;
  await sql`INSERT INTO partner_stock_moves (partner_id, item_id, batch_id, change, reason, note) VALUES (${me}, ${item.id}, ${batch.id}, ${qty}, 'receive', ${str(b.supplier, 80) || null})`;
  if (mrp != null && item.mrp == null) await sql`UPDATE partner_items SET mrp = ${mrp} WHERE id = ${item.id}`;
  res.status(201).json({ ok: true, batchId: batch.id });
}));

const ADJUST_REASONS = ['adjust', 'expired', 'damaged', 'return'];
/** A correction: counted stock differs, expired or damaged strips removed, a return. */
router.post('/partner/stock/adjust', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const b = req.body ?? {};
  const change = Math.round(num(b.change) ?? 0);
  if (!change) fail('Enter how many to add or remove');
  const reason = ADJUST_REASONS.includes(String(b.reason)) ? String(b.reason) : 'adjust';
  const [batch] = await sql`
    UPDATE partner_batches SET qty = qty + ${change} WHERE id = ${str(b.batchId, 80)} AND partner_id = ${me} RETURNING id, item_id, qty`;
  if (!batch) { res.status(404).json({ error: 'Batch not found' }); return; }
  await sql`INSERT INTO partner_stock_moves (partner_id, item_id, batch_id, change, reason, note) VALUES (${me}, ${batch.item_id}, ${batch.id}, ${change}, ${reason}, ${str(b.note, 200) || null})`;
  res.json({ ok: true, qty: Number(batch.qty) });
}));

/** What happened to a medicine's stock, newest first. */
router.get('/partner/items/:id/moves', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const rows = await sql`
    SELECT m.*, b.batch_no FROM partner_stock_moves m LEFT JOIN partner_batches b ON b.id = m.batch_id
    WHERE m.item_id = ${String(req.params.id)} AND m.partner_id = ${me} ORDER BY m.created_at DESC LIMIT 100`;
  res.json(rows.map(m => ({ id: Number(m.id), change: Number(m.change), reason: m.reason, ref: m.ref ?? '', note: m.note ?? '', batchNo: m.batch_no ?? '', at: m.created_at })));
}));

/**
 * Give out an order's medicines from stock: earliest expiry first, all or
 * nothing (a batch can never go below zero), once per order.
 */
router.post('/partner/orders/:id/pick', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const [order] = await sql`SELECT id, status, picked FROM partner_orders WHERE id = ${String(req.params.id)} AND partner_id = ${me}`;
  if (!order) { res.status(404).json({ error: 'Order not found' }); return; }
  if (!['confirmed', 'ready', 'out_for_delivery'].includes(order.status)) fail('Pick stock once the patient has confirmed the order');
  if (order.picked) fail('Stock was already taken for this order');
  const lines = (Array.isArray(req.body?.lines) ? req.body.lines : [])
    .map((l: Record<string, unknown>) => ({ itemId: str(l.itemId, 80), qty: Math.round(num(l.qty) ?? 0) }))
    .filter((l: { itemId: string; qty: number }) => l.itemId && l.qty > 0);
  if (!lines.length) fail('Enter how many of each medicine you are giving');

  const plan: { batchId: string; itemId: string; take: number }[] = [];
  const picked: { itemId: string; name: string; qty: number; batches: { batchNo: string; qty: number }[] }[] = [];
  for (const l of lines) {
    const [item] = await sql`SELECT id, name FROM partner_items WHERE id = ${l.itemId} AND partner_id = ${me}`;
    if (!item) fail('A medicine in this pick is not in your stock list');
    const batches = await sql`
      SELECT id, batch_no, qty FROM partner_batches
      WHERE item_id = ${item.id} AND qty > 0 AND (expiry IS NULL OR expiry >= CURRENT_DATE)
      ORDER BY expiry ASC NULLS LAST, received_at ASC`;
    let left = l.qty;
    const used: { batchNo: string; qty: number }[] = [];
    for (const b of batches) {
      if (left <= 0) break;
      const take = Math.min(left, Number(b.qty));
      plan.push({ batchId: b.id, itemId: item.id, take });
      used.push({ batchNo: b.batch_no, qty: take });
      left -= take;
    }
    if (left > 0) fail(`Only ${l.qty - left} of ${item.name} in stock (unexpired)`);
    picked.push({ itemId: item.id, name: item.name, qty: l.qty, batches: used });
  }
  await sql.transaction([
    ...plan.map(p => sql`UPDATE partner_batches SET qty = qty - ${p.take} WHERE id = ${p.batchId}`),
    ...plan.map(p => sql`INSERT INTO partner_stock_moves (partner_id, item_id, batch_id, change, reason, ref) VALUES (${me}, ${p.itemId}, ${p.batchId}, ${-p.take}, 'order', ${order.id})`),
    sql`UPDATE partner_orders SET picked = ${JSON.stringify(picked)}::jsonb, updated_at = NOW() WHERE id = ${order.id} AND picked IS NULL`,
  ]);
  res.json({ ok: true, picked });
}));

export default router;
