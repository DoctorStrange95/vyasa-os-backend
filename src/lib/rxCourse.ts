import sql from '../db';

/**
 * How long an OPD medicine runs. "5 days", "2 weeks", "1 month", "10d" are a
 * course: it ends by itself when its days are over. "Continue", "Long term",
 * "SOS", "Till next visit" or blank are long-term: they run until a doctor
 * stops or changes them.
 */
export function courseDays(duration: unknown): number | null {
  const s = String(duration ?? '').trim().toLowerCase();
  if (!s || /continu|long|life|till|until|sos|as needed|ongoing/.test(s)) return null;
  // Only a plain length ("5 days", "x 2 weeks", "for 1 month", "10d", "5"); anything unclear runs until stopped.
  const m = s.match(/^(?:x|for)?\s*(\d+(?:\.\d+)?)\s*(days?|d|weeks?|wks?|w|months?|mon|mo|m)?\.?$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!(n > 0) || n > 3650) return null;
  const u = m[2] ?? 'd';
  return Math.ceil(u.startsWith('w') ? n * 7 : u.startsWith('m') ? n * 30 : n);
}

const IST = 5.5 * 3600_000;

/** The last day (India date, YYYY-MM-DD) of a course written at `at`; null if long-term. */
export function courseLastDay(at: unknown, duration: unknown): string | null {
  const days = courseDays(duration);
  const t = new Date(String(at ?? ''));
  if (days == null || Number.isNaN(t.getTime())) return null;
  const d = new Date(t.getTime() + IST);
  d.setUTCDate(d.getUTCDate() + days - 1);
  return d.toISOString().slice(0, 10);
}

/** One medicine, whatever way its name was typed: "Tab. Metformin" = "metformin". */
export function drugKey(drug: unknown): string {
  return String(drug ?? '').toLowerCase()
    .replace(/^\s*(tab|tabs|tablet|cap|caps|capsule|syr|syrup|susp|inj|injection|drops?|oint|ointment|cream|gel|mdi|inhaler|sachet|lotion)\b\.?\s*/, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

let lastSweep = 0;

/** Courses whose last day has passed are finished. Cheap; at most once a minute. */
export async function finishCourses(force = false): Promise<void> {
  if (!force && Date.now() - lastSweep < 60_000) return;
  lastSweep = Date.now();
  // Never in the way of reading the chart: a failed sweep is retried next time.
  await sql`
    UPDATE prescriptions
    SET status = 'completed', status_note = 'Course finished', status_by = '',
        status_at = ((ends_on + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
    WHERE status = 'active' AND ends_on IS NOT NULL
      AND ends_on < (NOW() AT TIME ZONE 'Asia/Kolkata')::date`.catch(e => { lastSweep = 0; console.error('[medicines] finishing courses', e); });
}

/**
 * Once, for medicines written before courses ended by themselves: every OPD
 * medicine was saved as running for ever, and one written at five visits was
 * counted five times. Patients who are admitted now are left alone (their ward
 * chart is managed by hand).
 */
export async function tidyOldMedicines(): Promise<void> {
  const rows = await sql`
    SELECT pr.id, pr.patient_id, pr.drug, pr.duration, pr.prescribed_at
    FROM prescriptions pr JOIN patients p ON p.id = pr.patient_id
    WHERE pr.course_checked = false AND pr.status = 'active'
      AND COALESCE(p.status, '') NOT IN ('IPD', 'Critical')
    ORDER BY pr.prescribed_at DESC`;
  if (!rows.length) return;
  const newest = new Map<string, string>();
  let ended = 0, replaced = 0;
  for (const r of rows) {
    const k = `${r.patient_id}|${drugKey(r.drug)}`;
    const keep = newest.get(k);
    if (keep === undefined) {
      newest.set(k, String(r.prescribed_at));
      const last = courseLastDay(r.prescribed_at, r.duration);
      await sql`UPDATE prescriptions SET ends_on = ${last}::date, course_checked = true WHERE id = ${r.id}`;
      if (last) ended++;
    } else {
      // Written again later: the later one is the one running.
      const when = new Date(keep).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
      await sql`
        UPDATE prescriptions SET status = 'discontinued', status_note = ${`Written again on ${when}`}, status_by = '',
          status_at = ${keep}::timestamptz, course_checked = true
        WHERE id = ${r.id}`;
      replaced++;
    }
  }
  await finishCourses(true);
  console.log(`[medicines] tidied ${rows.length} old running medicine(s): ${ended} with a course length, ${replaced} written again later`);
}
