import { Router, Request, Response } from 'express';
import sql from '../db';
import { requireAuth } from '../middleware/auth';
import { pushPublicKey, sendPush } from '../lib/push';

// ─── Turn push alerts on / off for a device ──────────────────────────────────
const router = Router();

router.get('/key', async (_req: Request, res: Response) => {
  try { res.json({ publicKey: await pushPublicKey() }); }
  catch (e) { console.error('[push key]', e); res.status(503).json({ error: 'Alerts are not available right now' }); }
});

router.post('/subscribe', requireAuth, async (req: Request, res: Response) => {
  const s = req.body?.subscription;
  const endpoint = typeof s?.endpoint === 'string' ? s.endpoint : '';
  const p256dh = typeof s?.keys?.p256dh === 'string' ? s.keys.p256dh : '';
  const auth = typeof s?.keys?.auth === 'string' ? s.keys.auth : '';
  if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !p256dh || !auth) { res.status(400).json({ error: 'This device could not be set up for alerts' }); return; }
  try {
    // One device belongs to whoever signed in on it last.
    await sql`
      INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
      VALUES (${req.user!.userId}, ${endpoint}, ${p256dh}, ${auth}, ${String(req.headers['user-agent'] ?? '').slice(0, 300)})
      ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, user_agent = EXCLUDED.user_agent`;
    res.status(201).json({ ok: true });
  } catch (e) { console.error('[push subscribe]', e); res.status(500).json({ error: 'Could not turn alerts on' }); }
});

router.post('/unsubscribe', requireAuth, async (req: Request, res: Response) => {
  const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : '';
  try { await sql`DELETE FROM push_subscriptions WHERE endpoint = ${endpoint} AND user_id = ${req.user!.userId}`; res.json({ ok: true }); }
  catch (e) { console.error('[push unsubscribe]', e); res.status(500).json({ error: 'Could not turn alerts off' }); }
});

/** "Send me a test alert" — to check it works on this device. */
router.post('/test', requireAuth, async (req: Request, res: Response) => {
  await sendPush(req.user!.userId, { title: 'Alerts are on ✅', body: "You'll get booking requests and updates here, even when Vyasa is closed.", link: '/', tag: 'test' });
  res.json({ ok: true });
});

export default router;
