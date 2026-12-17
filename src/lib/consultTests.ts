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
