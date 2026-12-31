import { Router, Request, Response } from 'express';
import { createHmac, randomBytes } from 'crypto';
import sql from '../db';
import { requireAuth, requireSuperAdmin } from '../middleware/auth';
import { loadPeople, filterPeople, type Person } from './crm';
import { campaignEmail, directEmail, escapeHtml, sendMailNow, sendReplyableMail, type EmailBanner } from '../lib/mailer';
import { putFile, readFile, sniffType, storageReady } from '../lib/storage';
import { notifyUser } from '../lib/realtime';
import { getSettings } from '../lib/settings';
import { recordEvent } from '../lib/events';
import { sendPush } from '../lib/push';

// Campaigns: a message (email, in-app notification, or both) to a segment of
// people. Emails go out in the background, at most CRM_DAILY_EMAIL_CAP a day
// (default 250 — inside Brevo's free 300/day, leaving room for booking mail);
// bigger campaigns carry on the next day. Opens, clicks and unsubscribes are
// tracked per person. People who unsubscribed never get campaign messages
// (important messages about their own bookings and orders are separate).

export const campaigns = Router();
campaigns.use(requireAuth);
campaigns.use(requireSuperAdmin);
export const tracking = Router(); // public: /t/…

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const API = () => (process.env.PUBLIC_API_URL || 'https://vyasa-os-backend.onrender.com').replace(/\/$/, '');
let capCache = 250;
/** Campaign emails a day (CRM → Settings). */
const CAP = () => capCache;
const refreshCap = async () => { try { capCache = (await getSettings()).campaignDailyCap; } catch { /* keep last */ } };

// Signed per-person token for tracking links (no guessing other people's links).
const sign = (v: string) => createHmac('sha256', process.env.JWT_SECRET || 'vyasa').update(v).digest('base64url').slice(0, 22);
const tokenFor = (cid: number, uid: number) => `${cid}.${uid}.${sign(`${cid}.${uid}`)}`;
function readToken(t: string): { cid: number; uid: number } | null {
  const m = /^(\d+)\.(\d+)\.([\w-]{22})$/.exec(t);
  if (!m || sign(`${m[1]}.${m[2]}`) !== m[3]) return null;
  return { cid: Number(m[1]), uid: Number(m[2]) };
}

type Audience = { segment?: string; role?: string; tag?: string; city?: string; stage?: string; q?: string };
function audienceOf(v: unknown): Audience {
  const a = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  return { segment: str(a.segment, 40) || 'all', role: str(a.role, 20), tag: str(a.tag, 40), city: str(a.city, 60), stage: str(a.stage, 20), q: str(a.q, 80) };
}
async function optedOut(): Promise<Set<number>> {
  return new Set((await sql`SELECT id FROM users WHERE marketing_opt_out_at IS NOT NULL`).map(r => Number(r.id)));
}
/** Who a campaign reaches: the segment, minus blocked accounts and people who unsubscribed. */
async function audiencePeople(a: Audience, channel: string): Promise<{ people: Person[]; skippedOptOut: number; skippedNoEmail: number }> {
  const out = await optedOut();
  const base = filterPeople(await loadPeople(), a as Record<string, unknown>).filter(p => p.stage !== 'blocked');
  const notOut = base.filter(p => !out.has(p.id));
  const people = channel === 'email' ? notOut.filter(p => /@/.test(p.email)) : notOut;
  return { people, skippedOptOut: base.length - notOut.length, skippedNoEmail: notOut.length - people.length };
}

/** {name} {first_name} {city} → the person's own. */
function personalise(text: string, p: { name: string; city?: string }) {
  const bare = p.name.replace(/^\s*(dr\.?\s+)+/i, '').trim();
  const first = bare.split(/\s+/)[0] || 'there';
  return text.replace(/\{\s*name\s*\}/gi, p.name || 'there').replace(/\{\s*first_name\s*\}/gi, first).replace(/\{\s*city\s*\}/gi, p.city || 'your city');
}
/** Plain text with blank lines → email paragraphs (escaped). */
const paragraphs = (t: string) => t.split(/\n{2,}/).map(par =>
  `<p style="color:#334155;font-size:14px;line-height:1.7;margin:0 0 12px">${escapeHtml(par).replace(/\n/g, '<br/>')}</p>`).join('');

function campaignToApi(c: Record<string, any>) {
  return {
    id: Number(c.id), name: c.name, channel: c.channel, push: !!c.push, subject: c.subject ?? '', body: c.body ?? '', ctaLabel: c.cta_label ?? '', ctaUrl: c.cta_url ?? '',
    imageUrl: c.image_url ?? '', imageAlt: c.image_alt ?? '',
    audience: c.audience ?? {}, status: c.status, scheduledAt: c.scheduled_at ?? null, createdAt: c.created_at, startedAt: c.started_at ?? null, finishedAt: c.finished_at ?? null,
    stats: {
      recipients: Number(c.recipients ?? 0), sent: Number(c.n_sent ?? 0), failed: Number(c.n_failed ?? 0), queued: Number(c.n_queued ?? 0),
      opened: Number(c.n_opened ?? 0), clicked: Number(c.n_clicked ?? 0), unsubscribed: Number(c.n_unsub ?? 0),
    },
  };
}
async function campaignById(id: number) {
  const [c] = await sql`
    SELECT c.*,
      (SELECT COUNT(*) FROM crm_campaign_recipients r WHERE r.campaign_id = c.id AND r.status = 'sent')::int AS n_sent,
      (SELECT COUNT(*) FROM crm_campaign_recipients r WHERE r.campaign_id = c.id AND r.status = 'failed')::int AS n_failed,
      (SELECT COUNT(*) FROM crm_campaign_recipients r WHERE r.campaign_id = c.id AND r.status IN ('queued', 'sending'))::int AS n_queued,
      (SELECT COUNT(*) FROM crm_campaign_recipients r WHERE r.campaign_id = c.id AND r.opened_at IS NOT NULL)::int AS n_opened,
      (SELECT COUNT(*) FROM crm_campaign_recipients r WHERE r.campaign_id = c.id AND r.clicked_at IS NOT NULL)::int AS n_clicked,
      (SELECT COUNT(*) FROM crm_campaign_recipients r JOIN users u ON u.id = r.user_id
        WHERE r.campaign_id = c.id AND u.marketing_opt_out_at IS NOT NULL AND u.marketing_opt_out_at >= c.started_at)::int AS n_unsub
    FROM crm_campaigns c WHERE c.id = ${id}`;
  return c ?? null;
}
function fields(b: Record<string, unknown>) {
  const channel = ['email', 'inapp', 'both'].includes(str(b.channel, 10)) ? str(b.channel, 10) : 'email';
  const ctaUrl = str(b.ctaUrl, 500);
  if (ctaUrl && !/^https:\/\//.test(ctaUrl)) throw new Error('The button link must start with https://');
  return {
    name: str(b.name, 120) || 'Untitled campaign', channel, subject: str(b.subject, 200), body: str(b.body, 5000),
    cta_label: str(b.ctaLabel, 60) || null, cta_url: ctaUrl || null, audience: JSON.stringify(audienceOf(b.audience)),
    push: b.push === true, image_url: pictureUrl(b.imageUrl), image_alt: str(b.imageAlt, 150) || null,
  };
}

// ─── Email pictures ──────────────────────────────────────────────────────────
// A picture for the top of an email lives in R2 under email-images/, with an id that
// can't be guessed. Emails link to it on the app (app.vyasaa.com/mail-img/…), which
// Cloudflare serves straight from R2 and keeps at the edge — so it shows even while
// this server is asleep. Only pictures uploaded here are ever served that way.

const PICTURE_FILE = /^([A-Za-z0-9_-]{16})\.(jpg|png|gif|webp)$/;
const PICTURE_MAX = 3 * 1024 * 1024;
const APP_ORIGIN = () => (process.env.FRONTEND_URL || 'https://app.vyasaa.com').replace(/\/$/, '');
const LOCAL_APP = () => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(APP_ORIGIN());

/** Where an email picture is reached. On a test computer the app can't serve it, so this server does. */
function pictureBase(req: Request): string {
  return LOCAL_APP() ? `${req.protocol}://${req.get('host')}/t/img` : `${APP_ORIGIN()}/mail-img`;
}
/** A picture address a campaign or email may use: https (or this test computer's own server). */
function pictureUrl(v: unknown): string | null {
  const u = str(v, 500);
  if (!u) return null;
  if (/^https:\/\//.test(u) || (LOCAL_APP() && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(u))) return u;
  throw new Error('The picture must be uploaded here (or be an https:// link)');
}
const bannerOf = (c: Record<string, any>, link?: string): EmailBanner | undefined =>
  c.image_url ? { url: c.image_url, alt: c.image_alt || c.subject || c.name || '', link } : undefined;

/** Upload a picture for an email (base64). Returns the address to put in the email. */
campaigns.post('/images', async (req, res) => {
  try {
    if (!storageReady()) { res.status(503).json({ error: 'File storage (R2) isn\'t set up, so pictures can\'t be kept' }); return; }
    const raw = str(req.body?.data, 6_000_000).replace(/^data:[^;]+;base64,/, '');
    const body = Buffer.from(raw, 'base64');
    if (!body.length) { res.status(400).json({ error: 'Choose a picture' }); return; }
    if (body.length > PICTURE_MAX) { res.status(413).json({ error: 'The picture is over 3 MB — use a smaller one (about 1200 pixels wide is plenty)' }); return; }
    const gif = body.subarray(0, 6).toString('latin1');
    const mime = gif === 'GIF87a' || gif === 'GIF89a' ? 'image/gif' : sniffType(body);
    if (!mime || mime === 'application/pdf') { res.status(415).json({ error: 'Use a JPG, PNG, GIF or WebP picture' }); return; }
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }[mime];
    const id = randomBytes(12).toString('base64url');
    const key = `email-images/${id}.${ext}`;
    await putFile(key, body, mime);
    await sql`INSERT INTO email_images (id, r2_key, mime, bytes, name, created_by)
              VALUES (${id}, ${key}, ${mime}, ${body.length}, ${str(req.body?.name, 120) || null}, ${req.user!.userId})`;
    res.status(201).json({ url: `${pictureBase(req)}/${id}.${ext}` });
  } catch (e) { console.error('[email picture]', e); res.status(500).json({ error: 'Could not keep the picture' }); }
});

/** One email from the team to one person (CRM → person → Email), sent through Brevo. */
campaigns.post('/direct/:userId', async (req, res) => {
  try {
    const uid = Number(req.params.userId);
    const [u] = await sql`SELECT id, name, email, city FROM users WHERE id = ${uid}`;
    if (!u) { res.status(404).json({ error: 'Not found' }); return; }
    if (!/@/.test(String(u.email ?? '')) || /\.invalid$/i.test(String(u.email))) { res.status(400).json({ error: 'This person has no email address' }); return; }
    const subject = personalise(str(req.body?.subject, 200), u as { name: string; city: string });
    const body = personalise(str(req.body?.body, 5000), u as { name: string; city: string });
    if (!subject || !body) { res.status(400).json({ error: 'Write a subject and a message' }); return; }
    const ctaUrl = str(req.body?.ctaUrl, 500), ctaLabel = str(req.body?.ctaLabel, 60);
    if (ctaUrl && !/^https:\/\//.test(ctaUrl)) { res.status(400).json({ error: 'The button link must start with https://' }); return; }
    const imageUrl = pictureUrl(req.body?.imageUrl);
    await sendReplyableMail(String(u.email), subject, directEmail({
      title: escapeHtml(subject), bodyHtml: paragraphs(body),
      ctaLabel: ctaLabel && ctaUrl ? ctaLabel : undefined, ctaUrl: ctaLabel && ctaUrl ? ctaUrl : undefined,
      image: imageUrl ? { url: imageUrl, alt: str(req.body?.imageAlt, 150) || subject, link: ctaLabel && ctaUrl ? ctaUrl : undefined } : undefined,
    }));
    await sql`INSERT INTO email_logs (sent_by, recipient_id, recipient_email, recipient_name, template_name, subject)
              VALUES (${req.user!.userId}, ${uid}, ${u.email}, ${u.name ?? ''}, 'crm_direct', ${subject})`;
    res.json({ ok: true, to: u.email });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Could not send';
    if (/not set up/i.test(msg)) { res.status(503).json({ error: 'Email sending isn\'t set up yet — add the Brevo key in Render (see Health)' }); return; }
    if (/picture must/i.test(msg)) { res.status(400).json({ error: msg }); return; }
    console.error('[crm direct email]', e);
    recordEvent('email_failed', 'CRM email to one person not sent', { reason: msg.slice(0, 200) });
    res.status(502).json({ error: 'The email could not be sent. Please try again.' });
  }
});

/** The picture itself, for email clients (normally reached through the app's /mail-img/ helper). */
tracking.get('/img/:file', async (req, res) => {
  const m = PICTURE_FILE.exec(String(req.params.file));
  if (!m) { res.status(404).end(); return; }
  try {
    const [row] = await sql`SELECT r2_key, mime FROM email_images WHERE id = ${m[1]}`;
    if (!row) { res.status(404).end(); return; }
    const f = await readFile(String(row.r2_key));
    res.setHeader('Content-Type', String(row.mime));
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Access-Control-Allow-Origin', '*');
    // Email apps and the CRM preview show it from other addresses (the default allows only this one).
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.end(f.body);
  } catch (e) { console.error('[email picture read]', e); res.status(404).end(); }
});

// ─── Admin ───────────────────────────────────────────────────────────────────
campaigns.get('/', async (_req, res) => {
  try {
    const rows = await sql`SELECT id FROM crm_campaigns ORDER BY created_at DESC LIMIT 100`;
    const list = [];
    for (const r of rows) list.push(campaignToApi((await campaignById(Number(r.id)))!));
    const [{ today }] = await sql`
      SELECT COUNT(*)::int AS today FROM crm_campaign_recipients r JOIN crm_campaigns c ON c.id = r.campaign_id
      WHERE r.status = 'sent' AND c.channel IN ('email', 'both') AND (r.sent_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date`;
    const [{ out }] = await sql`SELECT COUNT(*)::int AS out FROM users WHERE marketing_opt_out_at IS NOT NULL`;
    await refreshCap();
    res.json({ campaigns: list, dailyCap: CAP(), sentToday: today, unsubscribed: out });
  } catch (e) { console.error('[campaigns]', e); res.status(500).json({ error: 'Could not load campaigns' }); }
});

campaigns.post('/audience', async (req, res) => {
  try {
    const channel = str(req.body?.channel, 10) || 'email';
    const { people, skippedOptOut, skippedNoEmail } = await audiencePeople(audienceOf(req.body?.audience), channel);
    const ids = people.map(p => p.id);
    const [{ n: withAlerts }] = ids.length ? await sql`SELECT COUNT(DISTINCT user_id)::int AS n FROM push_subscriptions WHERE user_id = ANY(${ids}::int[])` : [{ n: 0 }];
    res.json({ count: people.length, skippedOptOut, skippedNoEmail, withAlerts, sample: people.slice(0, 6).map(p => ({ id: p.id, name: p.name, role: p.role, city: p.city })) });
  } catch (e) { console.error('[campaign audience]', e); res.status(500).json({ error: 'Could not count the audience' }); }
});

campaigns.get('/:id', async (req, res) => {
  try {
    const c = await campaignById(Number(req.params.id));
    if (!c) { res.status(404).json({ error: 'Not found' }); return; }
    const recipients = await sql`
      SELECT r.user_id, r.name, r.email, r.status, r.error, r.sent_at, r.opened_at, r.clicked_at, u.role
      FROM crm_campaign_recipients r LEFT JOIN users u ON u.id = r.user_id
      WHERE r.campaign_id = ${c.id} ORDER BY r.clicked_at DESC NULLS LAST, r.opened_at DESC NULLS LAST, r.name LIMIT 300`;
    res.json({ ...campaignToApi(c), recipients: recipients.map(r => ({
      userId: Number(r.user_id), name: r.name ?? '', email: r.email ?? '', role: r.role ?? '', status: r.status, error: r.error ?? '',
      sentAt: r.sent_at ?? null, openedAt: r.opened_at ?? null, clickedAt: r.clicked_at ?? null })) });
  } catch (e) { console.error('[campaign]', e); res.status(500).json({ error: 'Could not load the campaign' }); }
});

campaigns.post('/', async (req, res) => {
  try {
    const f = fields(req.body ?? {});
    const [c] = await sql`
      INSERT INTO crm_campaigns (name, channel, subject, body, cta_label, cta_url, audience, push, image_url, image_alt, created_by)
      VALUES (${f.name}, ${f.channel}, ${f.subject}, ${f.body}, ${f.cta_label}, ${f.cta_url}, ${f.audience}::jsonb, ${f.push}, ${f.image_url}, ${f.image_alt}, ${req.user!.userId}) RETURNING id`;
    res.status(201).json(campaignToApi((await campaignById(Number(c.id)))!));
  } catch (e) { res.status(400).json({ error: e instanceof Error ? e.message : 'Could not save' }); }
});

campaigns.put('/:id', async (req, res) => {
  try {
    const f = fields(req.body ?? {});
    const [c] = await sql`
      UPDATE crm_campaigns SET name = ${f.name}, channel = ${f.channel}, subject = ${f.subject}, body = ${f.body}, cta_label = ${f.cta_label},
        cta_url = ${f.cta_url}, audience = ${f.audience}::jsonb, push = ${f.push}, image_url = ${f.image_url}, image_alt = ${f.image_alt}
      WHERE id = ${Number(req.params.id)} AND status = 'draft' RETURNING id`;
    if (!c) { res.status(409).json({ error: 'Only a draft can be changed' }); return; }
    res.json(campaignToApi((await campaignById(Number(c.id)))!));
  } catch (e) { res.status(400).json({ error: e instanceof Error ? e.message : 'Could not save' }); }
});

/** Send it to yourself first, exactly as recipients will see it. */
campaigns.post('/:id/test', async (req, res) => {
  try {
    const c = await campaignById(Number(req.params.id));
    if (!c) { res.status(404).json({ error: 'Not found' }); return; }
    const [me] = await sql`SELECT name, email, city FROM users WHERE id = ${req.user!.userId}`;
    if (!me?.email) { res.status(400).json({ error: 'Your account has no email' }); return; }
    const t = tokenFor(0, 0);
    await sendMailNow(me.email as string, `[Test] ${personalise(c.subject || c.name, me as { name: string; city: string })}`, campaignEmail({
      title: personalise(c.subject || c.name, me as { name: string; city: string }), bodyHtml: paragraphs(personalise(c.body, me as { name: string; city: string })),
      ctaLabel: c.cta_label ?? undefined, ctaUrl: c.cta_url ?? undefined, unsubscribeUrl: `${API()}/t/u/${t}`, pixelUrl: `${API()}/t/o/${t}.gif`,
      image: bannerOf(c, c.cta_url ?? undefined),
    }));
    res.json({ ok: true, to: me.email });
  } catch (e) { console.error('[campaign test]', e); res.status(500).json({ error: e instanceof Error ? e.message : 'Could not send the test' }); }
});

/** Lock the audience and send now, or at a set time. */
campaigns.post('/:id/send', async (req, res) => {
  try {
    const c = await campaignById(Number(req.params.id));
    if (!c) { res.status(404).json({ error: 'Not found' }); return; }
    if (c.status !== 'draft') { res.status(409).json({ error: 'This campaign was already sent or scheduled' }); return; }
    if (c.channel !== 'inapp' && !String(c.subject ?? '').trim()) { res.status(400).json({ error: 'Write a subject line' }); return; }
    if (String(c.body ?? '').trim().length < 10) { res.status(400).json({ error: 'Write the message' }); return; }
    const at = str(req.body?.scheduledAt, 40);
    const when = at ? new Date(at) : new Date();
    if (Number.isNaN(when.getTime())) { res.status(400).json({ error: 'Choose a valid time' }); return; }
    const { people } = await audiencePeople(audienceOf(c.audience), c.channel);
    if (!people.length) { res.status(400).json({ error: 'Nobody in this audience can receive it' }); return; }
    await sql`
      INSERT INTO crm_campaign_recipients (campaign_id, user_id, email, name)
      SELECT ${c.id}, x.uid, x.email, x.name FROM unnest(${people.map(p => p.id)}::int[], ${people.map(p => p.email)}::text[], ${people.map(p => p.name)}::text[]) AS x(uid, email, name)
      ON CONFLICT DO NOTHING`;
    await sql`UPDATE crm_campaigns SET status = 'scheduled', scheduled_at = ${when.toISOString()}, recipients = ${people.length} WHERE id = ${c.id} AND status = 'draft'`;
    void tick();
    res.json(campaignToApi((await campaignById(Number(c.id)))!));
  } catch (e) { console.error('[campaign send]', e); res.status(500).json({ error: 'Could not send' }); }
});

campaigns.post('/:id/cancel', async (req, res) => {
  try {
    await sql`UPDATE crm_campaigns SET status = 'cancelled', finished_at = NOW() WHERE id = ${Number(req.params.id)} AND status IN ('scheduled', 'sending')`;
    await sql`UPDATE crm_campaign_recipients SET status = 'skipped' WHERE campaign_id = ${Number(req.params.id)} AND status = 'queued'`;
    res.json(campaignToApi((await campaignById(Number(req.params.id)))!));
  } catch (e) { console.error('[campaign cancel]', e); res.status(500).json({ error: 'Could not cancel' }); }
});

campaigns.delete('/:id', async (req, res) => {
  try {
    const [c] = await sql`DELETE FROM crm_campaigns WHERE id = ${Number(req.params.id)} AND status = 'draft' RETURNING id`;
    if (!c) { res.status(409).json({ error: 'Only a draft can be deleted' }); return; }
    res.json({ ok: true });
  } catch (e) { console.error('[campaign delete]', e); res.status(500).json({ error: 'Could not delete' }); }
});

// ─── Background sending ──────────────────────────────────────────────────────
// The worker runs only when there is something to send: when a campaign is sent or
// scheduled, at a scheduled campaign's time, every minute while emails are going out,
// and after midnight when today's email cap is used up. With nothing waiting it does
// not touch the database at all, so the database can sleep.
let busy = false;
let again = false;
let timer: ReturnType<typeof setTimeout> | null = null;
const MAX_WAIT = 20 * 24 * 3_600_000; // longer than setTimeout allows → look again then

async function planNext(): Promise<void> {
  if (timer) { clearTimeout(timer); timer = null; }
  const [w] = await sql`
    SELECT
      EXISTS (SELECT 1 FROM crm_campaign_recipients r JOIN crm_campaigns c ON c.id = r.campaign_id
              WHERE r.status = 'queued' AND c.status = 'sending' AND c.channel IN ('email', 'both')) AS emails_waiting,
      (SELECT COUNT(*)::int FROM crm_campaign_recipients r JOIN crm_campaigns c ON c.id = r.campaign_id
       WHERE r.status = 'sent' AND c.channel IN ('email', 'both')
         AND (r.sent_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date) AS sent_today,
      (SELECT MIN(scheduled_at) FROM crm_campaigns WHERE status = 'scheduled') AS next_at`;
  const waits: number[] = [];
  if (w.emails_waiting) {
    if (CAP() - Number(w.sent_today) > 0) waits.push(60_000);
    else {
      // Today's cap is used up: carry on just after midnight, India time.
      const ist = new Date(Date.now() + 5.5 * 3_600_000);
      const nextIstMidnight = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1) - 5.5 * 3_600_000;
      waits.push(nextIstMidnight - Date.now() + 60_000);
    }
  }
  if (w.next_at) waits.push(new Date(w.next_at as string).getTime() - Date.now());
  if (!waits.length) return; // nothing waiting: sleep until a campaign is sent or scheduled
  const ms = Math.min(Math.max(Math.min(...waits), 1_000), MAX_WAIT);
  timer = setTimeout(() => { timer = null; void tick(); }, ms);
}

export async function tick(): Promise<void> {
  if (busy) { again = true; return; } // a campaign sent while a round runs is picked up right after it
  busy = true;
  again = false;
  await refreshCap();
  try {
    // Campaigns whose time has come: in-app notifications go out at once.
    const starting = await sql`UPDATE crm_campaigns SET status = 'sending', started_at = NOW() WHERE status = 'scheduled' AND scheduled_at <= NOW() RETURNING *`;
    for (const c of starting) {
      if (c.channel === 'inapp' || c.channel === 'both') {
        const rs = await sql`
          SELECT r.user_id, u.name, u.city FROM crm_campaign_recipients r JOIN users u ON u.id = r.user_id
          WHERE r.campaign_id = ${c.id}`;
        const ids = rs.map(r => Number(r.user_id));
        // Each person sees their own name; a clickable notification goes through the click tracker.
        const who = (r: Record<string, any>) => ({ name: String(r.name || ''), city: r.city ? String(r.city) : undefined });
        const titles = rs.map(r => personalise(c.subject || c.name, who(r)).slice(0, 200));
        const messages = rs.map(r => personalise(String(c.body), who(r)).slice(0, 480));
        const links = ids.map(uid => (c.cta_url ? `${API()}/t/c/${tokenFor(Number(c.id), uid)}` : ''));
        await sql`
          INSERT INTO notifications (user_id, type, title, message, entity_type, entity_id, link)
          SELECT x.uid, 'campaign', x.title, x.message, 'campaign', ${String(c.id)}, NULLIF(x.link, '')
          FROM unnest(${ids}::int[], ${titles}::text[], ${messages}::text[], ${links}::text[]) AS x(uid, title, message, link)`;
        for (const r of rs) notifyUser(Number(r.user_id), 'notification', { type: 'campaign' });
        if (c.channel === 'inapp') await sql`UPDATE crm_campaign_recipients SET status = 'sent', sent_at = NOW() WHERE campaign_id = ${c.id}`;
      }
      // Also as a phone alert, if the campaign asked for it (only reaches people who switched alerts on).
      if (c.push) {
        const people = await sql`
          SELECT DISTINCT r.user_id, u.name, u.city FROM crm_campaign_recipients r JOIN users u ON u.id = r.user_id
          JOIN push_subscriptions ps ON ps.user_id = r.user_id WHERE r.campaign_id = ${c.id}`;
        for (let i = 0; i < people.length; i += 25) {
          await Promise.all(people.slice(i, i + 25).map(r => {
            const who = { name: String(r.name || ''), city: r.city ? String(r.city) : undefined };
            const uid = Number(r.user_id);
            return sendPush(uid, {
              title: personalise(c.subject || c.name, who).slice(0, 80), body: personalise(String(c.body), who).replace(/\s+/g, ' ').slice(0, 140),
              link: c.cta_url ? `${API()}/t/c/${tokenFor(Number(c.id), uid)}` : '/', tag: `campaign:${c.id}`,
            });
          }));
        }
      }
    }
    // Emails, within today's cap.
    const [{ today }] = await sql`
      SELECT COUNT(*)::int AS today FROM crm_campaign_recipients r JOIN crm_campaigns c ON c.id = r.campaign_id
      WHERE r.status = 'sent' AND c.channel IN ('email', 'both') AND (r.sent_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date`;
    const room = Math.min(CAP() - Number(today), 40);
    if (room > 0) {
      const batch = await sql`
        UPDATE crm_campaign_recipients r SET status = 'sending'
        WHERE (r.campaign_id, r.user_id) IN (
          SELECT r2.campaign_id, r2.user_id FROM crm_campaign_recipients r2 JOIN crm_campaigns c2 ON c2.id = r2.campaign_id
          WHERE r2.status = 'queued' AND c2.status = 'sending' AND c2.channel IN ('email', 'both')
          ORDER BY r2.campaign_id, r2.user_id LIMIT ${room} FOR UPDATE OF r2 SKIP LOCKED)
        RETURNING r.campaign_id, r.user_id, r.email, r.name`;
      const cache = new Map<number, Record<string, any>>();
      for (const r of batch) {
        const cid = Number(r.campaign_id), uid = Number(r.user_id);
        if (!cache.has(cid)) { const [c] = await sql`SELECT * FROM crm_campaigns WHERE id = ${cid}`; cache.set(cid, c); }
        const c = cache.get(cid)!;
        const [u] = await sql`SELECT name, city, marketing_opt_out_at FROM users WHERE id = ${uid}`;
        if (!u || u.marketing_opt_out_at) { await sql`UPDATE crm_campaign_recipients SET status = 'skipped' WHERE campaign_id = ${cid} AND user_id = ${uid}`; continue; }
        const t = tokenFor(cid, uid);
        const subject = personalise(c.subject || c.name, u as { name: string; city: string });
        try {
          await sendMailNow(r.email as string, subject, campaignEmail({
            title: subject, bodyHtml: paragraphs(personalise(c.body, u as { name: string; city: string })),
            ctaLabel: c.cta_label ?? undefined, ctaUrl: c.cta_url ? `${API()}/t/c/${t}` : undefined,
            unsubscribeUrl: `${API()}/t/u/${t}`, pixelUrl: `${API()}/t/o/${t}.gif`,
            image: bannerOf(c, c.cta_url ? `${API()}/t/c/${t}` : undefined),
          }), { 'List-Unsubscribe': `<${API()}/t/u/${t}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
          await sql`UPDATE crm_campaign_recipients SET status = 'sent', sent_at = NOW() WHERE campaign_id = ${cid} AND user_id = ${uid}`;
          await sql`INSERT INTO email_logs (sent_by, recipient_id, recipient_email, recipient_name, template_name, subject)
                    VALUES (${c.created_by ?? null}, ${uid}, ${r.email}, ${r.name ?? ''}, ${`campaign:${cid}`}, ${subject})`;
        } catch (e) {
          await sql`UPDATE crm_campaign_recipients SET status = 'failed', error = ${e instanceof Error ? e.message.slice(0, 300) : 'failed'} WHERE campaign_id = ${cid} AND user_id = ${uid}`;
          recordEvent('campaign_failed', `Campaign email failed (campaign ${cid})`, { reason: e instanceof Error ? e.message.slice(0, 200) : 'failed' });
        }
        await new Promise(ok => setTimeout(ok, 120));
      }
    }
    await sql`
      UPDATE crm_campaigns c SET status = 'sent', finished_at = NOW()
      WHERE c.status = 'sending' AND NOT EXISTS (SELECT 1 FROM crm_campaign_recipients r WHERE r.campaign_id = c.id AND r.status IN ('queued', 'sending'))`;
  } catch (e) {
    console.error('[campaign worker]', e);
  } finally { busy = false; }
  if (again) { void tick(); return; }
  try { await planNext(); }
  catch (e) {
    // Could not read what is waiting (database away): look again in a few minutes.
    console.error('[campaign worker plan]', e);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void tick(); }, 5 * 60_000);
  }
}
/** Early campaign bell messages went out with {first_name} unfilled: fill them in. */
async function repairUnpersonalisedNotifications() {
  const rows = await sql`
    SELECT n.id, n.title, n.message, u.name, u.city FROM notifications n JOIN users u ON u.id = n.user_id
    WHERE n.type = 'campaign' AND (n.title LIKE '%{%' OR n.message LIKE '%{%')`;
  if (!rows.length) return;
  const who = (r: Record<string, any>) => ({ name: String(r.name || ''), city: r.city ? String(r.city) : undefined });
  await sql`
    UPDATE notifications n SET title = x.title, message = x.message
    FROM unnest(${rows.map(r => Number(r.id))}::int[], ${rows.map(r => personalise(String(r.title), who(r)))}::text[], ${rows.map(r => personalise(String(r.message ?? ''), who(r)))}::text[]) AS x(id, title, message)
    WHERE n.id = x.id`;
  console.log(`[crm] personalised ${rows.length} earlier campaign notification(s)`);
}

export async function startCampaignWorker() {
  // Anything left half-sent by a restart goes back in the queue.
  await sql`UPDATE crm_campaign_recipients SET status = 'queued' WHERE status = 'sending'`.catch(() => {});
  await repairUnpersonalisedNotifications().catch(e => console.error('[crm] notification repair failed', e));
  void tick(); // sends anything due, then waits only for what is still to come
}

// ─── Public tracking: open pixel, click, unsubscribe ─────────────────────────
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
tracking.get('/o/:token.gif', async (req, res) => {
  const t = readToken(String(req.params.token));
  if (t && t.cid) await sql`UPDATE crm_campaign_recipients SET opened_at = COALESCE(opened_at, NOW()) WHERE campaign_id = ${t.cid} AND user_id = ${t.uid}`.catch(() => {});
  res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, max-age=0' }).send(GIF);
});
tracking.get('/c/:token', async (req, res) => {
  const t = readToken(String(req.params.token));
  // Only ever redirect to the campaign's own link (never an address from the URL).
  const [c] = t ? await sql`SELECT cta_url FROM crm_campaigns WHERE id = ${t.cid}` : [];
  if (t && t.cid) {
    await sql`UPDATE crm_campaign_recipients SET clicked_at = COALESCE(clicked_at, NOW()), opened_at = COALESCE(opened_at, NOW())
              WHERE campaign_id = ${t.cid} AND user_id = ${t.uid}`.catch(() => {});
  }
  res.redirect(302, (c?.cta_url as string) || 'https://app.vyasaa.com');
});
const page = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:Inter,Arial,sans-serif;background:#f6f7fb;color:#0f172a;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.card{background:#fff;border-radius:18px;padding:32px;max-width:420px;box-shadow:0 10px 30px rgba(15,23,42,.08);text-align:center}
button{background:#0d9488;color:#fff;border:0;border-radius:10px;padding:12px 22px;font-weight:700;font-size:14px;cursor:pointer}p{color:#475569;line-height:1.6}</style></head>
<body><div class="card">${body}</div></body></html>`;
// A link scanner can open the page; only the button (POST) unsubscribes.
tracking.get('/u/:token', (req, res) => {
  const ok = !!readToken(String(req.params.token));
  res.send(page('Unsubscribe', ok
    ? `<h2>Stop updates from Vyasa?</h2><p>You'll still get messages about your own bookings, orders and reports.</p>
       <form method="post"><button type="submit">Unsubscribe</button></form>`
    : '<h2>This link is not valid</h2>'));
});
tracking.post('/u/:token', async (req, res) => {
  const t = readToken(String(req.params.token));
  if (t && t.uid) await sql`UPDATE users SET marketing_opt_out_at = COALESCE(marketing_opt_out_at, NOW()) WHERE id = ${t.uid}`.catch(() => {});
  res.send(page('Unsubscribed', '<h2>You’re unsubscribed</h2><p>You won’t get updates from Vyasa any more. Messages about your own bookings and orders still reach you.</p>'));
});
