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
/** A DATE column as YYYY-MM-DD — the database driver hands DATEs back as JS Dates. */
function isoDate(v: unknown): string | null {
  if (v == null || v === '') return null;
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  const m = String(v).match(/^\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : null;
}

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
  const nearest = live.map(b => isoDate(b.expiry)).filter((x): x is string => !!x).sort()[0] ?? null;
  return {
    id: i.id, name: i.name, brand: i.brand ?? '', salt: i.salt ?? '', form: i.form ?? '', strength: i.strength ?? '', unit: i.unit ?? '',
    barcode: i.barcode ?? '', hsn: i.hsn ?? '', gstPct: i.gst_pct == null ? null : Number(i.gst_pct), mrp: i.mrp == null ? null : Number(i.mrp),
    rack: i.rack ?? '', reorderLevel: Number(i.reorder_level ?? 0),
    stock: live.reduce((t, b) => t + Number(b.qty), 0), nearestExpiry: nearest,
    batches: batches.map(b => ({
      id: b.id, batchNo: b.batch_no, expiry: isoDate(b.expiry), qty: Number(b.qty),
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

/** Adds received stock to a batch (or creates it) and logs it. Checks the line first. */
async function receiveBatch(me: number, b: Record<string, unknown>, ref: string | null = null): Promise<string> {
  const [item] = await sql`SELECT id, mrp FROM partner_items WHERE id = ${str(b.itemId, 80)} AND partner_id = ${me} AND NOT archived`;
  if (!item) fail('Choose the medicine');
  const batchNo = str(b.batchNo, 40).toUpperCase();
  if (!batchNo) fail('Enter the batch number');
  const qty = Math.round(num(b.qty) ?? 0);
  if (qty <= 0 || qty > 100000) fail('Enter the quantity received');
  const expiry = expiryDate(b.expiry);
  if (!expiry) fail('Enter the expiry month');
  const mrp = num(b.mrp), cost = num(b.purchasePrice);
  const supplier = str(b.supplier, 80) || null;
  const [batch] = await sql`
    INSERT INTO partner_batches (id, partner_id, item_id, batch_no, expiry, qty, purchase_price, mrp, supplier)
    VALUES (${`pb-${randomUUID()}`}, ${me}, ${item.id}, ${batchNo}, ${expiry}, ${qty}, ${cost}, ${mrp}, ${supplier})
    ON CONFLICT (item_id, batch_no) DO UPDATE SET qty = partner_batches.qty + EXCLUDED.qty, expiry = EXCLUDED.expiry,
      purchase_price = COALESCE(EXCLUDED.purchase_price, partner_batches.purchase_price), mrp = COALESCE(EXCLUDED.mrp, partner_batches.mrp),
      supplier = COALESCE(EXCLUDED.supplier, partner_batches.supplier)
    RETURNING id`;
  await sql`INSERT INTO partner_stock_moves (partner_id, item_id, batch_id, change, reason, ref, note) VALUES (${me}, ${item.id}, ${batch.id}, ${qty}, 'receive', ${ref}, ${supplier})`;
  if (mrp != null && item.mrp == null) await sql`UPDATE partner_items SET mrp = ${mrp} WHERE id = ${item.id}`;
  return batch.id as string;
}

/** Stock received (a purchase bill line): adds to the batch, or creates it. */
router.post('/partner/stock/receive', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const batchId = await receiveBatch(me, req.body ?? {});
  res.status(201).json({ ok: true, batchId });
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

// ─── Suppliers and indents (purchase orders) ─────────────────────────────────

function supplierToApi(s: Record<string, any>) {
  return { id: s.id, name: s.name, phone: s.phone ?? '', email: s.email ?? '', gstin: s.gstin ?? '', address: s.address ?? '', note: s.note ?? '' };
}
function supplierFields(b: Record<string, unknown>) {
  const name = str(b.name, 100);
  if (name.length < 2) fail('Enter the supplier name');
  const phone = str(b.phone, 20).replace(/[^\d+]/g, '');
  if (phone && phone.replace(/\D/g, '').length < 10) fail('Enter a 10-digit phone number');
  return { name, phone: phone || null, email: str(b.email, 120) || null, gstin: str(b.gstin, 15).toUpperCase() || null, address: str(b.address, 300) || null, note: str(b.note, 300) || null };
}

router.get('/partner/suppliers', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const rows = await sql`SELECT * FROM partner_suppliers WHERE partner_id = ${me} AND NOT archived ORDER BY lower(name)`;
  res.json(rows.map(supplierToApi));
}));
router.post('/partner/suppliers', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const f = supplierFields(req.body ?? {});
  const [s] = await sql`
    INSERT INTO partner_suppliers (id, partner_id, name, phone, email, gstin, address, note)
    VALUES (${`ps-${randomUUID()}`}, ${me}, ${f.name}, ${f.phone}, ${f.email}, ${f.gstin}, ${f.address}, ${f.note}) RETURNING *`;
  res.status(201).json(supplierToApi(s));
}));
router.patch('/partner/suppliers/:id', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const f = supplierFields(req.body ?? {});
  const [s] = await sql`
    UPDATE partner_suppliers SET name = ${f.name}, phone = ${f.phone}, email = ${f.email}, gstin = ${f.gstin}, address = ${f.address}, note = ${f.note}
    WHERE id = ${String(req.params.id)} AND partner_id = ${me} RETURNING *`;
  if (!s) { res.status(404).json({ error: 'Supplier not found' }); return; }
  res.json(supplierToApi(s));
}));
router.delete('/partner/suppliers/:id', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  await sql`UPDATE partner_suppliers SET archived = true WHERE id = ${String(req.params.id)} AND partner_id = ${me}`;
  res.json({ ok: true });
}));

async function indentById(me: number, id: string) {
  const [i] = await sql`
    SELECT i.*, s.name AS supplier_name, s.phone AS supplier_phone, s.email AS supplier_email, s.address AS supplier_address, s.gstin AS supplier_gstin
    FROM partner_indents i LEFT JOIN partner_suppliers s ON s.id = i.supplier_id
    WHERE i.id = ${id} AND i.partner_id = ${me}`;
  if (!i) return null;
  const lines = await sql`SELECT * FROM partner_indent_lines WHERE indent_id = ${i.id} ORDER BY position, name`;
  return indentToApi(i, lines);
}
function indentToApi(i: Record<string, any>, lines: Record<string, any>[]) {
  return {
    id: i.id, number: i.number, status: i.status, note: i.note ?? '', createdAt: i.created_at, sentAt: i.sent_at ?? null, receivedAt: i.received_at ?? null,
    supplier: i.supplier_id ? { id: i.supplier_id, name: i.supplier_name ?? '', phone: i.supplier_phone ?? '', email: i.supplier_email ?? '', address: i.supplier_address ?? '', gstin: i.supplier_gstin ?? '' } : null,
    lines: lines.map(l => ({ id: l.id, itemId: l.item_id, name: l.name, unit: l.unit ?? '', qtyOrdered: Number(l.qty_ordered), qtyReceived: Number(l.qty_received) })),
  };
}

/** The lines of a draft, checked against the pharmacy's own medicines. */
async function draftLines(me: number, raw: unknown) {
  const list = (Array.isArray(raw) ? raw : []).map((l: Record<string, unknown>) => ({ itemId: str(l.itemId, 80), qty: Math.round(num(l.qty) ?? 0) }))
    .filter((l: { itemId: string; qty: number }) => l.itemId && l.qty > 0);
  if (!list.length) fail('Add at least one medicine with a quantity');
  if (list.length > 200) fail('An indent can have up to 200 lines');
  const ids = [...new Set(list.map((l: { itemId: string }) => l.itemId))];
  const items = await sql`SELECT id, name, strength, form, unit FROM partner_items WHERE partner_id = ${me} AND id = ANY(${ids}::text[])`;
  const byId = new Map(items.map(i => [i.id as string, i]));
  return list.map((l: { itemId: string; qty: number }, k: number) => {
    const it = byId.get(l.itemId);
    if (!it) fail('A medicine in this indent is not in your stock list');
    return { itemId: l.itemId, qty: l.qty, name: [it!.form, it!.name, it!.strength].filter(Boolean).join(' '), unit: it!.unit ?? null, position: k };
  });
}
async function supplierOf(me: number, raw: unknown): Promise<string | null> {
  const id = str(raw, 80);
  if (!id) return null;
  const [s] = await sql`SELECT id FROM partner_suppliers WHERE id = ${id} AND partner_id = ${me}`;
  if (!s) fail('Choose a supplier from your list');
  return id;
}
async function nextIndentNo(me: number): Promise<string> {
  const scope = `indent:${me}`;
  await sql`INSERT INTO mrn_counters (scope, n) VALUES (${scope}, 0) ON CONFLICT (scope) DO NOTHING`;
  const [{ n }] = await sql`UPDATE mrn_counters SET n = n + 1 WHERE scope = ${scope} RETURNING n`;
  return `IND-${String(n).padStart(4, '0')}`;
}

router.get('/partner/indents', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const rows = await sql`
    SELECT i.*, s.name AS supplier_name, s.phone AS supplier_phone, s.email AS supplier_email, s.address AS supplier_address, s.gstin AS supplier_gstin
    FROM partner_indents i LEFT JOIN partner_suppliers s ON s.id = i.supplier_id
    WHERE i.partner_id = ${me} ORDER BY i.created_at DESC LIMIT 200`;
  const ids = rows.map(r => r.id as string);
  const lines = ids.length ? await sql`SELECT * FROM partner_indent_lines WHERE indent_id = ANY(${ids}::text[]) ORDER BY position, name` : [];
  res.json(rows.map(r => indentToApi(r, lines.filter(l => l.indent_id === r.id))));
}));

router.post('/partner/indents', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const b = req.body ?? {};
  const supplierId = await supplierOf(me, b.supplierId);
  const lines = await draftLines(me, b.lines);
  const id = `pind-${randomUUID()}`;
  const number = await nextIndentNo(me);
  await sql.transaction([
    sql`INSERT INTO partner_indents (id, partner_id, number, supplier_id, note) VALUES (${id}, ${me}, ${number}, ${supplierId}, ${str(b.note, 300) || null})`,
    ...lines.map(l => sql`INSERT INTO partner_indent_lines (id, indent_id, item_id, name, unit, qty_ordered, position)
      VALUES (${`pil-${randomUUID()}`}, ${id}, ${l.itemId}, ${l.name}, ${l.unit}, ${l.qty}, ${l.position})`),
  ]);
  res.status(201).json(await indentById(me, id));
}));

/** A draft can be changed freely; once sent, only receiving or cancelling. */
router.patch('/partner/indents/:id', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const [cur] = await sql`SELECT id, status FROM partner_indents WHERE id = ${String(req.params.id)} AND partner_id = ${me}`;
  if (!cur) { res.status(404).json({ error: 'Indent not found' }); return; }
  if (cur.status !== 'draft') fail('This indent has been sent — create a new one for more items');
  const b = req.body ?? {};
  const supplierId = await supplierOf(me, b.supplierId);
  const lines = await draftLines(me, b.lines);
  await sql.transaction([
    sql`UPDATE partner_indents SET supplier_id = ${supplierId}, note = ${str(b.note, 300) || null}, updated_at = NOW() WHERE id = ${cur.id}`,
    sql`DELETE FROM partner_indent_lines WHERE indent_id = ${cur.id}`,
    ...lines.map(l => sql`INSERT INTO partner_indent_lines (id, indent_id, item_id, name, unit, qty_ordered, position)
      VALUES (${`pil-${randomUUID()}`}, ${cur.id}, ${l.itemId}, ${l.name}, ${l.unit}, ${l.qty}, ${l.position})`),
  ]);
  res.json(await indentById(me, cur.id));
}));

router.post('/partner/indents/:id/send', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const [i] = await sql`
    UPDATE partner_indents SET status = 'sent', sent_at = COALESCE(sent_at, NOW()), updated_at = NOW()
    WHERE id = ${String(req.params.id)} AND partner_id = ${me} AND status IN ('draft', 'sent') RETURNING id`;
  if (!i) fail('This indent can no longer be sent');
  res.json(await indentById(me, i.id));
}));

router.post('/partner/indents/:id/cancel', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const [i] = await sql`
    UPDATE partner_indents SET status = 'cancelled', updated_at = NOW()
    WHERE id = ${String(req.params.id)} AND partner_id = ${me} AND status IN ('draft', 'sent') RETURNING id`;
  if (!i) fail('Only an indent with nothing received yet can be cancelled');
  res.json(await indentById(me, i.id));
}));

/** Goods arrived: each line becomes (or adds to) a stock batch, logged against the indent. */
router.post('/partner/indents/:id/receive', handle(async (req, res) => {
  const me = pharmacy(req, res); if (me == null) return;
  const indent = await indentById(me, String(req.params.id));
  if (!indent) { res.status(404).json({ error: 'Indent not found' }); return; }
  if (!['sent', 'partial', 'draft'].includes(indent.status)) fail('This indent is closed');
  const incoming = (Array.isArray(req.body?.lines) ? req.body.lines : []).filter((l: Record<string, unknown>) => Math.round(num(l.qty) ?? 0) > 0);
  if (!incoming.length) fail('Enter the quantity received for at least one line');
  // Check every line before changing anything.
  const checked = incoming.map((l: Record<string, unknown>) => {
    const line = indent.lines.find(x => x.id === str(l.lineId, 80));
    if (!line) fail('A line is not part of this indent');
    if (!str(l.batchNo, 40)) fail(`Enter the batch number for ${line!.name}`);
    if (!expiryDate(l.expiry)) fail(`Enter the expiry month for ${line!.name}`);
    return { line: line!, body: { itemId: line!.itemId, batchNo: l.batchNo, expiry: l.expiry, qty: l.qty, purchasePrice: l.purchasePrice, mrp: l.mrp, supplier: indent.supplier?.name ?? '' } };
  });
  for (const c of checked) {
    await receiveBatch(me, c.body, indent.number);
    await sql`UPDATE partner_indent_lines SET qty_received = qty_received + ${Math.round(Number(c.body.qty))} WHERE id = ${c.line.id}`;
  }
  const [{ open }] = await sql`SELECT COUNT(*)::int AS open FROM partner_indent_lines WHERE indent_id = ${indent.id} AND qty_received < qty_ordered`;
  await sql`
    UPDATE partner_indents SET status = ${open > 0 ? 'partial' : 'received'}, received_at = CASE WHEN ${open} = 0 THEN NOW() ELSE received_at END,
      sent_at = COALESCE(sent_at, NOW()), updated_at = NOW()
    WHERE id = ${indent.id}`;
  res.json(await indentById(me, indent.id));
}));

export default router;
