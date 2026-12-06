import sql from '../db';

// MRNs are issued by the server, one sequence per organisation (all of its
// clinics share patients) or per solo doctor: MRN-0001, MRN-0002 …
// Devices used to number patients as "patients I can see + 1", which gave two
// people the same MRN. An MRN, once given, is never changed: it is printed on
// prescriptions and slips.

async function scopeOf(clinicId: string): Promise<{ scope: string; ownerId: number | null }> {
  const [c] = await sql`
    SELECT c.owner_id, (SELECT o.id FROM organizations o WHERE o.owner_id = c.owner_id LIMIT 1) AS org_id
    FROM clinics c WHERE c.id = ${clinicId}`;
  const ownerId = (c?.owner_id as number | null | undefined) ?? null;
  return { scope: c?.org_id ? `org:${c.org_id}` : ownerId ? `owner:${ownerId}` : `clinic:${clinicId}`, ownerId };
}

/** The next free MRN for patients of this clinic's organisation. */
export async function nextMrn(clinicId: string): Promise<string> {
  const { scope, ownerId } = await scopeOf(clinicId);
  // Start after the highest MRN-#### already in use, so numbering continues.
  const [{ m }] = await sql`
    SELECT COALESCE(MAX(substring(mrn from '^MRN-([0-9]{1,7})$')::int), 0) AS m FROM patients
    WHERE clinic_id = ${clinicId} OR clinic_id IN (SELECT id FROM clinics WHERE owner_id = ${ownerId})`;
  await sql`INSERT INTO mrn_counters (scope, n) VALUES (${scope}, ${Number(m) || 0}) ON CONFLICT (scope) DO NOTHING`;
  for (let i = 0; i < 50; i++) {
    const [{ n }] = await sql`UPDATE mrn_counters SET n = n + 1 WHERE scope = ${scope} RETURNING n`;
    const mrn = `MRN-${String(n).padStart(4, '0')}`;
    const [taken] = await sql`
      SELECT 1 AS x FROM patients WHERE mrn = ${mrn}
        AND (clinic_id = ${clinicId} OR clinic_id IN (SELECT id FROM clinics WHERE owner_id = ${ownerId})) LIMIT 1`;
    if (!taken) return mrn;
  }
  return `MRN-${Date.now().toString().slice(-8)}`;
}

/** Give every patient without an MRN one. Existing MRNs are left alone. */
export async function backfillMissingMrns(): Promise<number> {
  const rows = await sql`SELECT id, clinic_id FROM patients WHERE (mrn IS NULL OR TRIM(mrn) = '') AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 5000`;
  for (const r of rows) {
    const mrn = await nextMrn(String(r.clinic_id));
    await sql`UPDATE patients SET mrn = ${mrn} WHERE id = ${r.id} AND (mrn IS NULL OR TRIM(mrn) = '')`;
  }
  return rows.length;
}

/** Next bill number for this clinic's organisation, e.g. B-2612-0007 (restarts monthly). */
export async function nextBillNo(clinicId: string): Promise<string> {
  const { scope, ownerId } = await scopeOf(clinicId);
  const ym = new Date().toISOString().slice(2, 7).replace('-', '');
  const key = `bill:${scope}:${ym}`;
  await sql`INSERT INTO mrn_counters (scope, n) VALUES (${key}, 0) ON CONFLICT (scope) DO NOTHING`;
  for (let i = 0; i < 50; i++) {
    const [{ n }] = await sql`UPDATE mrn_counters SET n = n + 1 WHERE scope = ${key} RETURNING n`;
    const billNo = `B-${ym}-${String(n).padStart(4, '0')}`;
    const [taken] = await sql`
      SELECT 1 AS x FROM bills WHERE bill_no = ${billNo}
        AND (clinic_id = ${clinicId} OR clinic_id IN (SELECT id FROM clinics WHERE owner_id = ${ownerId})) LIMIT 1`;
    if (!taken) return billNo;
  }
  return `B-${ym}-${Date.now().toString().slice(-6)}`;
}

/** Next OPD token for a clinic on a day: 1, 2, 3 … — the same on every device. */
export async function nextToken(clinicId: string, date: string): Promise<number> {
  const key = `token:${clinicId}:${date}`;
  const [{ m }] = await sql`SELECT COALESCE(MAX(token), 0)::int AS m FROM appointments WHERE clinic_id = ${clinicId} AND date = ${date}`;
  await sql`INSERT INTO mrn_counters (scope, n) VALUES (${key}, ${Number(m) || 0}) ON CONFLICT (scope) DO NOTHING`;
  const [{ n }] = await sql`UPDATE mrn_counters SET n = n + 1 WHERE scope = ${key} RETURNING n`;
  return Number(n);
}
