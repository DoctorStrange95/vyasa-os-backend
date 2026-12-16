import { Router, Request, Response } from 'express';
import { createHmac, timingSafeEqual } from 'crypto';
import sql from '../db';
import { requireAuth } from '../middleware/auth';
import { getSettings, PLAN_LABEL, type PlanKind } from '../lib/settings';
import { recordEvent } from '../lib/events';

// ─── Vyasa Pro payments (Razorpay) ───────────────────────────────────────────
// The server creates every order (so the amount can't be changed in the
// browser), checks Razorpay's signature, and only then records "Pro until"
// on the account — so it holds on every device and survives signing out.
// Mounted at /pro (clinic patient billing is /billing).
// Keys live in Render: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET (and optionally
// RAZORPAY_WEBHOOK_SECRET for the webhook, a backstop if the browser closes).

const KEY_ID = () => (process.env.RAZORPAY_KEY_ID ?? '').trim();
const KEY_SECRET = () => (process.env.RAZORPAY_KEY_SECRET ?? '').trim();
const WEBHOOK_SECRET = () => (process.env.RAZORPAY_WEBHOOK_SECRET ?? '').trim();
/**
 * Which plan an account pays for — or null when it never pays: staff work under
 * the clinic that pays, a doctor employed in someone else's clinic or hospital
 * is covered by it, and patients use Vyasa free.
 */
export async function planFor(userId: number, role: string, actorLevel?: string): Promise<PlanKind | null> {
  // Clinic staff working in the clinic's own pharmacy or lab: the owner pays, not them.
  if (actorLevel === 'staff') return null;
  if (role === 'pharmacy') return 'pharmacy';
  if (role === 'lab') return 'lab';
  if (role === 'admin') return 'clinic';
  if (role === 'clinic_manager') {
    // The hospital's own admin account pays; managers it adds later are staff.
    const [m] = await sql`
      SELECT u.org_id IS NULL
        OR EXISTS (SELECT 1 FROM organizations o WHERE o.id = u.org_id AND o.owner_id = u.id)
        OR u.id = (SELECT MIN(x.id) FROM users x WHERE x.org_id = u.org_id AND x.role = 'clinic_manager' AND COALESCE(x.approval_status, '') <> 'deleted') AS payer
      FROM users u WHERE u.id = ${userId}`;
    return m?.payer ? 'clinic' : null;
  }
  if (role !== 'doctor' && role !== 'clinic_admin') return null;
  // A doctor who signs up alone owns their practice (clinic_admin): the doctor price
  // until they run a clinic — an organisation, or staff working for them.
  const [r] = await sql`
    SELECT
      EXISTS (SELECT 1 FROM organizations o WHERE o.owner_id = ${userId}) AS owns_org,
      (EXISTS (SELECT 1 FROM org_members m JOIN organizations o ON o.id = m.org_id
               WHERE m.user_id = ${userId} AND COALESCE(o.owner_id, 0) <> ${userId})
       OR EXISTS (SELECT 1 FROM users u JOIN organizations o ON o.id = u.org_id
                  WHERE u.id = ${userId} AND COALESCE(o.owner_id, 0) <> ${userId})
       OR EXISTS (SELECT 1 FROM users u JOIN clinics c ON c.id = u.clinic_id
                  WHERE u.id = ${userId} AND c.owner_id IS NOT NULL AND c.owner_id <> ${userId})) AS employed,
      (EXISTS (SELECT 1 FROM users s JOIN clinics c ON c.id = s.clinic_id
               WHERE c.owner_id = ${userId} AND s.id <> ${userId} AND s.role NOT IN ('patient','pharmacy','lab')
                 AND COALESCE(s.approval_status, '') <> 'deleted')
       OR EXISTS (SELECT 1 FROM staff_clinics sc JOIN clinics c ON c.id = sc.clinic_id
                  WHERE c.owner_id = ${userId} AND sc.user_id <> ${userId})) AS has_staff`;
  if (r?.owns_org || r?.has_staff) return 'clinic';
  if (r?.employed) return null;
  return 'doctor';
}

/** Price and offer for that plan, from CRM → Settings (₹), in paise here. */
const prices = async (kind: PlanKind | null) => {
  const st = await getSettings();
  const pl = kind ? st.plans[kind] : null;
  return { price: Math.round((pl?.price ?? 0) * 100), list: Math.round((pl?.list ?? 0) * 100), enabled: st.proPaymentsEnabled && !!pl?.on, kind };
};
const DAYS = 30;
const configured = () => !!KEY_ID() && !!KEY_SECRET();
const mode = () => (KEY_ID().startsWith('rzp_live_') ? 'live' : KEY_ID().startsWith('rzp_test_') ? 'test' : 'none');

async function razorpay(path: string, init: { method?: string; body?: unknown } = {}) {
  const r = await fetch(`https://api.razorpay.com/v1${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Basic ${Buffer.from(`${KEY_ID()}:${KEY_SECRET()}`).toString('base64')}`, 'Content-Type': 'application/json' },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await r.json().catch(() => ({})) as Record<string, any>;
  if (!r.ok) throw new Error(`Razorpay ${r.status}: ${data?.error?.description ?? 'request failed'}`);
  return data;
}

const sameHex = (a: string, b: string) => {
  const x = Buffer.from(a, 'hex'); const y = Buffer.from(b, 'hex');
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
};

/** Mark an order paid and add 30 days of Pro — once, however many times it is reported. */
export async function creditOrder(orderId: string, paymentId: string): Promise<string | null> {
  const [row] = await sql`
    WITH p AS (
      UPDATE subscription_payments SET status = 'paid', razorpay_payment_id = ${paymentId}, paid_at = NOW()
      WHERE razorpay_order_id = ${orderId} AND status <> 'paid'
      RETURNING user_id, days
    )
    UPDATE users u SET pro_until = GREATEST(COALESCE(u.pro_until, NOW()), NOW()) + make_interval(days => p.days)
    FROM p WHERE u.id = p.user_id
    RETURNING u.pro_until`;
  if (row) return new Date(row.pro_until).toISOString();
  const [already] = await sql`
    SELECT u.pro_until FROM subscription_payments s JOIN users u ON u.id = s.user_id
    WHERE s.razorpay_order_id = ${orderId} AND s.status = 'paid'`;
  return already?.pro_until ? new Date(already.pro_until).toISOString() : null;
}

export const pro = Router();

/** Is this account on Pro, and until when. */
pro.get('/status', requireAuth, async (req: Request, res: Response) => {
  try {
    const [u] = await sql`SELECT pro_until FROM users WHERE id = ${req.user!.userId}`;
    const until = u?.pro_until ? new Date(u.pro_until) : null;
    const p = await prices(await planFor(req.user!.userId, req.user!.role, req.user!.actorLevel));
    res.json({ plan: p.kind, planLabel: p.kind ? PLAN_LABEL[p.kind] : null, proUntil: until?.toISOString() ?? null, active: !!until && until.getTime() > Date.now(), price: p.price / 100,
      listPrice: p.list > p.price ? p.list / 100 : null, days: DAYS, payments: configured() && p.enabled ? mode() : 'none' });
  } catch (e) { console.error('[pro status]', e); res.status(500).json({ error: 'Could not check your plan' }); }
});

/** Start a payment: Razorpay order for the Pro price, created here. */
pro.post('/order', requireAuth, async (req: Request, res: Response) => {
  const p = await prices(await planFor(req.user!.userId, req.user!.role, req.user!.actorLevel));
  if (!p.kind) { res.status(403).json({ error: 'Your clinic covers your account — nothing to pay.' }); return; }
  if (!p.enabled) { res.status(403).json({ error: 'Vyasa Pro is not available yet — everything is free for now.' }); return; }
  if (!configured()) { res.status(503).json({ error: 'Online payment is being set up — please try again later.' }); return; }
  const me = req.user!.userId;
  try {
    const [u] = await sql`SELECT name, email, phone FROM users WHERE id = ${me}`;
    const order = await razorpay('/orders', {
      method: 'POST',
      body: { amount: p.price, currency: 'INR', receipt: `pro_${me}_${Date.now()}`.slice(0, 40), notes: { user_id: String(me), plan: `${p.kind}_${DAYS}d` } },
    });
    await sql`
      INSERT INTO subscription_payments (user_id, razorpay_order_id, amount, currency, days)
      VALUES (${me}, ${order.id}, ${order.amount}, ${order.currency}, ${DAYS})`;
    res.json({ orderId: order.id, amount: order.amount, currency: order.currency, keyId: KEY_ID(), days: DAYS,
      prefill: { name: u?.name ?? '', email: u?.email ?? '', contact: u?.phone ?? '' } });
  } catch (e) { console.error('[pro order]', e); res.status(502).json({ error: 'Could not start the payment — please try again.' }); }
});

/** After checkout: check Razorpay's signature, then add the 30 days. */
pro.post('/verify', requireAuth, async (req: Request, res: Response) => {
  const orderId = String(req.body?.razorpay_order_id ?? '');
  const paymentId = String(req.body?.razorpay_payment_id ?? '');
  const signature = String(req.body?.razorpay_signature ?? '');
  if (!orderId || !paymentId || !/^[a-f0-9]{64}$/i.test(signature)) { res.status(400).json({ error: 'Payment details are missing' }); return; }
  if (!configured()) { res.status(503).json({ error: 'Online payment is not set up' }); return; }
  try {
    const [p] = await sql`SELECT user_id, amount FROM subscription_payments WHERE razorpay_order_id = ${orderId}`;
    if (!p || Number(p.user_id) !== req.user!.userId) { res.status(404).json({ error: 'Payment not found' }); return; }
    const expected = createHmac('sha256', KEY_SECRET()).update(`${orderId}|${paymentId}`).digest('hex');
    if (!sameHex(expected, signature)) { res.status(400).json({ error: 'The payment could not be verified' }); return; }
    // Belt and braces: the payment really is for this order and amount.
    const pay = await razorpay(`/payments/${encodeURIComponent(paymentId)}`);
    if (pay.order_id !== orderId || Number(pay.amount) !== Number(p.amount) || !['captured', 'authorized'].includes(String(pay.status))) {
      res.status(400).json({ error: 'The payment is not complete yet — if money was taken, it will be refunded or added shortly.' }); return;
    }
    const proUntil = await creditOrder(orderId, paymentId);
    res.json({ ok: true, proUntil });
  } catch (e) { console.error('[pro verify]', e); recordEvent('payment_failed', 'A Pro payment could not be confirmed', { orderId, reason: e instanceof Error ? e.message.slice(0, 200) : '' }); res.status(502).json({ error: 'Could not confirm the payment yet — it will be added automatically once Razorpay confirms it.' }); }
});

/**
 * Razorpay webhook (payment.captured / order.paid): adds the days even if the
 * browser closed before /verify. Set it up in Razorpay → Webhooks with the
 * secret in RAZORPAY_WEBHOOK_SECRET. Needs the raw body (see index.ts).
 */
export async function proWebhook(req: Request, res: Response) {
  const secret = WEBHOOK_SECRET();
  const raw = (req as Request & { rawBody?: Buffer }).rawBody;
  const sig = String(req.headers['x-razorpay-signature'] ?? '');
  if (!secret || !raw || !/^[a-f0-9]{64}$/i.test(sig)) { res.status(400).end(); return; }
  if (!sameHex(createHmac('sha256', secret).update(raw).digest('hex'), sig)) { res.status(400).end(); return; }
  try {
    const event = String(req.body?.event ?? '');
    const pay = req.body?.payload?.payment?.entity ?? {};
    if ((event === 'payment.captured' || event === 'order.paid') && pay.order_id && pay.id) {
      const [p] = await sql`SELECT amount FROM subscription_payments WHERE razorpay_order_id = ${String(pay.order_id)}`;
      if (p && Number(pay.amount) === Number(p.amount)) await creditOrder(String(pay.order_id), String(pay.id));
    }
    res.json({ ok: true });
  } catch (e) { console.error('[pro webhook]', e); res.status(500).end(); }
}
