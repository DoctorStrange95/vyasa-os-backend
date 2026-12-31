import { Router, Request, Response } from 'express';
import sql from '../db';
import { requireAuth, requireSuperAdmin } from '../middleware/auth';
import { isOnline, notifyUser, onlineNow } from '../lib/realtime';
import { addNotification } from '../lib/notify';
import { storageReady } from '../lib/storage';
import { cleanSetting, DEFAULTS, getSettings, saveSetting } from '../lib/settings';
import { relayHealth } from './calls';
import { consultDraftReminderEmail, sendMail } from '../lib/mailer';

// ─── CRM: Live · Attention · Health · Settings ───────────────────────────────
// What's happening now, which places need help, what's broken, and every
// platform setting. Super admin only. No patient names or complaints here.
const router = Router();
router.use(requireAuth);
router.use(requireSuperAdmin);

const GROUP: Record<string, string> = { patient: 'patients', doctor: 'doctors', clinic_admin: 'doctors', pharmacy: 'pharmacies', lab: 'labs', superadmin: 'team' };
const groupOf = (role: string) => GROUP[role] ?? 'clinic staff';
const key = (c: unknown) => String(c ?? '').trim().toLowerCase();
const title = (c: string) => c.replace(/\b\w/g, ch => ch.toUpperCase());

/** How the call's devices connected, from what each one reported (routes/calls.ts → diag). */
function connectionNote(diag: unknown): string | null {
  const d = (diag && typeof diag === 'object' ? diag : {}) as Record<string, { state?: string; route?: string; relayOffered?: boolean; remote?: string[]; at?: string }>;
  const sides = [d.doctor, d.patient].filter(Boolean).sort((a, b) => String(b!.at).localeCompare(String(a!.at)));
  const last = sides[0];
  if (!last) return null;
  if (last.state === 'connected') return last.route === 'relay' ? 'Connected through the relay' : 'Connected directly';
  const why = !last.relayOffered ? 'no relay set up' : !(last.remote ?? []).length ? 'no addresses from the other side' : 'networks blocked';
  return `Didn't connect — ${why}`;
}

/** Right now: who's online, who's searching for a doctor, what's waiting for an answer. */
router.get('/live', async (_req: Request, res: Response) => {
  try {
    const online = onlineNow();
    const onlineGroups: Record<string, number> = {};
    for (const [role, n] of Object.entries(online.byRole)) onlineGroups[groupOf(role)] = (onlineGroups[groupOf(role)] ?? 0) + n;

    const active = await sql`
      SELECT role,
        COUNT(*) FILTER (WHERE last_seen_at > NOW() - INTERVAL '15 minutes')::int AS m15,
        COUNT(*) FILTER (WHERE last_seen_at > NOW() - INTERVAL '24 hours')::int AS h24,
        COUNT(*) FILTER (WHERE last_seen_at > NOW() - INTERVAL '7 days')::int AS d7
      FROM users WHERE role <> 'superadmin' GROUP BY role`;
    const activeGroups: Record<string, { m15: number; h24: number; d7: number }> = {};
    for (const r of active) {
      const g = groupOf(String(r.role));
      const a = activeGroups[g] ?? (activeGroups[g] = { m15: 0, h24: 0, d7: 0 });
      a.m15 += r.m15; a.h24 += r.h24; a.d7 += r.d7;
    }

    // Patients searching for a doctor at this moment (no names or complaints).
    const searching = await sql`
      SELECT id, specialty, mode, city, created_at, expires_at,
        (SELECT COUNT(*)::int FROM care_request_targets t WHERE t.request_id = c.id) AS doctors_asked
      FROM care_requests c WHERE status = 'open' AND expires_at > NOW()
      ORDER BY created_at ASC LIMIT 50`;
    const [today] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM care_requests WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata') AS requests_today,
        (SELECT COUNT(*)::int FROM care_requests WHERE status = 'accepted' AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata') AS accepted_today,
        (SELECT COUNT(*)::int FROM booking_requests WHERE status = 'pending') AS bookings_waiting,
        (SELECT COUNT(*)::int FROM booking_requests WHERE status = 'pending' AND created_at < NOW() - INTERVAL '2 hours') AS bookings_waiting_long,
        (SELECT COUNT(*)::int FROM partner_orders WHERE status = 'sent') AS orders_waiting_partner,
        (SELECT COUNT(*)::int FROM partner_orders WHERE status = 'sent' AND created_at < NOW() - INTERVAL '2 hours') AS orders_waiting_long,
        (SELECT COUNT(*)::int FROM partner_orders WHERE status = 'quoted') AS orders_waiting_patient,
        (SELECT COUNT(*)::int FROM users WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' AND role <> 'superadmin') AS joined_today`;

    // Phone / video consults: today's, plus any from yesterday still waiting for a prescription.
    // Doctor's name only — no patient names or complaints.
    const calls = await sql`
      SELECT b.id, b.consultation_type, b.preferred_date, b.preferred_time, b.doctor_id, b.account_id, b.call_secs,
             b.call_started_at, b.call_live_at, b.call_ended_at, b.call_doctor_seen_at, b.call_patient_seen_at, b.call_diag,
             COALESCE(NULLIF(ps.doctor_name, ''), d.name) AS doctor_name,
             a.status AS appt_status, a.payment_status, a.pay_first_amount, a.consultation_fee
      FROM booking_requests b
      JOIN users d ON d.id = b.doctor_id
      LEFT JOIN pad_settings ps ON ps.user_id = b.doctor_id
      LEFT JOIN appointments a ON a.id = b.appointment_id
      WHERE b.status = 'confirmed' AND b.call_room IS NOT NULL
        AND b.preferred_date >= to_char((NOW() AT TIME ZONE 'Asia/Kolkata')::date - 1, 'YYYY-MM-DD')
        AND (b.preferred_date >= to_char((NOW() AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') OR COALESCE(a.status, '') <> 'completed')
      ORDER BY b.preferred_date DESC, b.preferred_time DESC LIMIT 60`;
    const todayIst = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
    const recent = (t: unknown, secs: number) => !!t && Date.now() - new Date(t as string).getTime() < secs * 1000;
    const callList = calls.map(r => {
      const live = recent(r.call_live_at, 3 * 3600) && (!r.call_ended_at || new Date(r.call_ended_at) < new Date(r.call_live_at));
      const doctorIn = recent(r.call_doctor_seen_at, 30), patientIn = recent(r.call_patient_seen_at, 30);
      const fee = r.payment_status === 'received' ? 'paid' : r.payment_status === 'waived' ? 'waived'
        : r.payment_status === 'reported' ? 'patient_says_paid' : r.payment_status === 'requested' ? 'due' : null;
      const date = String(r.preferred_date ?? '').slice(0, 10);
      const status =
        r.appt_status === 'completed' ? 'consulted'
        : live ? 'on_call'
        : Number(r.call_secs) > 0 ? 'rx_due'
        : r.pay_first_amount != null && (r.payment_status === 'requested' || r.payment_status === 'reported') ? 'pay_first'
        : doctorIn && !patientIn ? 'doctor_waiting'
        : patientIn && !doctorIn ? 'patient_waiting'
        : date < todayIst ? 'missed'
        : 'not_started';
      return {
        id: Number(r.id), mode: r.consultation_type === 'video' ? 'video' : 'phone', doctor: `Dr. ${String(r.doctor_name ?? '').replace(/^\s*dr\.?\s*/i, '')}`,
        date, time: String(r.preferred_time ?? '').slice(0, 5), status, fee, secs: Number(r.call_secs) || 0,
        doctorOnline: isOnline(Number(r.doctor_id)), patientOnline: r.account_id ? isOnline(Number(r.account_id)) : false,
        connection: connectionNote(r.call_diag),
      };
    });
    const callCounts = callList.reduce<Record<string, number>>((m, c) => { m[c.status] = (m[c.status] ?? 0) + 1; return m; }, {});

    res.json({
      calls: { list: callList, counts: callCounts },
      online: { total: online.total, groups: onlineGroups },
      active: activeGroups,
      searching: {
        total: searching.length,
        byMode: searching.reduce<Record<string, number>>((m, r) => { const k = String(r.mode ?? 'clinic'); m[k] = (m[k] ?? 0) + 1; return m; }, {}),
        waitingLong: searching.filter(r => Date.now() - new Date(r.created_at).getTime() > 30 * 60_000).length,
        list: searching.map(r => ({
          id: Number(r.id), specialty: r.specialty || 'Any doctor', mode: r.mode ?? 'clinic', city: r.city ?? '',
          since: r.created_at, expiresAt: r.expires_at, doctorsAsked: Number(r.doctors_asked) || 0,
        })),
      },
      today,
    });
  } catch (e) { console.error('[crm live]', e); res.status(500).json({ error: 'Could not load live view' }); }
});

/**
 * Stop a patient's search (one left open too long, a test, a duplicate). Its linked
 * phone / video (or clinic) request stops with it, doctors' pop-ups close, and the
 * patient is told they can search again in one tap with the same details.
 */
router.post('/searching/:id/stop', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const rows = await sql`
      UPDATE care_requests SET status = 'cancelled', closed_note = 'stopped_by_team'
      WHERE (id = ${id} OR id = (SELECT pair_id FROM care_requests WHERE id = ${id})) AND status = 'open'
      RETURNING id, account_id`;
    if (!rows.length) { res.status(404).json({ error: 'This search has already ended — a doctor may have accepted it.' }); return; }
    const ids = rows.map(r => Number(r.id));
    const targets = await sql`SELECT request_id, doctor_id FROM care_request_targets WHERE request_id = ANY(${ids}::int[])`;
    for (const t of targets) notifyUser(Number(t.doctor_id), 'care_request_closed', { id: Number(t.request_id) });
    const account = Number(rows[0].account_id);
    notifyUser(account, 'care_request_closed', { id });
    await addNotification(account, {
      type: 'care_stopped', title: 'Your search for a doctor was stopped',
      message: 'Search again in one tap — your details are kept. Or choose a doctor yourself.',
      entityType: 'care_request', entityId: String(id), link: `/patient/ask?watch=${id}`,
    }).catch(e => console.error('[crm stop search] notify', e));
    console.log('[crm] search stopped', ids.join(','), 'by', req.user?.userId);
    res.json({ ok: true, stopped: ids });
  } catch (e) { console.error('[crm stop search]', e); res.status(500).json({ error: 'Could not stop this search' }); }
});

/** Each place: patient demand against doctors, pharmacies and labs there — and what to do about it. */
router.get('/attention', async (_req: Request, res: Response) => {
  try {
    const demand = await sql`
      SELECT city,
        COUNT(*)::int AS requests,
        COUNT(*) FILTER (WHERE status = 'accepted')::int AS answered,
        COUNT(*) FILTER (WHERE status = 'expired' OR (status = 'open' AND expires_at < NOW()))::int AS unanswered,
        COUNT(*) FILTER (WHERE status = 'open' AND expires_at > NOW())::int AS searching
      FROM care_requests WHERE created_at > NOW() - INTERVAL '30 days' AND COALESCE(TRIM(city), '') <> ''
      GROUP BY city`;
    const doctors = await sql`
      SELECT COALESCE(NULLIF(TRIM((SELECT c.city FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) AND COALESCE(TRIM(c.city), '') <> '' ORDER BY c.created_at ASC LIMIT 1)), ''), u.city) AS city,
        (u.remote_phone IS TRUE OR u.remote_video IS TRUE) AS remote
      FROM users u WHERE u.role IN ('doctor', 'clinic_admin') AND u.approval_status = 'approved'`;
    const partners = await sql`
      SELECT p.city, p.kind, COUNT(*)::int AS n FROM partners p JOIN users u ON u.id = p.user_id
      WHERE u.approval_status = 'approved' AND COALESCE(TRIM(p.city), '') <> '' GROUP BY p.city, p.kind`;
    const waiting = await sql`
      SELECT city, kind, COUNT(*)::int AS n FROM service_waitlist WHERE notified_at IS NULL AND COALESCE(TRIM(city), '') <> '' GROUP BY city, kind`;
    const patients = await sql`
      SELECT city, COUNT(*)::int AS n FROM users WHERE role = 'patient' AND COALESCE(TRIM(city), '') <> '' GROUP BY city`;

    type Place = { city: string; requests: number; answered: number; unanswered: number; searching: number; doctors: number; remoteDoctors: number; pharmacies: number; labs: number; waitingPharmacy: number; waitingLab: number; patients: number };
    const places = new Map<string, Place>();
    const at = (c: unknown) => {
      const k = key(c);
      let p = places.get(k);
      if (!p) { p = { city: title(k), requests: 0, answered: 0, unanswered: 0, searching: 0, doctors: 0, remoteDoctors: 0, pharmacies: 0, labs: 0, waitingPharmacy: 0, waitingLab: 0, patients: 0 }; places.set(k, p); }
      return p;
    };
    for (const r of demand) { const p = at(r.city); p.requests += r.requests; p.answered += r.answered; p.unanswered += r.unanswered; p.searching += r.searching; }
    for (const r of doctors) { if (!key(r.city)) continue; const p = at(r.city); p.doctors += 1; if (r.remote) p.remoteDoctors += 1; }
    for (const r of partners) { const p = at(r.city); if (r.kind === 'lab') p.labs += r.n; else p.pharmacies += r.n; }
    for (const r of waiting) { const p = at(r.city); if (r.kind === 'lab') p.waitingLab += r.n; else p.waitingPharmacy += r.n; }
    for (const r of patients) { at(r.city).patients += r.n; }

    const scored = [...places.values()].map(p => {
      const reasons: string[] = [];
      let score = 0;
      if (p.unanswered) { reasons.push(`${p.unanswered} patient request${p.unanswered === 1 ? '' : 's'} went unanswered`); score += p.unanswered * 3; }
      if (p.searching) { reasons.push(`${p.searching} searching right now`); score += p.searching * 2; }
      if (p.requests && !p.doctors) { reasons.push('No doctor on Vyasa here'); score += 5; }
      else if (p.doctors && p.requests / p.doctors >= 5) { reasons.push(`${p.requests} requests for ${p.doctors} doctor${p.doctors === 1 ? '' : 's'}`); score += 3; }
      if (p.waitingPharmacy && !p.pharmacies) { reasons.push(`${p.waitingPharmacy} waiting for a pharmacy`); score += p.waitingPharmacy * 2; }
      if (p.waitingLab && !p.labs) { reasons.push(`${p.waitingLab} waiting for a lab`); score += p.waitingLab * 2; }
      if (p.patients >= 5 && !p.doctors) { reasons.push(`${p.patients} patients, no doctor`); score += 2; }
      return { ...p, score, reasons };
    }).sort((a, b) => b.score - a.score || b.requests - a.requests || b.patients - a.patients);

    res.json({ places: scored.slice(0, 200), needHelp: scored.filter(p => p.score > 0).length });
  } catch (e) { console.error('[crm attention]', e); res.status(500).json({ error: 'Could not load places' }); }
});

/** What's set up, what's failing, and what's been left waiting. */
router.get('/health', async (_req: Request, res: Response) => {
  try {
    const st = await getSettings();
    const keyId = (process.env.RAZORPAY_KEY_ID ?? '').trim();
    const setup = [
      { key: 'email', label: 'Email sending (Brevo)', ok: !!process.env.BREVO_API_KEY || !!process.env.SMTP_HOST, detail: process.env.BREVO_API_KEY ? 'Brevo connected' : process.env.SMTP_HOST ? 'SMTP connected' : 'Not set — no emails go out' },
      { key: 'storage', label: 'File storage (reports, certificates)', ok: storageReady(), detail: storageReady() ? 'Cloudflare R2 connected' : 'Not set — uploads fail' },
      { key: 'payments', label: 'Online payments (Razorpay)', ok: !st.proPaymentsEnabled || (!!keyId && !!process.env.RAZORPAY_KEY_SECRET), detail: !keyId ? (st.proPaymentsEnabled ? 'Pro is on but no keys — payments fail' : 'Not needed yet (Pro is off)') : `${keyId.startsWith('rzp_live_') ? 'Live' : 'Test'} keys${st.proPaymentsEnabled ? '' : ' · Pro is off'}` },
      { key: 'calls', label: 'Call relay (phone & video consults)', ...(await relayHealth()) },
      { key: 'webhook', label: 'Payment backup (webhook)', ok: !st.proPaymentsEnabled || !!process.env.RAZORPAY_WEBHOOK_SECRET, detail: process.env.RAZORPAY_WEBHOOK_SECRET ? 'Set' : 'Not set (recommended before charging)' },
    ];
    const counts = await sql`
      SELECT kind, COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')::int AS d1, COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')::int AS d7
      FROM system_events GROUP BY kind`;
    const latest = await sql`SELECT id, kind, message, detail, created_at FROM system_events ORDER BY created_at DESC LIMIT 40`;
    const [stuck] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM care_requests WHERE (status = 'expired' OR (status = 'open' AND expires_at < NOW())) AND created_at > NOW() - INTERVAL '7 days') AS unanswered_requests_7d,
        (SELECT COUNT(*)::int FROM booking_requests WHERE status = 'pending' AND created_at < NOW() - INTERVAL '2 hours') AS bookings_waiting_2h,
        (SELECT COUNT(*)::int FROM partner_orders WHERE status = 'sent' AND created_at < NOW() - INTERVAL '2 hours') AS orders_unanswered_2h,
        (SELECT COUNT(*)::int FROM users WHERE approval_status = 'pending' AND role IN ('clinic_admin', 'clinic_manager', 'pharmacy', 'lab') AND created_at < NOW() - INTERVAL '2 days') AS approvals_waiting_2d,
        (SELECT COUNT(*)::int FROM crm_campaign_recipients WHERE status = 'failed') AS campaign_emails_failed`;
    res.json({
      setup,
      failures: counts.map(c => ({ kind: c.kind, last24h: c.d1, last7d: c.d7 })),
      latest: latest.map(e => ({ id: Number(e.id), kind: e.kind, message: e.message, detail: e.detail, at: e.created_at })),
      waiting: stuck,
      server: { upSince: new Date(Date.now() - process.uptime() * 1000).toISOString(), memoryMb: Math.round(process.memoryUsage().rss / 1048576) },
    });
  } catch (e) { console.error('[crm health]', e); res.status(500).json({ error: 'Could not load health' }); }
});

/** Every platform setting, with its default and when it was last changed. */
router.get('/settings', async (_req: Request, res: Response) => {
  try {
    const values = await getSettings();
    const changed = await sql`SELECT s.key, s.updated_at, u.name FROM app_settings s LEFT JOIN users u ON u.id = s.updated_by`;
    res.json({ values, defaults: DEFAULTS(), changed: Object.fromEntries(changed.map(c => [c.key, { at: c.updated_at, by: c.name ?? '' }])) });
  } catch (e) { console.error('[crm settings]', e); res.status(500).json({ error: 'Could not load settings' }); }
});

router.put('/settings/:key', async (req: Request, res: Response) => {
  const k = String(req.params.key);
  const checked = cleanSetting(k, req.body?.value);
  if ('error' in checked) { res.status(400).json({ error: checked.error }); return; }
  try {
    await saveSetting(k, checked.value, req.user!.userId);
    res.json({ values: await getSettings() });
  } catch (e) { console.error('[crm setting save]', e); res.status(500).json({ error: 'Could not save' }); }
});

// ─── Visitors: where people come from and where they stop ───────────────────
// Built from page_events: the website and the app send each visit with one anonymous
// visitor id. Once that visitor signs in, the id is linked to the account, so the
// account's consult requests and bookings tell us who reached the end.
// Counts only — no names. Vyasa's own team (doctors, staff, admins with older
// accounts) is left out, so their daily use doesn't swamp the numbers.

const VISIT_BOT = 'bot|crawl|spider|slurp|facebookexternalhit|headless|lighthouse|pingdom|uptime|preview';

/** Midnight in India, `daysBack` days ago. */
function istMidnight(daysBack: number): Date {
  const ist = new Date(Date.now() + 330 * 60_000);
  ist.setUTCHours(0, 0, 0, 0);
  return new Date(ist.getTime() - 330 * 60_000 - daysBack * 86_400_000);
}

/** A plain name for the page someone first landed on. */
function landingLabel(site: string | null, p: string | null): string {
  if (!p) return 'Unknown';
  const web = site === 'web';
  if (p.startsWith('/dr/')) return 'Doctor profile pages';
  if (p.startsWith('/doctors-in/')) return 'Doctors-in-city pages';
  if (p.startsWith('/specialists/')) return 'Specialist pages';
  if (/^\/(pharmacies-in|labs-in)\//.test(p)) return 'Pharmacy / lab city pages';
  if (web) return p === '/' ? 'Website home' : `Website ${p}`.slice(0, 60);
  if (p === '/') return 'App home';
  if (p.startsWith('/login')) return 'Sign-in page';
  if (p.startsWith('/signup/patient')) return 'Patient sign-up';
  if (p.startsWith('/patient/ask')) return 'Consult form';
  if (p.startsWith('/r/') || p.startsWith('/invite')) return 'Invite links';
  if (p.startsWith('/card')) return 'Health card links';
  if (p.startsWith('/call/')) return 'Call links';
  return `App ${p.replace(/\/\d+(?=\/|$)/g, '/…')}`.slice(0, 60);
}

type VisitorRow = {
  v: string; source: string | null; campaign: string | null; city: string | null; landing: string | null; landing_site: string | null;
  phone: boolean | null; views: number; looked: boolean; signin_page: boolean; signed: boolean; pro_interest: boolean; pro_form: boolean;
  first_at: string; uid: number | null; role: string | null; new_account: boolean | null; sent: boolean | null;
};

/** Devices that signed in to the same account are one person: their visits are joined, first visit first. */
function byPerson(rows: VisitorRow[]): VisitorRow[] {
  const m = new Map<string, VisitorRow>();
  for (const r of [...rows].sort((a, b) => new Date(a.first_at).getTime() - new Date(b.first_at).getTime())) {
    const key = r.uid ? `u${r.uid}` : `v${r.v}`;
    const p = m.get(key);
    if (!p) { m.set(key, { ...r }); continue; }
    p.source ??= r.source; p.campaign ??= r.campaign; p.city ??= r.city;
    p.phone = p.phone || r.phone; p.views += r.views;
    p.looked ||= r.looked; p.signin_page ||= r.signin_page; p.signed ||= r.signed;
    p.pro_interest ||= r.pro_interest; p.pro_form ||= r.pro_form;
  }
  return [...m.values()];
}

// ─── Unfinished consult forms: counts, and one reminder email each ───────────
// Counts only — never names, numbers or problems. A form counts as finished once that email's account
// has sent any request since, however they got there.
async function draftCounts() {
  await sql`DELETE FROM consult_drafts WHERE created_at < NOW() - INTERVAL '30 days'`;
  const [c] = await sql`
    WITH d AS (
      SELECT cd.*, EXISTS (
        SELECT 1 FROM care_requests cr JOIN users u ON u.id = cr.account_id
        WHERE cd.email IS NOT NULL AND lower(u.email) = cd.email AND cr.created_at >= cd.created_at
      ) AS finished_elsewhere
      FROM consult_drafts cd
    ), w AS (SELECT *, (done_at IS NULL AND NOT finished_elsewhere) AS waiting FROM d)
    SELECT COUNT(*) FILTER (WHERE waiting)::int AS open,
           COUNT(*) FILTER (WHERE waiting AND email IS NOT NULL)::int AS with_email,
           COUNT(*) FILTER (WHERE waiting AND email IS NULL AND has_phone)::int AS phone_only,
           COUNT(*) FILTER (WHERE waiting AND email IS NOT NULL AND reminded_at IS NULL AND updated_at < NOW() - INTERVAL '30 minutes')::int AS can_remind,
           COUNT(*) FILTER (WHERE reminded_at IS NOT NULL)::int AS reminded,
           COUNT(*) FILTER (WHERE NOT waiting)::int AS finished
    FROM w`;
  return { open: c.open, withEmail: c.with_email, phoneOnly: c.phone_only, canRemind: c.can_remind, reminded: c.reminded, finished: c.finished };
}

router.get('/consult-drafts', async (_req: Request, res: Response) => {
  try { res.json(await draftCounts()); }
  catch (e) { console.error('[crm drafts]', e); res.status(500).json({ error: 'Could not load' }); }
});

/** POST /consult-drafts/remind — one email to each unfinished form with an email (not in the last 30 minutes). */
router.post('/consult-drafts/remind', async (_req: Request, res: Response) => {
  try {
    const rows = await sql`
      UPDATE consult_drafts cd SET reminded_at = NOW()
      WHERE cd.done_at IS NULL AND cd.email IS NOT NULL AND cd.reminded_at IS NULL
        AND cd.updated_at < NOW() - INTERVAL '30 minutes' AND cd.created_at > NOW() - INTERVAL '30 days'
        AND NOT EXISTS (
          SELECT 1 FROM care_requests cr JOIN users u ON u.id = cr.account_id
          WHERE lower(u.email) = cd.email AND cr.created_at >= cd.created_at)
      RETURNING cd.token, cd.email`;
    const app = (process.env.FRONTEND_URL || 'https://app.vyasaa.com').replace(/\/$/, '');
    for (const r of rows) {
      const m = consultDraftReminderEmail(`${app}/patient/ask?draft=${encodeURIComponent(String(r.token))}`);
      sendMail(String(r.email), m.subject, m.html);
    }
    res.json({ sent: rows.length, ...(await draftCounts()) });
  } catch (e) { console.error('[crm drafts remind]', e); res.status(500).json({ error: 'Could not send' }); }
});

router.get('/visitors', async (req: Request, res: Response) => {
  const days = [1, 7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
  const since = istMidnight(days - 1);
  const chartDays = days === 1 ? 7 : days;
  const chartSince = istMidnight(chartDays - 1);

  const rows = await sql`
    WITH ev AS (
      SELECT visitor_id AS v, created_at, event_type, path, site, source, campaign, city, user_id, user_agent, metadata
      FROM page_events
      WHERE created_at >= ${since} AND visitor_id IS NOT NULL AND (user_agent IS NULL OR user_agent !~* ${VISIT_BOT})
    ),
    link AS (
      SELECT DISTINCT ON (pe.visitor_id) pe.visitor_id AS v, pe.user_id
      FROM page_events pe
      WHERE pe.user_id IS NOT NULL AND pe.visitor_id IN (SELECT v FROM ev)
      ORDER BY pe.visitor_id, pe.created_at DESC
    ),
    pv AS (
      SELECT v,
        (array_agg(source ORDER BY created_at) FILTER (WHERE source IS NOT NULL))[1] AS source,
        (array_agg(campaign ORDER BY created_at) FILTER (WHERE campaign IS NOT NULL))[1] AS campaign,
        (array_agg(city ORDER BY created_at) FILTER (WHERE city IS NOT NULL))[1] AS city,
        (array_agg(path ORDER BY created_at))[1] AS landing,
        (array_agg(site ORDER BY created_at))[1] AS landing_site,
        bool_or(user_agent ~* 'mobi|android|iphone|ipad') AS phone,
        COUNT(*) FILTER (WHERE event_type IN ('page_view', 'web_view'))::int AS views,
        bool_or((event_type = 'web_tap' AND metadata->>'kind' IN ('consult', 'video', 'find', 'doctor', 'patient_signup'))
                OR path ~ '^/(patient/ask|dr/|find|doctors-in/|specialists/|consult-online)') AS looked,
        -- The sign-in page, or the consult form's own last step ("save it to your account") for a signed-out visitor.
        bool_or((site IS DISTINCT FROM 'web' AND path ~ '^/(login|signup/patient)') OR event_type = 'consult_last_step') AS signin_page,
        bool_or(user_id IS NOT NULL) AS signed,
        bool_or((site = 'web' AND path ~ '^/(doctors|pharmacy|labs)$')
                OR (event_type = 'web_tap' AND metadata->>'kind' IN ('doctor_signup', 'clinic_signup', 'pharmacy_signup', 'lab_signup'))) AS pro_interest,
        bool_or(site IS DISTINCT FROM 'web' AND path ~ '^/(register|org-register|signup/(pharmacy|lab))') AS pro_form,
        MIN(created_at) AS first_at
      FROM ev GROUP BY v
    )
    SELECT pv.*, u.id AS uid, u.role, (u.created_at >= ${since}) AS new_account,
      (u.role = 'patient' AND (
         EXISTS (SELECT 1 FROM care_requests c WHERE c.account_id = u.id AND c.created_at >= ${since})
      OR EXISTS (SELECT 1 FROM booking_requests b WHERE b.account_id = u.id AND b.created_at >= ${since}))) AS sent
    FROM pv LEFT JOIN link ON link.v = pv.v LEFT JOIN users u ON u.id = link.user_id` as unknown as VisitorRow[];

  const daily = await sql`
    WITH d AS (
      SELECT DISTINCT to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day, visitor_id AS v
      FROM page_events
      WHERE created_at >= ${chartSince} AND visitor_id IS NOT NULL AND (user_agent IS NULL OR user_agent !~* ${VISIT_BOT})
    ),
    team AS (
      SELECT DISTINCT pe.visitor_id AS v FROM page_events pe JOIN users u ON u.id = pe.user_id
      WHERE pe.visitor_id IN (SELECT v FROM d) AND u.role <> 'patient' AND (u.role = 'superadmin' OR u.created_at < ${chartSince})
    )
    SELECT day, COUNT(*)::int AS visitors FROM d WHERE v NOT IN (SELECT v FROM team) GROUP BY day`;
  const [first] = await sql`SELECT MIN(created_at) AS at FROM page_events WHERE visitor_id IS NOT NULL`;

  // The team's own use is left out; a doctor who signed up in this period still counts.
  const people = byPerson(rows).filter(r => !(r.role && r.role !== 'patient' && (r.role === 'superadmin' || !r.new_account)));
  const patientStep = (r: VisitorRow) => (r.sent ? 5 : r.signed && r.role === 'patient' ? 4 : r.signin_page ? 3 : r.looked ? 2 : 1);
  const proStep = (r: VisitorRow) => (r.role && r.role !== 'patient' ? 3 : r.pro_form ? 2 : r.pro_interest ? 1 : 0);
  const patients = people.filter(r => !r.role || r.role === 'patient');
  const pros = people.filter(r => r.role !== 'patient');
  const atLeast = (list: VisitorRow[], step: (r: VisitorRow) => number, k: number) => list.filter(r => step(r) >= k).length;

  type Group = { visitors: number; looked: number; signedIn: number; sent: number; proSignups: number };
  const group = (key: (r: VisitorRow) => string | null) => {
    const m = new Map<string, Group>();
    for (const r of people) {
      const k = key(r);
      if (!k) continue;
      const g = m.get(k) ?? { visitors: 0, looked: 0, signedIn: 0, sent: 0, proSignups: 0 };
      g.visitors++;
      if (r.role !== 'patient' && r.role) g.proSignups++;
      else { const s = patientStep(r); if (s >= 2) g.looked++; if (s >= 4) g.signedIn++; if (s >= 5) g.sent++; }
      m.set(k, g);
    }
    return [...m.entries()].map(([name, g]) => ({ name, ...g })).sort((a, b) => b.visitors - a.visitors || b.sent - a.sent);
  };

  const byDay = new Map(daily.map(d => [String(d.day), Number(d.visitors)]));
  const chart: { day: string; visitors: number }[] = [];
  for (let i = chartDays - 1; i >= 0; i--) {
    const day = new Date(istMidnight(i).getTime() + 330 * 60_000).toISOString().slice(0, 10);
    chart.push({ day, visitors: byDay.get(day) ?? 0 });
  }

  res.json({
    days,
    trackingSince: first?.at ?? null,
    totals: {
      visitors: people.length,
      views: people.reduce((n, r) => n + (r.views || 0), 0),
      phone: people.filter(r => r.phone).length,
      newPatients: people.filter(r => r.role === 'patient' && r.new_account).length,
      sent: people.filter(r => r.sent).length,
    },
    funnel: [
      { key: 'visited', label: 'Visited Vyasa', count: patients.length },
      { key: 'looked', label: 'Looked for a doctor', hint: 'Tapped Consult now / Find doctors, or opened a doctor page', count: atLeast(patients, patientStep, 2) },
      { key: 'signin', label: 'Reached sign-in or sign-up', count: atLeast(patients, patientStep, 3) },
      { key: 'signed', label: 'Signed in or made an account', count: atLeast(patients, patientStep, 4) },
      { key: 'sent', label: 'Sent a consult request or booking', count: atLeast(patients, patientStep, 5) },
    ],
    proFunnel: [
      { key: 'interest', label: 'Looked at the doctor / clinic / pharmacy / lab pages', count: atLeast(pros, proStep, 1) },
      { key: 'form', label: 'Opened a sign-up form', count: atLeast(pros, proStep, 2) },
      { key: 'joined', label: 'Made an account', count: atLeast(pros, proStep, 3) },
    ],
    sources: group(r => r.source || 'Direct'),
    campaigns: group(r => r.campaign).slice(0, 10),
    cities: group(r => r.city).slice(0, 12),
    unknownCity: people.filter(r => !r.city).length,
    pages: group(r => landingLabel(r.landing_site, r.landing)).slice(0, 10),
    chart,
  });
});

export default router;

/** The few settings every app screen needs (no sign-in): the prelaunch date and whether Pro is on. */
export const publicSettings = Router();
publicSettings.get('/', async (_req: Request, res: Response) => {
  try {
    const st = await getSettings();
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({ freeUntil: st.freeUntil, proPaymentsEnabled: st.proPaymentsEnabled, doctorCertificateRequired: st.doctorCertificateRequired, proPopupEnabled: st.proPopupEnabled, guestConsult: st.guestConsult });
  } catch { res.json({ freeUntil: DEFAULTS().freeUntil, proPaymentsEnabled: false, doctorCertificateRequired: true, proPopupEnabled: true, guestConsult: false }); }
});
