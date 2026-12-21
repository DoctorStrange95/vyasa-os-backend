import sql from '../db';
import { splitTests } from './partnerMatch';
import { alertWard } from './wardAlerts';

// ─── Tests written in a consultation ─────────────────────────────────────────
// Each test in the Investigations box becomes a lab order (panel 'Consultation',
// id vlab-<visit>-<test>). The clinic's lab sees it as "Ordered" and marks the
// sample collected when the patient comes, or the doctor sends it to the lab.
// Editing the consultation adds new tests and drops ones taken out — but never
// a test the lab has already started or a doctor has filled in.

export const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'test';

/** A value typed into any of the test's parameters (an empty list or blank values is not a result). */
function hasValues(params: unknown): boolean {
  let list = params;
  if (typeof params === 'string') { try { list = JSON.parse(params); } catch { return params.trim() !== ''; } }
  if (list == null) return false;
  if (!Array.isArray(list)) return typeof list === 'object' && Object.keys(list as object).length > 0;
  return list.some(p => String((p as { value?: unknown })?.value ?? '').trim() !== '');
}

/** Nobody has started this test: not collected, not sent to a lab, no result typed. */
export function untouched(r: Record<string, any>): boolean {
  return r.status === 'ordered' && !r.sent_at && !String(r.result ?? '').trim() && !hasValues(r.params);
}

export async function syncConsultTests(v: Record<string, any>): Promise<void> {
  const visitId = String(v.id);
  const data = (v.data ?? {}) as Record<string, unknown>;
  const tests = v.voided_at ? [] : splitTests(String(data.investigation ?? ''));
  // Removed with the Remove button from a consultation that can no longer be edited (its text stays as written).
  const removed = new Set(Array.isArray(data.removedTests) ? (data.removedTests as unknown[]).map(String) : []);
  const wanted = new Map(tests.map(t => [slug(t), t] as const).filter(([k]) => !removed.has(k)));
  // Also a test of this consultation that lost its link to it (re-uploaded from a device before this was fixed).
  const rows = await sql`
    SELECT id, test_name, status, sent_at, result, params, visit_id FROM lab_orders
    WHERE visit_id = ${visitId} OR (visit_id IS NULL AND id LIKE ${`vlab-${visitId}-%`})`;
  const orphans = rows.filter(r => !r.visit_id).map(r => String(r.id));
  if (orphans.length) await sql`UPDATE lab_orders SET visit_id = ${visitId} WHERE id = ANY(${orphans}::text[]) AND visit_id IS NULL`;
  const have = new Map(rows.map(r => [String(r.id), r]));
  // Results the doctor already typed for a test of this consultation (older app: visit-lab-<visit>-<n>).
  const typed = new Set((await sql`SELECT test_name FROM lab_orders WHERE id LIKE ${`visit-lab-${visitId}-%`}`).map(r => slug(String(r.test_name))));
  const clinicId = String(data.atClinicId || v.clinic_id || '');
  const orderedAt = v.created_at ? new Date(v.created_at).toISOString() : new Date().toISOString();
  const added: string[] = [];
  for (const [k, name] of wanted) {
    const id = `vlab-${visitId}-${k}`;
    if (have.has(id) || typed.has(k)) continue;
    const [row] = await sql`
      INSERT INTO lab_orders (id, patient_id, clinic_id, doctor_id, test_name, panel, ordered_by, ordered_at, status, urgency, visit_id)
      VALUES (${id}, ${v.patient_id}, ${clinicId}, ${v.doctor_id ?? null}, ${name}, 'Consultation', ${v.doctor_name ?? null}, ${orderedAt}, 'ordered', 'routine', ${visitId})
      ON CONFLICT (id) DO NOTHING
      RETURNING id`;
    if (row) added.push(name);
  }
  // Tests written on a ward round reach the hospital's lab at once (admitted patients only).
  if (added.length) void alertWard('lab', String(v.patient_id), added.join(', '), String(v.doctor_name ?? ''), 'New tests from the ward round');
  for (const r of rows) {
    const k = String(r.id).slice(`vlab-${visitId}-`.length);
    if (!wanted.has(k) && untouched(r)) await sql`DELETE FROM lab_orders WHERE id = ${r.id} AND status = 'ordered'`;
  }
}

/**
 * Once at start-up: tests taken out of a consultation that are still listed —
 * an edit before this fix could leave one behind (a device uploaded it again,
 * without its consultation). Each consultation's tests are synced again; a test
 * someone has started is never removed. Returns how many were tidied.
 */
export async function tidyConsultTests(): Promise<number> {
  const stray = await sql`
    SELECT DISTINCT v.* FROM lab_orders o
    JOIN visits v ON v.id = o.visit_id OR (o.visit_id IS NULL AND o.id LIKE 'vlab-' || v.id || '-%')
    WHERE o.id LIKE 'vlab-%' AND o.status = 'ordered' AND o.sent_at IS NULL AND COALESCE(o.result, '') = ''
      AND (o.visit_id IS NULL OR v.voided_at IS NOT NULL OR position(lower(split_part(o.id, '-', -1)) in lower(COALESCE(v.data->>'investigation', ''))) = 0)`;
  let n = 0;
  for (const v of stray) {
    const before = await sql`SELECT COUNT(*)::int AS c FROM lab_orders WHERE visit_id = ${v.id} OR (visit_id IS NULL AND id LIKE ${`vlab-${v.id}-%`})`;
    await syncConsultTests(v);
    const after = await sql`SELECT COUNT(*)::int AS c FROM lab_orders WHERE visit_id = ${v.id}`;
    n += Math.max(0, Number(before[0].c) - Number(after[0].c));
  }
  return n;
}


// ─── An outside lab's results complete the consultation's own test orders ────
// A consultation's tests are already orders (vlab-<visit>-<test>). When that
// consultation is sent to a lab on Vyasa and the lab sends the results back, each
// result goes into the matching order: the doctor sees one HbA1c, resulted, not an
// "ordered" HbA1c beside a second one carrying the value.

/** The names a lab's test goes by: its own name, and what the doctor wrote for it. */
export function testNames(testName: string, items: unknown): string[] {
  const list = Array.isArray(items) ? (items as Record<string, unknown>[]) : [];
  const same = (a: unknown) => typeof a === 'string' && slug(a) === slug(testName);
  return [testName, ...list.filter(i => same(i.labTest) || same(i.name)).map(i => String(i.name ?? ''))];
}

/** The consultation's order for this test that is still waiting for its result, if there is one. */
export async function openConsultOrder(visitId: unknown, patientId: unknown, names: string[]): Promise<string | null> {
  if (!visitId || !patientId) return null;
  const ids = [...new Set(names.filter(Boolean).map(slug))].map(k => `vlab-${String(visitId)}-${k}`);
  if (!ids.length) return null;
  const [row] = await sql`
    SELECT id FROM lab_orders
    WHERE id = ANY(${ids}::text[]) AND patient_id = ${String(patientId)} AND status = 'ordered'
      AND COALESCE(result, '') = '' AND (params IS NULL OR params IN ('null'::jsonb, '[]'::jsonb))
    ORDER BY array_position(${ids}::text[], id) LIMIT 1`;
  return row ? String(row.id) : null;
}
