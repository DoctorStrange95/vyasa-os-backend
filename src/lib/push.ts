import webpush from 'web-push';
import sql from '../db';
import { recordEvent } from './events';

// ─── Push alerts to people's phones and computers ────────────────────────────
// Browser push (Chrome / Edge / Android; iPhone once Vyasa is on the Home
// Screen). The keys are made once and kept in the database, so nothing needs
// setting up in Render (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY override them).
// Lock screens can be seen by anyone nearby: alerts never carry a patient's
// problem, only what happened and where to tap.

let ready: Promise<string> | null = null;

/** The public key browsers need to subscribe (makes the key pair the first time). */
export function pushPublicKey(): Promise<string> {
  ready ??= (async () => {
    let pub = (process.env.VAPID_PUBLIC_KEY ?? '').trim();
    let priv = (process.env.VAPID_PRIVATE_KEY ?? '').trim();
    if (!pub || !priv) {
      const [row] = await sql`SELECT value FROM app_settings WHERE key = 'push_keys'`;
      if (row?.value?.publicKey && row?.value?.privateKey) { pub = row.value.publicKey; priv = row.value.privateKey; }
      else {
        const k = webpush.generateVAPIDKeys();
        await sql`INSERT INTO app_settings (key, value) VALUES ('push_keys', ${JSON.stringify(k)}::jsonb) ON CONFLICT (key) DO NOTHING`;
        const [again] = await sql`SELECT value FROM app_settings WHERE key = 'push_keys'`; // another server may have won
        pub = again.value.publicKey; priv = again.value.privateKey;
      }
    }
    webpush.setVapidDetails(`mailto:${process.env.SUPPORT_EMAIL || 'support@vyasaa.com'}`, pub, priv);
    return pub;
  })().catch(e => { ready = null; throw e; });
  return ready;
}

export interface PushMessage { title: string; body?: string; link?: string; tag?: string; urgent?: boolean }

/** Alert every device this person switched on. Never throws. */
export async function sendPush(userId: number, m: PushMessage): Promise<void> {
  try {
    const subs = await sql`SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ${userId}`;
    if (!subs.length) return;
    await pushPublicKey();
    const payload = JSON.stringify({ title: m.title.slice(0, 80), body: (m.body ?? '').slice(0, 140), link: m.link || '/', tag: m.tag || undefined, urgent: !!m.urgent });
    await Promise.all(subs.map(async s => {
      try {
        await webpush.sendNotification({ endpoint: String(s.endpoint), keys: { p256dh: String(s.p256dh), auth: String(s.auth) } }, payload, { TTL: 60 * 60 * 24, urgency: 'high' });
        await sql`UPDATE push_subscriptions SET last_sent_at = NOW() WHERE id = ${s.id}`;
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) await sql`DELETE FROM push_subscriptions WHERE id = ${s.id}`; // switched off on that device
        else recordEvent('push_failed', 'A push alert could not be delivered', { status, reason: e instanceof Error ? e.message.slice(0, 160) : '' });
      }
    }));
  } catch (e) { console.error('[push]', e); }
}
