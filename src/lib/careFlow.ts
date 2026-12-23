import sql from '../db';
import { findNearbyDoctors, findRemoteDoctors, type NearbyDoctor } from './careMatch';
import { notifyUser } from './realtime';
import { sendPush } from './push';
import { addNotification } from './notify';
import { careRequestExpiredPatientEmail, careRequestNoDoctorPatientEmail, careRequestWaitingTeamEmail, newCareRequestDoctorEmail, sendMail, TEAM_INBOX } from './mailer';
import { waPatientWaitingDoctor } from './whatsapp';
import { recordEvent } from './events';

// ─── "Find a doctor" requests: reaching doctors until one says yes ──────────
// A patient's request goes to doctors nearby (or who take phone / video). The
// work of getting it answered happens here, on the server, so it goes on when
// the patient closes the app:
//  · searching wider every few minutes (a larger distance for a visit; for a call the
//    patient's state first, then all of India, then any speciality);
//  · a clinic visit nobody took, and the patient didn't tick "calls too": telling the
//    patient once that a call or a nearby clinic is there for them;
//  · a clinic visit nobody took: phone / video doctors too, if the patient agreed;
//  · reminding doctors who haven't opened it, and telling their clinic's front desk;
//  · telling the Vyasa team when a patient waits and no doctor has even looked;
//  · when the time runs out with no doctor: telling the patient, with "Search again".

export const CARE_WINDOWS: Record<string, string> = { now: 'Now (within 30 min)', morning: 'Morning (before 12 pm)', afternoon: 'Afternoon (12–5 pm)', evening: 'Evening (after 5 pm)', any: 'Any time' };
export const CARE_MODES: Record<string, string> = { clinic: 'At the clinic', phone: 'Phone call', video: 'Video call' };

/** How often the search widens by itself: every 30 seconds, so more doctors see it quickly. */
export const WIDEN_EVERY_SEC = 30;
/** Each step adds this much distance for a clinic visit (10 km → 50 km in about 4 minutes). */
const WIDEN_STEP_KM = 5;
const MAX_RADIUS_KM = 50;
/** A call request: the patient's state first; all of India after this long; any speciality after twice this. */
export const CALL_STEP_MIN = 5;
// Every request searches for 40 minutes (careMatch SEARCH_MIN); these steps fit inside it.
/**
 * The patient ticked "calls too": 5 minutes for a clinic doctor within their distance,
 * then phone / video doctors are asked as well — a patient who agreed to a call
 * shouldn't wait long for a clinic.
 */
export const fallbackAfterMin = (_window: string) => 5;
/** Not ticked: when the patient is told once that a call or a nearby clinic is there. */
const nudgeAfterMin = (window: string) => (window === 'now' ? 10 : 15);
/** When doctors who haven't opened a request are reminded. */
const remindAfterMin = (_window: string) => 10;
/** When the Vyasa team is told nobody has opened it. */
const teamAfterMin = (_window: string) => 15;

const istHour = () => new Date(Date.now() + 5.5 * 3_600_000).getUTCHours();
/** No reminders to doctors at night, except for a patient who needs someone now. */
const quietHours = () => { const h = istHour(); return h >= 22 || h < 7; };

/** When the part of the day the patient asked for begins (India time). */
function windowStart(date: string, window: string): Date {
  const at = window === 'morning' ? '08:00' : window === 'afternoon' ? '12:00' : window === 'evening' ? '17:00' : '09:00';
  return new Date(`${date}T${at}:00+05:30`);
}

function describe(row: Record<string, any>) {
  const date = row.pref_date as string, window = row.time_window as string;
  const how = CARE_MODES[row.mode as string] ?? 'At the clinic';
  const when = `${how} · ${window === 'now' ? 'Now' : `${new Date(`${date}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}, ${CARE_WINDOWS[window] ?? 'Any time'}`}`;
  const who = `${row.patient_age ?? '—'} yrs, ${row.patient_sex === 'F' ? 'female' : row.patient_sex === 'M' ? 'male' : 'other'}`;
  return { how, when, who, city: (row.city as string) ?? '', pincode: (row.pincode as string) ?? '' };
}

/** Add these doctors to a request: it pops up for them (and their front desk) at once, with a push and an email. */
export async function sendToDoctors(row: Record<string, any>, doctors: NearbyDoctor[]): Promise<void> {
  const { how, when, who, city, pincode } = describe(row);
  const specialty = (row.specialty as string) ?? '';
  const complaint = row.complaint as string;
  // One insert for all of them (it used to be one database trip per doctor).
  if (doctors.length) {
    await sql`
      INSERT INTO care_request_targets (request_id, doctor_id, clinic_id, distance_km)
      SELECT ${row.id}, t.doctor_id, t.clinic_id, t.km
      FROM unnest(${doctors.map(d => d.doctor_id)}::int[], ${doctors.map(d => d.clinic_id)}::text[], ${doctors.map(d => d.km)}::float8[])
           AS t(doctor_id, clinic_id, km)
      ON CONFLICT DO NOTHING`;
  }
  const deskTold = new Set<string>(); // one alert per clinic desk, however many of its doctors were asked
  for (const d of doctors) {
    // Pops up on the doctor's screen at once, wherever they are in the app.
    notifyUser(d.doctor_id, 'care_request', { id: Number(row.id) });
    void sendPush(d.doctor_id, { title: 'A patient near you needs a doctor', body: `${how} · tap to accept before someone else does`, link: '/app/bookings', tag: `care:${row.id}`, urgent: true });
    // The clinic's front desk can accept for the doctor (the doctor is often with a patient).
    if (d.clinic_id && !deskTold.has(d.clinic_id)) { deskTold.add(d.clinic_id); void tellDesk(row, d); }
    if (!d.email) continue;
    const area = d.km != null ? `about ${d.km < 1 ? '<1' : Math.round(d.km)} km from ${d.clinic_name}` : (city || pincode);
    const m = newCareRequestDoctorEmail({ doctorName: d.name, specialty, complaint, when, area, age: who, mode: row.mode as string });
    sendMail(d.email, m.subject, m.html);
  }
}

async function tellDesk(row: Record<string, any>, d: { doctor_id: number; name: string; clinic_id: string | null }) {
  if (!d.clinic_id) return;
  const { how } = describe(row);
  // The people who can accept for the doctor (routes/careRequests): reception and managers of that clinic.
  const desk = await sql`
    SELECT DISTINCT u.id FROM users u
    WHERE u.id <> ${d.doctor_id} AND u.approval_status = 'approved' AND u.role IN ('receptionist', 'clinic_manager') AND u.clinic_id = ${d.clinic_id}`;
  for (const u of desk) {
    notifyUser(Number(u.id), 'care_request', { id: Number(row.id) });
    await addNotification(Number(u.id), {
      type: 'care_request_desk', title: `A patient is looking for a doctor — accept for Dr. ${String(d.name).replace(/^\s*dr\.?\s*/i, '')}`,
      message: how, entityType: 'care_request', entityId: String(row.id), link: '/app',
    });
  }
}

/**
 * Search wider, plus doctors who became available since. A clinic visit: a larger
 * distance (up to 50 km). A call, step by step: doctors in the patient's state
 * (same language, local medicines), then all of India after 10 minutes, then any
 * speciality after 20 — sooner when everyone asked has said "not now". Doctors
 * already asked are not asked again, and none is taken off the request.
 */
export async function widenRequest(row: Record<string, any>, opts: { byPatient?: boolean } = {}): Promise<{ added: number; radiusKm: number | null; maxed: boolean; wide: boolean }> {
  const remote = row.mode === 'phone' || row.mode === 'video';
  const current = Number(row.radius_km) || 10;
  const radiusKm = Math.min(MAX_RADIUS_KM, current + WIDEN_STEP_KM);
  const targets = await sql`SELECT doctor_id, declined FROM care_request_targets WHERE request_id = ${row.id}`;
  const asked = new Set(targets.map(t => Number(t.doctor_id)));
  let callStep = 0;
  let found: NearbyDoctor[];
  if (remote) {
    const waited = (Date.now() - new Date(row.created_at).getTime()) / 60_000;
    callStep = waited >= 2 * CALL_STEP_MIN ? 2 : waited >= CALL_STEP_MIN ? 1 : 0;
    // Everyone asked said "not now", or the patient pressed "Search wider now": the next step at once.
    if (opts.byPatient || (targets.length && targets.every(t => t.declined))) callStep = Math.min(2, callStep + 1);
    const [acct] = callStep === 0 ? await sql`SELECT state FROM users WHERE id = ${row.account_id}` : [];
    const state = callStep === 0 ? ((acct?.state as string | null) ?? '') : '';
    found = await findRemoteDoctors({ specialty: callStep === 2 ? '' : row.specialty ?? '', mode: row.mode, state, lat: row.lat ?? null, lng: row.lng ?? null });
  } else {
    found = await findNearbyDoctors({
      specialty: row.specialty ?? '', lat: row.lat ?? null, lng: row.lng ?? null, radiusKm,
      city: row.city ?? '', pincode: row.pincode ?? '', maxFee: row.max_fee ?? null,
    });
  }
  const fresh = found.filter(d => !asked.has(d.doctor_id));
  if (fresh.length) await sendToDoctors(row, fresh);
  const maxed = remote ? (callStep === 2 || (callStep === 1 && !row.specialty)) : radiusKm >= MAX_RADIUS_KM || row.lat == null;
  await sql`
    UPDATE care_requests SET widened_at = NOW(), widen_done = ${maxed}, radius_km = ${remote ? row.radius_km ?? null : radiusKm}
    WHERE id = ${row.id}`;
  return { added: fresh.length, radiusKm: remote ? null : radiusKm, maxed, wide: remote && callStep >= 1 };
}

/**
 * A clinic visit nobody has taken yet: ask phone / video doctors too, with the
 * same details. The two requests are linked — whichever is accepted first, the
 * other closes. Null when there is nobody to ask (or the request changed).
 */
export async function addRemotePair(orig: Record<string, any>, mode: 'phone' | 'video'): Promise<{ row: Record<string, any>; sentTo: number } | { error: string; status: number }> {
  const [acct] = await sql`SELECT state FROM users WHERE id = ${orig.account_id}`;
  const state = (acct?.state as string | null) ?? '';
  let doctors = await findRemoteDoctors({ specialty: orig.specialty ?? '', mode, state, lat: orig.lat ?? null, lng: orig.lng ?? null });
  if (!doctors.length && state) doctors = await findRemoteDoctors({ specialty: orig.specialty ?? '', mode, state: '', lat: orig.lat ?? null, lng: orig.lng ?? null });
  // A call with any doctor beats no doctor: a general physician if no one of the speciality takes calls.
  if (!doctors.length && orig.specialty) doctors = await findRemoteDoctors({ specialty: '', mode, state: '', lat: orig.lat ?? null, lng: orig.lng ?? null });
  // Not the doctors who said "not now" to the clinic visit. One who hasn't answered may well take a call.
  const asked = new Set((await sql`SELECT doctor_id FROM care_request_targets WHERE request_id = ${orig.id} AND declined`).map(t => Number(t.doctor_id)));
  doctors = doctors.filter(d => !asked.has(d.doctor_id));
  if (!doctors.length) return { status: 404, error: `No other doctors are taking ${mode} consults on Vyasa right now. Your request to doctors nearby is still open.` };
  const [row] = await sql`
    INSERT INTO care_requests (account_id, profile_id, patient_name, patient_age, patient_sex, specialty, complaint, pref_date, time_window,
                               lat, lng, city, pincode, radius_km, max_fee, expires_at, mode, pair_id)
    VALUES (${orig.account_id}, ${orig.profile_id}, ${orig.patient_name}, ${orig.patient_age}, ${orig.patient_sex}, ${orig.specialty}, ${orig.complaint},
            ${orig.pref_date}, ${orig.time_window}, ${orig.lat}, ${orig.lng}, ${orig.city}, ${orig.pincode}, ${null}, ${null}, ${orig.expires_at}, ${mode}, ${orig.id})
    RETURNING *`;
  const [linked] = await sql`UPDATE care_requests SET pair_id = ${row.id} WHERE id = ${orig.id} AND pair_id IS NULL AND status = 'open' RETURNING id`;
  if (!linked) {
    // Accepted / cancelled / linked meanwhile: drop the new one before anyone sees it.
    await sql`DELETE FROM care_requests WHERE id = ${row.id}`;
    return { status: 409, error: 'This request changed just now — check its status' };
  }
  await sendToDoctors(row, doctors);
  return { row, sentTo: doctors.length };
}

// ─── The watcher: once a minute ──────────────────────────────────────────────

/**
 * Out of time with no doctor: close it and tell the patient, who can search again
 * in one tap. One message for a linked pair (the clinic visit and its call request
 * end together). Requests that ended long ago are only closed, never announced.
 */
async function expireDue(): Promise<number> {
  const ended = await sql`
    UPDATE care_requests SET status = 'expired'
    WHERE status = 'open' AND expires_at <= NOW()
    RETURNING id, account_id, complaint, pair_id, created_at, expires_at`;
  const recent = ended.filter(r => new Date(r.expires_at).getTime() > Date.now() - 30 * 60_000);
  const ids = new Set(recent.map(r => Number(r.id)));
  let told = 0;
  for (const row of recent) {
    // The later request of a pair stays quiet; the original speaks for both.
    if (row.pair_id != null && ids.has(Number(row.pair_id)) && new Date(row.created_at) > new Date(recent.find(o => Number(o.id) === Number(row.pair_id))!.created_at)) continue;
    // A pair whose other half was accepted is not "no doctor".
    if (row.pair_id != null) {
      const [other] = await sql`SELECT status FROM care_requests WHERE id = ${row.pair_id}`;
      if (other?.status === 'accepted') continue;
    }
    try {
      const link = `/patient/ask?watch=${row.id}`;
      await addNotification(Number(row.account_id), {
        type: 'care_expired', title: 'No doctor could take your request',
        message: 'Search again in one tap — your details are kept. Or talk to a doctor on a call, or call a clinic near you.',
        entityType: 'care_request', entityId: String(row.id), link,
      });
      const [u] = await sql`SELECT name, email FROM users WHERE id = ${row.account_id}`;
      if (u?.email) {
        const m = careRequestExpiredPatientEmail({ name: String(u.name ?? '').split(' ')[0] || 'there', complaint: row.complaint as string, link: `https://app.vyasaa.com${link}` });
        sendMail(u.email as string, m.subject, m.html);
      }
      told++;
    } catch (e) { console.error('[care expired]', row.id, e); }
  }
  return told;
}

/**
 * A clinic visit nobody has accepted, and the patient didn't ask for calls too:
 * tell them once (push, the bell, email) that a call or a nearby clinic is there —
 * a patient who closed the app would otherwise wait without knowing.
 */
async function nudgeDue(): Promise<number> {
  const quiet = quietHours();
  const due = await sql`
    UPDATE care_requests cr SET patient_nudged_at = NOW()
    WHERE cr.id IN (
      SELECT r.id FROM care_requests r
      WHERE r.status = 'open' AND r.expires_at > NOW() AND r.mode = 'clinic' AND r.pair_id IS NULL
        AND r.fallback_mode IS NULL AND r.direct_doctor_id IS NULL AND r.patient_nudged_at IS NULL
        AND r.created_at <= NOW() - make_interval(mins => CASE WHEN r.time_window = 'now' THEN ${nudgeAfterMin('now')}::int ELSE ${nudgeAfterMin('any')}::int END)
        AND (${!quiet} OR r.time_window = 'now')
      ORDER BY r.created_at LIMIT 20)
    RETURNING cr.*`;
  for (const row of due) {
    try {
      const link = `/patient/ask?watch=${row.id}`;
      await addNotification(Number(row.account_id), {
        type: 'care_no_doctor', title: 'No clinic doctor has accepted yet',
        message: 'Talk to a doctor on a phone or video call, or call a clinic near you. Your request stays open.',
        entityType: 'care_request', entityId: String(row.id), link,
      });
      const [u] = await sql`SELECT name, email FROM users WHERE id = ${row.account_id}`;
      if (u?.email) {
        const m = careRequestNoDoctorPatientEmail({ name: String(u.name ?? '').split(' ')[0] || 'there', complaint: row.complaint as string, link: `https://app.vyasaa.com${link}` });
        sendMail(u.email as string, m.subject, m.html);
      }
    } catch (e) { console.error('[care nudge]', row.id, e); }
  }
  return due.length;
}

async function widenDue(): Promise<number> {
  // Claimed one at a time (widened_at moves on first), so two servers never widen the same request twice.
  const due = await sql`
    UPDATE care_requests cr SET widened_at = NOW()
    WHERE cr.id IN (
      SELECT r.id FROM care_requests r
      WHERE r.status = 'open' AND r.expires_at > NOW() AND r.direct_doctor_id IS NULL AND r.widen_done IS NOT TRUE
        -- A few seconds' slack: the check itself runs every 30 seconds, so "30 s since the last step" is met each round.
        AND (COALESCE(r.widened_at, r.created_at) <= NOW() - make_interval(secs => ${WIDEN_EVERY_SEC - 5})
             -- Every doctor asked said "not now": widen at once.
             OR NOT EXISTS (SELECT 1 FROM care_request_targets t WHERE t.request_id = r.id AND NOT t.declined))
        AND COALESCE(r.widened_at, r.created_at) <= NOW() - make_interval(secs => ${WIDEN_EVERY_SEC - 5})
        -- "Calls too" ticked: the first 5 minutes stay within the patient's distance; then calls are
        -- added and the clinic search widens alongside them.
        AND (r.mode <> 'clinic' OR r.fallback_mode IS NULL OR r.created_at <= NOW() - make_interval(mins => ${fallbackAfterMin('any')}))
      ORDER BY r.created_at LIMIT 20)
    RETURNING cr.*`;
  for (const row of due) await widenRequest(row).catch(e => console.error('[care widen]', row.id, e));
  return due.length;
}

async function fallbackDue(): Promise<number> {
  const due = await sql`
    UPDATE care_requests cr SET fallback_tried_at = NOW()
    WHERE cr.id IN (
      SELECT r.id FROM care_requests r
      WHERE r.status = 'open' AND r.expires_at > NOW() AND r.mode = 'clinic' AND r.pair_id IS NULL
        AND r.fallback_mode IN ('phone', 'video')
        AND r.created_at <= NOW() - make_interval(mins => CASE WHEN r.time_window = 'now' THEN ${fallbackAfterMin('now')}::int ELSE ${fallbackAfterMin('any')}::int END)
        -- Nobody to ask last time: look again every 5 minutes (doctors come online).
        AND (r.fallback_tried_at IS NULL OR r.fallback_tried_at <= NOW() - make_interval(mins => 5))
      ORDER BY r.created_at LIMIT 20)
    RETURNING cr.*`;
  let n = 0;
  for (const row of due) {
    const r = await addRemotePair(row, row.fallback_mode as 'phone' | 'video').catch(e => { console.error('[care fallback]', row.id, e); return null; });
    if (r && 'row' in r) n++;
  }
  return n;
}

async function remindDue(): Promise<number> {
  const quiet = quietHours();
  // First reminder: a while after it reached them, not opened, not declined.
  const first = await sql`
    UPDATE care_request_targets t SET reminded_at = NOW(), reminders = 1
    FROM care_requests r
    WHERE t.request_id = r.id AND r.status = 'open' AND r.expires_at > NOW() AND NOT t.declined AND t.seen_at IS NULL AND COALESCE(t.reminders, 0) = 0
      AND t.created_at <= NOW() - make_interval(mins => CASE WHEN r.time_window = 'now' THEN ${remindAfterMin('now')}::int ELSE ${remindAfterMin('any')}::int END)
      AND (${!quiet} OR r.time_window = 'now')
    RETURNING t.request_id, t.doctor_id, t.clinic_id`;
  // Second: about two hours before the part of the day the patient wants, if still not declined.
  const open = await sql`
    SELECT t.request_id, t.doctor_id, t.clinic_id, r.pref_date, r.time_window
    FROM care_request_targets t JOIN care_requests r ON r.id = t.request_id
    WHERE r.status = 'open' AND r.expires_at > NOW() AND r.time_window <> 'now' AND NOT t.declined
      AND t.reminders = 1 AND t.reminded_at <= NOW() - make_interval(mins => 60)`;
  const second: { request_id: number; doctor_id: number; clinic_id: string | null }[] = [];
  if (!quiet) {
    for (const o of open) {
      if (Date.now() < windowStart(o.pref_date as string, o.time_window as string).getTime() - 2 * 3_600_000) continue;
      const [claimed] = await sql`
        UPDATE care_request_targets SET reminded_at = NOW(), reminders = 2
        WHERE request_id = ${o.request_id} AND doctor_id = ${o.doctor_id} AND reminders = 1 RETURNING request_id, doctor_id, clinic_id`;
      if (claimed) second.push(claimed as { request_id: number; doctor_id: number; clinic_id: string | null });
    }
  }
  const all = [...first, ...second];
  for (const t of all) {
    try {
      const [row] = await sql`SELECT * FROM care_requests WHERE id = ${t.request_id}`;
      const [d] = await sql`
        SELECT u.id, COALESCE(NULLIF(p.doctor_name, ''), u.name) AS name, u.email, u.phone, c.name AS clinic_name, ct.distance_km
        FROM users u LEFT JOIN pad_settings p ON p.user_id = u.id
        LEFT JOIN care_request_targets ct ON ct.request_id = ${t.request_id} AND ct.doctor_id = u.id
        LEFT JOIN clinics c ON c.id = ct.clinic_id
        WHERE u.id = ${t.doctor_id}`;
      if (!row || !d) continue;
      const { how, when, who, city, pincode } = describe(row);
      const km = d.distance_km == null ? null : Number(d.distance_km);
      const where = row.mode === 'clinic' ? (km != null ? `about ${km < 1 ? '<1' : Math.round(km)} km from ${d.clinic_name ?? 'your clinic'}` : (city || pincode)) : how;
      notifyUser(Number(d.id), 'care_request', { id: Number(row.id) });
      void sendPush(Number(d.id), { title: 'A patient is still waiting for a doctor', body: `${how} · tap to accept`, link: '/app/bookings', tag: `care:${row.id}`, urgent: true });
      if (d.email) {
        const m = newCareRequestDoctorEmail({ doctorName: d.name as string, specialty: (row.specialty as string) ?? '', complaint: row.complaint as string, when, area: where, age: who, mode: row.mode as string, reminder: true });
        sendMail(d.email as string, m.subject, m.html);
      }
      if (d.phone) waPatientWaitingDoctor(d.phone as string, { wants: when, where });
      void tellDesk(row, { doctor_id: Number(d.id), name: d.name as string, clinic_id: t.clinic_id });
    } catch (e) { console.error('[care remind]', t.request_id, e); }
  }
  return all.length;
}

async function teamDue(): Promise<number> {
  const due = await sql`
    UPDATE care_requests cr SET team_alerted_at = NOW()
    WHERE cr.id IN (
      SELECT r.id FROM care_requests r
      WHERE r.status = 'open' AND r.expires_at > NOW() AND r.team_alerted_at IS NULL AND r.direct_doctor_id IS NULL
        AND r.created_at <= NOW() - make_interval(mins => CASE WHEN r.time_window = 'now' THEN ${teamAfterMin('now')}::int ELSE ${teamAfterMin('any')}::int END)
        AND NOT EXISTS (SELECT 1 FROM care_request_targets t WHERE t.request_id = r.id AND t.seen_at IS NOT NULL)
        -- The linked call request counts: if a doctor opened that one, the patient is being looked after.
        AND NOT EXISTS (SELECT 1 FROM care_request_targets t WHERE t.request_id = r.pair_id AND t.seen_at IS NOT NULL)
        -- One alert for a linked pair: the original request only.
        AND NOT EXISTS (SELECT 1 FROM care_requests o WHERE o.id = r.pair_id AND o.created_at < r.created_at)
      ORDER BY r.created_at LIMIT 20)
    RETURNING cr.*`;
  for (const row of due) {
    try {
      const asked = await sql`
        SELECT COALESCE(NULLIF(p.doctor_name, ''), u.name) AS name, COALESCE(NULLIF(c.phone, ''), u.phone, '') AS phone, c.name AS clinic
        FROM care_request_targets t JOIN users u ON u.id = t.doctor_id
        LEFT JOIN pad_settings p ON p.user_id = u.id LEFT JOIN clinics c ON c.id = t.clinic_id
        WHERE t.request_id = ${row.id} AND NOT t.declined ORDER BY t.distance_km ASC NULLS LAST`;
      const { when, who, city, pincode } = describe(row);
      const m = careRequestWaitingTeamEmail({
        id: Number(row.id), minutes: Math.round((Date.now() - new Date(row.created_at).getTime()) / 60_000), wants: when,
        complaint: row.complaint as string, patient: who, area: city || pincode, specialty: (row.specialty as string) ?? '',
        asked: asked.map(a => ({ name: String(a.name ?? ''), phone: String(a.phone ?? ''), clinic: String(a.clinic ?? '') })),
      });
      sendMail(TEAM_INBOX, m.subject, m.html);
    } catch (e) { console.error('[care team alert]', row.id, e); }
  }
  return due.length;
}

let running = false;
export function startCareWatch(): void {
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const [w, f, r, t, n, x] = [await widenDue(), await fallbackDue(), await remindDue(), await teamDue(), await nudgeDue(), await expireDue()];
      if (w + f + r + t + n + x) console.log(`[care watch] widened ${w}, calls added ${f}, reminders ${r}, team alerts ${t}, patients told ${n}, ran out ${x}`);
    } catch (e) {
      console.error('[care watch]', e);
      recordEvent('job_failed', 'Care request watcher could not run', { reason: e instanceof Error ? e.message.slice(0, 160) : '' });
    } finally { running = false; }
  };
  setTimeout(() => { void run(); }, 20_000);
  // Every 30 seconds (the search widens this often; the other steps are claimed once each, so running often is safe).
  setInterval(() => { void run(); }, WIDEN_EVERY_SEC * 1000);
}
