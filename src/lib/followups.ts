import sql from '../db';
import { addNotification } from './notify';
import { followUpReminderEmail, sendMail } from './mailer';
import { maybeDecrypt } from './crypto';
import { recordEvent } from './events';

// ─── Follow-up reminders ─────────────────────────────────────────────────────
// When a doctor writes "Follow-up: 1 week" on a prescription, the patient (if
// they have a Vyasa account) is reminded shortly before, with a button to book
// that same doctor. Once per visit, never after the date has passed, and not
// if they've already booked that doctor since the visit.

const APP = 'https://app.vyasaa.com';
const istToday = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(new Date(`${d}T00:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);

/** "1 week" → days until the follow-up (null for "As needed", "No follow-up", or text we can't read). */
export function followUpDays(text: unknown): number | null {
  const m = /(\d+)\s*(day|days|week|weeks|wk|wks|month|months|mo)\b/i.exec(String(text ?? ''));
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  const days = unit.startsWith('d') ? n : unit.startsWith('w') ? n * 7 : n * 30;
  return days >= 2 && days <= 400 ? days : null;
}
/** Remind 2 days before (1 day before for very short follow-ups). */
const remindBefore = (days: number) => (days >= 7 ? 2 : 1);
const dueLabel = (due: string, today: string) => {
  if (due === today) return 'today';
  if (due === addDays(today, 1)) return 'tomorrow';
  return `on ${new Date(`${due}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short' })}`;
};

export async function sendDueReminders(): Promise<number> {
  const today = istToday();
  // Visits from the last 14 months whose patient has a Vyasa account, not yet reminded.
  const rows = await sql`
    SELECT v.id AS visit_id, v.date, v.doctor_id, v.doctor_name, v.data->>'followUp' AS follow_up,
           pl.account_id, pl.profile_id, u.email, u.name AS account_name, d.profile_slug, d.public_profile_enabled, d.approval_status
    FROM visits v
    JOIN patient_links pl ON pl.patient_id = v.patient_id
    JOIN users u ON u.id = pl.account_id
    LEFT JOIN users d ON d.id = v.doctor_id
    WHERE v.voided_at IS NULL AND v.doctor_id IS NOT NULL
      AND v.date >= ${addDays(today, -420)} AND COALESCE(v.data->>'followUp', '') <> ''
      AND NOT EXISTS (SELECT 1 FROM followup_reminders r WHERE r.visit_id = v.id AND r.account_id = pl.account_id)`;
  let sent = 0;
  for (const r of rows) {
    const days = followUpDays(r.follow_up);
    if (!days) continue;
    const due = addDays(String(r.date).slice(0, 10), days);
    const remindOn = addDays(due, -remindBefore(days));
    if (today < remindOn || today > due) continue; // too early, or the date has passed
    // Already booked this doctor since the visit? Then no reminder.
    const [booked] = await sql`
      SELECT 1 FROM booking_requests WHERE account_id = ${r.account_id} AND doctor_id = ${r.doctor_id} AND created_at::date >= ${String(r.date).slice(0, 10)}::date
      UNION ALL
      SELECT 1 FROM care_requests WHERE account_id = ${r.account_id} AND accepted_by = ${r.doctor_id} AND created_at::date >= ${String(r.date).slice(0, 10)}::date
      LIMIT 1`;
    // Claim it first, so two servers never send the same reminder.
    const [claimed] = await sql`
      INSERT INTO followup_reminders (visit_id, account_id, doctor_id, due_date) VALUES (${r.visit_id}, ${r.account_id}, ${r.doctor_id}, ${due})
      ON CONFLICT DO NOTHING RETURNING visit_id`;
    if (!claimed || booked) continue;

    const doctor = /^\s*dr\b/i.test(String(r.doctor_name)) ? String(r.doctor_name) : `Dr ${r.doctor_name}`;
    let forWhom = 'you';
    if (r.profile_id) {
      const [p] = await sql`SELECT name, relation FROM patient_profiles WHERE id = ${r.profile_id}`;
      if (p && p.relation !== 'self') forWhom = (maybeDecrypt(p.name as string) ?? '').split(/\s+/)[0] || 'your family member';
    }
    const bookable = r.profile_slug && r.public_profile_enabled !== false && r.approval_status === 'approved';
    const path = bookable ? `/patient/ask?doctor=${encodeURIComponent(String(r.profile_slug))}` : '/patient/book';
    const when = dueLabel(due, today);
    try {
      await addNotification(Number(r.account_id), {
        type: 'followup_reminder',
        title: `Follow-up with ${doctor} is due ${when}`,
        message: forWhom === 'you' ? 'Tap to book a time.' : `For ${forWhom} — tap to book a time.`,
        entityType: 'visit', entityId: String(r.visit_id), link: path,
      });
      if (r.email) {
        const m = followUpReminderEmail({ name: String(r.account_name ?? '').split(/\s+/)[0] || 'there', forWhom, doctor, due: when, link: `${APP}${path}` });
        sendMail(String(r.email), m.subject, m.html);
      }
      sent += 1;
    } catch (e) { recordEvent('job_failed', 'A follow-up reminder could not be sent', { reason: e instanceof Error ? e.message.slice(0, 160) : '' }); }
  }
  return sent;
}

let running = false;
/** Checks every hour; reminders go out from 9 am (India time). */
export function startFollowUpReminders() {
  const run = async () => {
    const hour = new Date(Date.now() + 5.5 * 3_600_000).getUTCHours();
    if (running || hour < 9 || hour >= 21) return;
    running = true;
    try { const n = await sendDueReminders(); if (n) console.log(`[follow-ups] ${n} reminder(s) sent`); }
    catch (e) { console.error('[follow-ups]', e); recordEvent('job_failed', 'Follow-up reminders could not run', { reason: e instanceof Error ? e.message.slice(0, 160) : '' }); }
    finally { running = false; }
  };
  setTimeout(() => { void run(); }, 60_000);
  setInterval(() => { void run(); }, 60 * 60_000);
}
