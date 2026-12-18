import { Router, Request, Response, NextFunction } from 'express';
import { randomBytes } from 'crypto';
import sql from '../db';
import { requireAuth } from '../middleware/auth';
import { fileLink, storageReady } from '../lib/storage';
import { istDateStr } from './appointments';
import { accountRecords, profileToApi } from './portal';

// The patient's health card and what it opens.
//   - The card (in the app, shared as a picture, printed): name, blood group, allergies,
//     conditions, someone to call, the Vyasa Health ID and a QR.
//   - The QR opens an emergency page for anyone: only what the card shows, plus the medicines
//     they take now if the patient allows. Never the records. The patient can turn it off, or make
//     a new QR (an old printed card then stops working).
//   - The full record goes only by a link the patient makes for someone, for 1, 7 or 30 days;
//     they can cancel it and see how often it was opened. Vyasa doctors still open the record by
//     Health ID + mobile number.
// Two routers: the patient's side is mounted at /portal, the public pages at /public/….

export const healthCardPortal = Router();
export const healthCardPublic = Router();
export const sharedRecordsPublic = Router();

class Bad extends Error {}
const fail = (m: string): never => { throw new Bad(m); };
const handle = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch(e => {
    if (e instanceof Bad) { res.status(400).json({ error: e.message }); return; }
    console.error('[health card]', e); next(e);
  });
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const app = () => (process.env.FRONTEND_URL || 'https://app.vyasaa.com').replace(/\/$/, '');
const cardUrl = (token: string) => `${app()}/health-card/${token}`;
const shareUrl = (token: string) => `${app()}/shared/${token}`;
const NONE = /^(nil|none|no|nkda|nka|no known( drug)? allerg(y|ies)|not known|-)$/i;

/** The medicines this person takes now, from Vyasa prescriptions (running courses only). */
async function currentMeds(profileId: string) {
  const today = istDateStr(0);
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const rows = await sql`
    SELECT DISTINCT ON (lower(rx.drug)) rx.drug, rx.dose, rx.frequency, rx.route, rx.doctor_name, rx.prescribed_at
    FROM prescriptions rx JOIN patient_links pl ON pl.patient_id = rx.patient_id
    WHERE pl.profile_id = ${profileId} AND rx.status = 'active'
      AND (rx.ends_on >= ${today}::date OR (rx.ends_on IS NULL AND rx.prescribed_at >= ${since}))
    ORDER BY lower(rx.drug), rx.prescribed_at DESC`;
  return rows.slice(0, 20).map(r => ({ drug: String(r.drug), dose: r.dose ?? '', frequency: r.frequency ?? '', route: r.route ?? '', by: r.doctor_name ?? '' }));
}

/** What the card shows (the same on the card, the emergency page and a shared record's header). */
function cardFace(p: Record<string, any>) {
  const a = profileToApi(p);
  return {
    name: a.name, age: a.age ?? null, sex: a.sex ?? '', bloodGroup: a.bloodGroup, allergies: a.allergies, conditions: a.conditions,
    emergencyName: a.emergencyName, emergencyPhone: a.emergencyPhone, healthId: a.healthId,
  };
}

async function myProfile(req: Request, res: Response): Promise<Record<string, any> | null> {
  if (req.user?.role !== 'patient') { res.status(403).json({ error: 'Only for patient accounts' }); return null; }
  const [p] = await sql`SELECT * FROM patient_profiles WHERE id = ${String(req.params.id)} AND account_id = ${req.user.userId}`;
  if (!p) { res.status(404).json({ error: 'Profile not found' }); return null; }
  return p;
}

function shareToApi(s: Record<string, any>) {
  const now = Date.now();
  return {
    token: s.token, url: shareUrl(String(s.token)), label: s.label ?? '', createdAt: s.created_at, expiresAt: s.expires_at,
    active: !s.revoked_at && new Date(s.expires_at).getTime() > now, cancelled: !!s.revoked_at,
    views: Number(s.views) || 0, lastViewedAt: s.last_viewed_at ?? null,
  };
}

// ─── The patient ─────────────────────────────────────────────────────────────

/**
 * Everything for the health card screen: the card, its QR link, the medicines it may show, what
 * doctors noted that isn't on the card yet (to add with a tap), and the record links made.
 */
healthCardPortal.get('/profiles/:id/card', requireAuth, handle(async (req, res) => {
  let p = await myProfile(req, res); if (!p) return;
  if (!p.card_token) {
    [p] = await sql`UPDATE patient_profiles SET card_token = ${randomBytes(12).toString('base64url')} WHERE id = ${p.id} AND card_token IS NULL RETURNING *`;
    if (!p) [p] = await sql`SELECT * FROM patient_profiles WHERE id = ${String(req.params.id)}`;
  }
  const profile = profileToApi(p);
  const recs = await sql`
    SELECT p.allergies, (SELECT jsonb_agg(DISTINCT c) FROM visits v, jsonb_array_elements_text(COALESCE(v.data->'comorbidities', '[]'::jsonb)) c
                         WHERE v.patient_id = p.id AND v.voided_at IS NULL) AS conditions
    FROM patient_links pl JOIN patients p ON p.id = pl.patient_id AND p.deleted_at IS NULL
    WHERE pl.profile_id = ${p.id}`;
  const have = (list: string[]) => new Set(list.map(x => x.toLowerCase()));
  const hasA = have(profile.allergies as string[]), hasC = have(profile.conditions as string[]);
  const allergies = [...new Set(recs.flatMap(r => (Array.isArray(r.allergies) ? r.allergies : []).map((x: unknown) => String(x).trim())))]
    .filter(x => x && !NONE.test(x) && !hasA.has(x.toLowerCase()));
  const conditions = [...new Set(recs.flatMap(r => (Array.isArray(r.conditions) ? r.conditions : []).map((x: unknown) => String(x).trim())))]
    .filter(x => x && !hasC.has(x.toLowerCase()));
  const shares = await sql`SELECT * FROM record_shares WHERE profile_id = ${p.id} AND account_id = ${req.user!.userId} ORDER BY created_at DESC LIMIT 20`;
  res.json({
    profile, cardUrl: cardUrl(String(p.card_token)), meds: await currentMeds(String(p.id)),
    suggestions: { allergies: allergies.slice(0, 10), conditions: conditions.slice(0, 10) },
    shares: shares.map(shareToApi),
  });
}));

/** A new QR: the old one (on a printed or shared card) stops opening anything. */
healthCardPortal.post('/profiles/:id/card/new-qr', requireAuth, handle(async (req, res) => {
  const p = await myProfile(req, res); if (!p) return;
  const token = randomBytes(12).toString('base64url');
  await sql`UPDATE patient_profiles SET card_token = ${token} WHERE id = ${p.id}`;
  res.json({ cardUrl: cardUrl(token) });
}));

/** Share this person's full record with someone, for 1, 7 or 30 days. */
healthCardPortal.post('/profiles/:id/shares', requireAuth, handle(async (req, res) => {
  const p = await myProfile(req, res); if (!p) return;
  const days = Number(req.body?.days);
  if (![1, 7, 30].includes(days)) fail('Choose for how long: 1 day, 7 days or 30 days');
  const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM record_shares WHERE account_id = ${req.user!.userId} AND created_at > NOW() - INTERVAL '1 day'`;
  if (Number(n) >= 30) fail('Too many links today — cancel ones you no longer need and try tomorrow');
  const [s] = await sql`
    INSERT INTO record_shares (token, account_id, profile_id, label, expires_at)
    VALUES (${randomBytes(18).toString('base64url')}, ${req.user!.userId}, ${p.id}, ${str(req.body?.label, 80) || null}, NOW() + make_interval(days => ${days}))
    RETURNING *`;
  res.status(201).json(shareToApi(s));
}));

/** Stop a record link at once. */
healthCardPortal.post('/shares/:token/cancel', requireAuth, handle(async (req, res) => {
  if (req.user?.role !== 'patient') { res.status(403).json({ error: 'Only for patient accounts' }); return; }
  const [s] = await sql`
    UPDATE record_shares SET revoked_at = COALESCE(revoked_at, NOW())
    WHERE token = ${String(req.params.token)} AND account_id = ${req.user.userId} RETURNING *`;
  if (!s) { res.status(404).json({ error: 'Link not found' }); return; }
  res.json(shareToApi(s));
}));

// ─── The QR: emergency page, for anyone ──────────────────────────────────────

healthCardPublic.get('/:token', handle(async (req, res) => {
  const [p] = await sql`SELECT * FROM patient_profiles WHERE card_token = ${String(req.params.token)}`;
  if (!p || p.card_off) { res.status(404).json({ error: 'This health card is not active. Ask the person for their current card.' }); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ...cardFace(p), meds: p.card_meds !== false ? await currentMeds(String(p.id)) : null, updatedAt: p.updated_at ?? null });
}));

// ─── A record link the patient made ──────────────────────────────────────────

async function liveShare(req: Request, res: Response): Promise<Record<string, any> | null> {
  const [s] = await sql`SELECT * FROM record_shares WHERE token = ${String(req.params.token)}`;
  if (!s) { res.status(404).json({ error: 'This link is not valid.' }); return null; }
  if (s.revoked_at) { res.status(410).json({ error: 'The patient stopped sharing this record.' }); return null; }
  if (new Date(s.expires_at).getTime() <= Date.now()) { res.status(410).json({ error: 'This link has expired. Ask the patient for a new one.' }); return null; }
  return s;
}

sharedRecordsPublic.get('/:token', handle(async (req, res) => {
  const s = await liveShare(req, res); if (!s) return;
  const [p] = await sql`SELECT * FROM patient_profiles WHERE id = ${s.profile_id} AND account_id = ${s.account_id}`;
  if (!p) { res.status(404).json({ error: 'This record is no longer available.' }); return; }
  await sql`UPDATE record_shares SET views = views + 1, last_viewed_at = NOW() WHERE token = ${s.token}`;
  const files = await sql`
    SELECT id, kind, title, doc_date, mime, size, file_name, created_at FROM patient_files
    WHERE account_id = ${s.account_id} AND profile_id = ${s.profile_id} AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 200`;
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    person: cardFace(p), label: s.label ?? '', expiresAt: s.expires_at,
    meds: await currentMeds(String(p.id)),
    records: await accountRecords(Number(s.account_id), String(s.profile_id)),
    files: files.map(f => ({ id: f.id, kind: f.kind, title: f.title ?? '', docDate: f.doc_date ?? '', mime: f.mime, fileName: f.file_name ?? '', createdAt: f.created_at })),
  });
}));

sharedRecordsPublic.get('/:token/documents/:id/link', handle(async (req, res) => {
  const s = await liveShare(req, res); if (!s) return;
  if (!storageReady()) { res.status(503).json({ error: 'Files are not available right now' }); return; }
  const [f] = await sql`
    SELECT f.file_key, f.file_name, f.mime FROM visit_files f
    JOIN patient_links pl ON pl.patient_id = f.patient_id AND pl.account_id = ${s.account_id} AND pl.profile_id = ${s.profile_id}
    WHERE f.id = ${String(req.params.id)} AND f.for_patient AND f.deleted_at IS NULL`;
  if (!f) { res.status(404).json({ error: 'Document not found' }); return; }
  res.json({ url: await fileLink(String(f.file_key), String(f.file_name), String(f.mime), 600) });
}));

sharedRecordsPublic.get('/:token/files/:id/link', handle(async (req, res) => {
  const s = await liveShare(req, res); if (!s) return;
  if (!storageReady()) { res.status(503).json({ error: 'Files are not available right now' }); return; }
  const [f] = await sql`
    SELECT r2_key, file_name, title, mime FROM patient_files
    WHERE id = ${String(req.params.id)} AND account_id = ${s.account_id} AND profile_id = ${s.profile_id} AND deleted_at IS NULL`;
  if (!f) { res.status(404).json({ error: 'File not found' }); return; }
  res.json({ url: await fileLink(String(f.r2_key), String(f.file_name || f.title || 'report'), String(f.mime)) });
}));

sharedRecordsPublic.get('/:token/labs/:id/report', handle(async (req, res) => {
  const s = await liveShare(req, res); if (!s) return;
  const [row] = await sql`
    SELECT l.report_data_url FROM lab_orders l
    JOIN patient_links pl ON pl.patient_id = l.patient_id AND pl.account_id = ${s.account_id} AND pl.profile_id = ${s.profile_id}
    WHERE l.id = ${String(req.params.id)}`;
  if (!row?.report_data_url) { res.status(404).json({ error: 'No report uploaded' }); return; }
  res.json({ reportDataUrl: row.report_data_url });
}));

