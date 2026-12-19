import sql from '../db';
import { splitTests } from './partnerMatch';
import { alertWard } from './wardAlerts';

// ─── Tests written in a consultation ─────────────────────────────────────────
// Each test in the Investigations box becomes a lab order (panel 'Consultation',
// id vlab-<visit>-<test>). The clinic's lab sees it as "Ordered" and marks the
// sample collected when the patient comes, or the doctor sends it to the lab.
// Editing the consultation adds new tests and drops ones taken out — but never
// a test the lab has already started or a doctor has filled in.

const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'test';

export async function syncConsultTests(v: Record<string, any>): Promise<void> {
  const visitId = String(v.id);
  const data = (v.data ?? {}) as Record<string, unknown>;
  const tests = v.voided_at ? [] : splitTests(String(data.investigation ?? ''));
  const wanted = new Map(tests.map(t => [slug(t), t]));
  const rows = await sql`SELECT id, test_name, status, sent_at, result, params FROM lab_orders WHERE visit_id = ${visitId}`;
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
    const untouched = r.status === 'ordered' && !r.sent_at && !r.result && !r.params;
    if (!wanted.has(k) && untouched) await sql`DELETE FROM lab_orders WHERE id = ${r.id} AND status = 'ordered'`;
  }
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
