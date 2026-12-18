import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { maybeDecrypt } from '../lib/crypto';
import { addNotification } from '../lib/notify';
import { notifyUser } from '../lib/realtime';
import { istDateStr } from './appointments';
import { alertWard } from '../lib/wardAlerts';
import { myClinics } from '../lib/partnerStaff';
import {
  benchFor, loadBench, headerOf, saveSettings, saveFormat, cleanSettings, cleanRows, summary, nextReportNo, nextSampleNo,
  type LabRow,
} from '../lib/labBench';

// ─── The lab's workspace ─────────────────────────────────────────────────────
// Tests ordered for clinic / hospital patients, worked by the lab:
//   ordered → sample collected → processing (values entered, kept in the lab)
//   → approved: the values are copied into the patient's record, where the
//   doctor and the patient see them, and the lab prints its report.
// The lab never types into the patient's chart, and sees only the patient's
// name, age, sex, MRN and bed — not the rest of the record.
// Independent labs work orders sent through Vyasa the same way (portal routes);
// both share the report settings and saved test formats here.

const router = Router();
router.use(requireAuth);

/** Clinic staff who work in the lab. Labs on Vyasa (role 'lab') use the settings and reports here too. */
const CLINIC_LAB_ROLES = ['labtech', 'clinic_admin', 'clinic_manager', 'admin', 'doctor'];
const mayUse = (role: string) => role === 'lab' || CLINIC_LAB_ROLES.includes(role);
const who = (req: Request) => String(req.user!.actorName || req.user!.name || 'Lab');

function ids(v: unknown): string[] {
  return [...new Set((Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string' && !!x).map(x => x.slice(0, 120)))].slice(0, 50);
}

function orderToApi(r: Record<string, any>) {
  return {
    id: r.id, patientId: r.patient_id, testName: r.test_name, panel: r.panel ?? '', orderedBy: r.ordered_by ?? '', orderedAt: r.ordered_at,
    status: r.status, urgency: r.urgency ?? 'routine', critical: !!r.critical,
    sampleId: r.sample_id ?? '', collectedAt: r.collected_at ?? '', collectedBy: r.collected_by ?? '', processingAt: r.processing_at ?? '',
    values: Array.isArray(r.lab_values) ? r.lab_values : [], notes: r.lab_notes ?? '',
    releasedAt: r.released_at ?? '', releasedBy: r.released_by ?? '', reportNo: r.report_no ?? '', amendedAt: r.amended_at ?? '',
    // Written in a consultation: waits as "Ordered" until the patient comes, unless the doctor sent it (sentAt).
    fromConsult: r.panel === 'Consultation', sentAt: r.sent_at ?? '',
    patient: {
      name: maybeDecrypt(r.p_name as string | null) ?? '', age: r.p_age ?? null, gender: r.p_gender ?? '', mrn: r.p_mrn ?? '', healthId: r.p_health_id ?? '',
      status: r.p_status ?? '', ward: r.p_ward ?? '', bed: r.p_bed ?? '',
    },
  };
}

/**
 * Orders in this person's clinics that this lab works: not ward-chart entries,
 * and not reports another lab approved (those carry that lab's bench key).
 */
async function scopedOrders(req: Request, idList: string[], benchKey: string) {
  const { userId, clinicId } = req.user!;
  return sql`
    SELECT l.*, p.name AS p_name, p.age AS p_age, p.gender AS p_gender, p.mrn AS p_mrn, p.health_id AS p_health_id, p.status AS p_status, p.ward AS p_ward, p.bed AS p_bed
    FROM lab_orders l JOIN patients p ON p.id = l.patient_id
    WHERE l.id = ANY(${idList}::text[])
      AND (l.clinic_id IN (SELECT visible_clinics(${userId}::int)) OR l.clinic_id = ${clinicId} OR l.doctor_id = ${userId})
      AND COALESCE(l.panel, '') <> 'Ward chart' AND (l.bench_key IS NULL OR l.bench_key = ${benchKey})`;
}

// ─── The workspace: settings, saved formats and the work list ────────────────

router.get('/', async (req: Request, res: Response) => {
  const u = req.user!;
  if (!mayUse(u.role)) return res.status(403).json({ error: 'Only for lab staff' });
  const bench = await benchFor(u);
  const { settings, formats } = await loadBench(bench.key);
  let orders: ReturnType<typeof orderToApi>[] = [];
  if (u.role !== 'lab') {
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const open = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const rows = await sql`
      SELECT l.id, l.patient_id, l.test_name, l.panel, l.ordered_by, l.ordered_at, l.status, l.urgency, l.critical,
             l.sample_id, l.collected_at, l.collected_by, l.processing_at, l.lab_values, l.lab_notes,
             l.released_at, l.released_by, l.report_no, l.amended_at, l.sent_at,
             p.name AS p_name, p.age AS p_age, p.gender AS p_gender, p.mrn AS p_mrn, p.health_id AS p_health_id, p.status AS p_status, p.ward AS p_ward, p.bed AS p_bed
      FROM lab_orders l JOIN patients p ON p.id = l.patient_id AND p.deleted_at IS NULL
      WHERE (l.clinic_id IN (SELECT visible_clinics(${u.userId}::int)) OR l.clinic_id = ${u.clinicId} OR l.doctor_id = ${u.userId})
        AND COALESCE(l.panel, '') <> 'Ward chart' AND (l.bench_key IS NULL OR l.bench_key = ${bench.key})
        AND ((l.released_at IS NOT NULL AND l.released_at >= ${since})
          OR (l.released_at IS NULL AND l.status IN ('ordered', 'collected', 'processing') AND l.ordered_at >= ${open}))
      ORDER BY l.ordered_at DESC
      LIMIT 500`;
    orders = rows.map(orderToApi);
  }
  res.json({ bench: { key: bench.key, kind: bench.kind, header: headerOf(bench, settings), settings, formats }, orders });
});

router.put('/settings', async (req: Request, res: Response) => {
  const u = req.user!;
  if (!mayUse(u.role)) return res.status(403).json({ error: 'Only for lab staff' });
  const bench = await benchFor(u);
  const settings = cleanSettings(req.body);
  await saveSettings(bench.key, settings);
  res.json({ ok: true, settings, header: headerOf(bench, settings) });
});

router.put('/formats', async (req: Request, res: Response) => {
  const u = req.user!;
  if (!mayUse(u.role)) return res.status(403).json({ error: 'Only for lab staff' });
  const testName = typeof req.body?.testName === 'string' ? req.body.testName : '';
  if (!testName.trim()) return res.status(400).json({ error: 'Which test?' });
  const bench = await benchFor(u);
  await saveFormat(bench.key, testName, cleanRows(req.body?.params).map(r => ({ name: r.name, unit: r.unit, ref: r.ref })));
  res.json({ ok: true, formats: (await loadBench(bench.key)).formats });
});

// ─── For doctors: the clinic's own lab ───────────────────────────────────────

const SENDERS = ['doctor', 'clinic_admin', 'clinic_manager', 'admin'];

/** Whether this doctor's clinic has a lab of its own (a lab account, or lab technicians). */
router.get('/has-lab', async (req: Request, res: Response) => {
  const u = req.user!;
  if (!SENDERS.includes(u.role)) return res.json({ lab: false, name: '' });
  const clinics = await myClinics(u.userId);
  const ids = clinics.length ? clinics : [u.clinicId];
  const [shop] = await sql`SELECT 1 FROM partners WHERE kind = 'lab' AND clinic_id = ANY(${ids}::text[]) LIMIT 1`;
  const [tech] = shop ? [shop] : await sql`
    SELECT 1 FROM users WHERE role = 'labtech' AND approval_status = 'approved'
      AND (clinic_id = ANY(${ids}::text[]) OR id IN (SELECT user_id FROM staff_clinics WHERE clinic_id = ANY(${ids}::text[]))) LIMIT 1`;
  if (!tech) return res.json({ lab: false, name: '' });
  const bench = await benchFor(u);
  res.json({ lab: true, name: headerOf(bench, (await loadBench(bench.key)).settings).name });
});

/** The doctor sends a consultation's tests to the clinic's lab: they move to "To collect" and the lab is alerted. */
router.post('/send', async (req: Request, res: Response) => {
  const u = req.user!;
  if (!SENDERS.includes(u.role)) return res.status(403).json({ error: 'For doctors' });
  const visitId = typeof req.body?.visitId === 'string' ? req.body.visitId : '';
  if (!visitId) return res.status(400).json({ error: 'Which consultation?' });
  const rows = await sql`
    UPDATE lab_orders SET sent_at = ${new Date().toISOString()},
      urgency = CASE WHEN ${req.body?.urgent === true} THEN 'urgent' ELSE urgency END
    WHERE visit_id = ${visitId} AND status = 'ordered' AND sent_at IS NULL
      AND (clinic_id IN (SELECT visible_clinics(${u.userId}::int)) OR clinic_id = ${u.clinicId} OR doctor_id = ${u.userId})
    RETURNING patient_id, test_name`;
  if (!rows.length) {
    const [any] = await sql`SELECT 1 FROM lab_orders WHERE visit_id = ${visitId} LIMIT 1`;
    return res.status(400).json({ error: any ? 'These tests are already with the lab' : 'Save the prescription first — it has no tests yet' });
  }
  void alertWard('lab', String(rows[0].patient_id), rows.map(r => r.test_name).join(', '), u.name, 'Tests sent to the lab', { anyPatient: true });
  res.json({ ok: true, sent: rows.length });
});

// ─── Steps on clinic orders ──────────────────────────────────────────────────

/** Sample collected: one sample number for the tests collected together. */
router.post('/collect', async (req: Request, res: Response) => {
  const u = req.user!;
  if (!CLINIC_LAB_ROLES.includes(u.role)) return res.status(403).json({ error: 'Only for lab staff' });
  const bench = await benchFor(u);
  const rows = (await scopedOrders(req, ids(req.body?.ids), bench.key)).filter(r => r.status === 'ordered');
  if (!rows.length) return res.status(400).json({ error: 'These tests are already collected' });
  const sampleId = await nextSampleNo(bench.key);
  const now = new Date().toISOString();
  await sql`
    UPDATE lab_orders SET status = 'collected', sample_id = ${sampleId}, collected_at = ${now}, collected_by = ${who(req)}
    WHERE id = ANY(${rows.map(r => String(r.id))}::text[]) AND status = 'ordered'`;
  res.json({ ok: true, orders: (await scopedOrders(req, rows.map(r => String(r.id)), bench.key)).map(orderToApi) });
});

router.post('/processing', async (req: Request, res: Response) => {
  const u = req.user!;
  if (!CLINIC_LAB_ROLES.includes(u.role)) return res.status(403).json({ error: 'Only for lab staff' });
  const bench = await benchFor(u);
  const rows = (await scopedOrders(req, ids(req.body?.ids), bench.key)).filter(r => r.status === 'collected');
  if (!rows.length) return res.status(400).json({ error: 'Collect the sample first' });
  await sql`
    UPDATE lab_orders SET status = 'processing', processing_at = ${new Date().toISOString()}
    WHERE id = ANY(${rows.map(r => String(r.id))}::text[]) AND status = 'collected'`;
  res.json({ ok: true, orders: (await scopedOrders(req, rows.map(r => String(r.id)), bench.key)).map(orderToApi) });
});

/** The lab's values for one test. Kept in the lab — the patient's record changes only on approval. */
router.put('/orders/:id/values', async (req: Request, res: Response) => {
  const u = req.user!;
  if (!CLINIC_LAB_ROLES.includes(u.role)) return res.status(403).json({ error: 'Only for lab staff' });
  const bench = await benchFor(u);
  const [o] = await scopedOrders(req, [String(req.params.id)], bench.key);
  if (!o) return res.status(404).json({ error: 'Test not found' });
  if (o.status === 'ordered') return res.status(400).json({ error: 'Collect the sample first' });
  const rows = cleanRows(req.body?.values);
  const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 1000) : '';
  await sql`
    UPDATE lab_orders SET lab_values = ${JSON.stringify(rows)}::jsonb, lab_notes = ${notes || null},
      status = CASE WHEN status = 'collected' THEN 'processing' ELSE status END,
      processing_at = COALESCE(processing_at, ${new Date().toISOString()})
    WHERE id = ${o.id}`;
  if (req.body?.saveFormat) await saveFormat(bench.key, String(o.test_name), rows.map(r => ({ name: r.name, unit: r.unit, ref: r.ref })));
  const [n] = await scopedOrders(req, [String(o.id)], bench.key);
  res.json({ ok: true, order: orderToApi(n) });
});

/**
 * Approve: the values go into the patient's record (the doctor's lab table and
 * the patient's records) and the tests approved together get one report number.
 * Approving again after a correction updates the record and marks it amended.
 */
router.post('/release', async (req: Request, res: Response) => {
  const u = req.user!;
  if (!CLINIC_LAB_ROLES.includes(u.role)) return res.status(403).json({ error: 'Only for lab staff' });
  const bench = await benchFor(u);
  const rows = await scopedOrders(req, ids(req.body?.ids), bench.key);
  if (!rows.length) return res.status(404).json({ error: 'Tests not found' });
  const patients = new Set(rows.map(r => String(r.patient_id)));
  if (patients.size > 1) return res.status(400).json({ error: 'Approve one patient’s tests at a time' });
  for (const r of rows) {
    const vals = (Array.isArray(r.lab_values) ? r.lab_values : []) as LabRow[];
    if (r.status === 'ordered') return res.status(400).json({ error: `${r.test_name}: collect the sample first` });
    if (!vals.some(v => String(v.value ?? '').trim())) return res.status(400).json({ error: `${r.test_name}: enter at least one value` });
  }
  const critical = new Set(ids(req.body?.critical));
  const { settings } = await loadBench(bench.key);
  const header = headerOf(bench, settings);
  const fresh = rows.filter(r => !r.report_no);
  const reportNo = fresh.length ? await nextReportNo(bench.key) : '';
  const now = new Date().toISOString();
  for (const r of rows) {
    const vals = r.lab_values as LabRow[];
    const crit = critical.has(String(r.id));
    await sql`
      UPDATE lab_orders SET
        params = ${JSON.stringify(vals.filter(v => v.value))}::jsonb, result = ${summary(vals) || null},
        notes = ${r.lab_notes ?? null}, critical = ${crit}, status = ${crit ? 'critical' : 'resulted'},
        lab_name = ${header.name}, report_date = ${istDateStr(0)}, result_time = ${now},
        amended_at = ${r.released_at ? now : null}, released_at = ${now}, released_by = ${who(req)},
        report_no = COALESCE(report_no, ${reportNo || null}), bench_key = ${bench.key}
      WHERE id = ${r.id}`;
  }
  // The doctor who ordered hears it (bell + live), at once if a value is critical.
  const pid = [...patients][0];
  const name = maybeDecrypt(rows[0].p_name as string | null) ?? 'your patient';
  const doctors = [...new Set(rows.map(r => Number(r.doctor_id)).filter(Boolean))];
  const anyCritical = rows.some(r => critical.has(String(r.id)));
  const tests = rows.map(r => r.test_name).join(', ');
  for (const d of doctors) {
    notifyUser(d, 'lab_report', { patientId: pid, labName: header.name });
    await addNotification(d, {
      type: 'lab_report', title: `${anyCritical ? 'CRITICAL — ' : ''}Lab results: ${name}`.slice(0, 120),
      message: `${tests} — approved by ${header.name}`, entityType: 'patient', entityId: pid, link: `/app/patients/${pid}?tab=labs`,
    });
  }
  res.json({ ok: true, orders: (await scopedOrders(req, rows.map(r => String(r.id)), bench.key)).map(orderToApi) });
});

// ─── A printed report, for the lab, the doctor and the patient ───────────────
// ?lab=<lab order id> (clinic orders, and reports a Vyasa lab sent into a
// clinic record) or ?order=<test order id> (an order sent to a lab on Vyasa).
// Returns the lab's header and every test approved on the same report.

router.get('/report', async (req: Request, res: Response) => {
  const u = req.user!;
  const labId = typeof req.query.lab === 'string' ? req.query.lab : '';
  const orderId = typeof req.query.order === 'string' ? req.query.order : '';
  if (orderId) return partnerOrderReport(req, res, orderId);
  if (!labId) return res.status(400).json({ error: 'Which report?' });

  let row: Record<string, any> | undefined;
  if (u.role === 'patient') {
    [row] = await sql`SELECT l.* FROM lab_orders l JOIN patient_links pl ON pl.patient_id = l.patient_id AND pl.account_id = ${u.userId} WHERE l.id = ${labId}`;
  } else if (u.role === 'lab') {
    [row] = await sql`SELECT * FROM lab_orders WHERE id = ${labId} AND bench_key = ${`partner:${u.userId}`}`;
  } else if (u.role !== 'pharmacy') {
    [row] = await sql`
      SELECT * FROM lab_orders WHERE id = ${labId}
        AND (clinic_id IN (SELECT visible_clinics(${u.userId}::int)) OR clinic_id = ${u.clinicId} OR doctor_id = ${u.userId})`;
  }
  if (!row) return res.status(404).json({ error: 'Report not found' });
  if (!row.released_at || !row.bench_key) return res.status(404).json({ error: 'The lab has not approved this report yet' });
  const tests = row.report_no
    ? await sql`SELECT * FROM lab_orders WHERE patient_id = ${row.patient_id} AND report_no = ${row.report_no} AND bench_key = ${row.bench_key} AND released_at IS NOT NULL ORDER BY ordered_at`
    : [row];
  const [p] = await sql`SELECT name, age, gender, mrn, ward, bed FROM patients WHERE id = ${row.patient_id}`;
  const key = String(row.bench_key);
  const partnerId = key.startsWith('partner:') ? Number(key.slice(8)) : 0;
  const header = await headerForKey(key, partnerId);
  res.json({
    header, reportNo: row.report_no ?? '',
    patient: { name: maybeDecrypt(p?.name as string | null) ?? '', age: p?.age ?? null, gender: p?.gender ?? '', mrn: p?.mrn ?? '', ward: p?.ward ?? '', bed: p?.bed ?? '' },
    tests: tests.map(t => ({
      id: t.id, testName: t.test_name, values: Array.isArray(t.params) ? t.params : [], notes: t.notes ?? '',
      orderedBy: t.ordered_by ?? '', orderedAt: t.ordered_at, sampleId: t.sample_id ?? '', collectedAt: t.collected_at ?? '',
      releasedAt: t.released_at ?? '', releasedBy: t.released_by ?? '', amendedAt: t.amended_at ?? '', critical: !!t.critical,
    })),
  });
});

/** The header of the lab that owns a bench key, for a report read by someone else (doctor, patient). */
async function headerForKey(key: string, partnerId: number) {
  const { settings } = await loadBench(key);
  if (partnerId) {
    const [p] = await sql`SELECT name, phone, address, city, state, pincode, nabl_no, licence_no, clinic_id FROM partners WHERE user_id = ${partnerId}`;
    return headerOf({ key, kind: 'partner', partnerId, clinicId: String(p?.clinic_id ?? ''), defaults: p ? {
      name: String(p.name ?? ''), phone: String(p.phone ?? ''), nabl: String(p.nabl_no ?? ''), licence: String(p.licence_no ?? ''),
      address: [p.address, p.city, p.state, p.pincode].filter(Boolean).join(', '),
    } : {} }, settings);
  }
  const clinicId = key.startsWith('clinic:') ? key.slice(7) : '';
  const [c] = await sql`
    SELECT c.name, c.address, c.city, c.phone, o.logo_url, o.name AS org_name
    FROM clinics c LEFT JOIN organizations o ON o.owner_id = c.owner_id WHERE c.id = ${clinicId} LIMIT 1`;
  return headerOf({ key, kind: 'clinic', partnerId: null, clinicId, defaults: {
    name: c ? `${String(c.org_name || c.name)} Laboratory` : 'Laboratory',
    address: c ? [c.address, c.city].filter(Boolean).join(', ') : '', phone: String(c?.phone ?? ''), logoUrl: String(c?.logo_url ?? ''),
  } }, settings);
}

/** A test order sent to a lab on Vyasa: the lab itself, or the patient who sent it. */
async function partnerOrderReport(req: Request, res: Response, orderId: string) {
  const u = req.user!;
  const [o] = await sql`SELECT * FROM partner_orders WHERE id = ${orderId} AND kind = 'lab'`;
  const mine = o && ((u.role === 'lab' && Number(o.partner_id) === u.userId) || (u.role === 'patient' && Number(o.account_id) === u.userId));
  if (!o || !mine) return res.status(404).json({ error: 'Report not found' });
  if (!o.released_at) return res.status(404).json({ error: 'The lab has not approved this report yet' });
  const groups = (Array.isArray(o.lab_values) ? o.lab_values : []) as { testName: string; values: LabRow[]; notes?: string }[];
  const header = await headerForKey(`partner:${o.partner_id}`, Number(o.partner_id));
  res.json({
    header, reportNo: o.report_no ?? '',
    patient: { name: maybeDecrypt(o.patient_name as string | null) ?? '', age: o.patient_age ?? null, gender: o.patient_sex ?? '', mrn: '', ward: '', bed: '' },
    tests: groups.map((g, i) => ({
      id: `${o.id}-${i}`, testName: g.testName, values: (g.values ?? []).filter(v => v.value), notes: g.notes ?? '',
      orderedBy: o.doctor_name ?? '', orderedAt: o.created_at, sampleId: o.sample_id ?? '', collectedAt: o.collected_at ?? '',
      releasedAt: o.released_at, releasedBy: o.released_by ?? '', amendedAt: '', critical: false,
    })),
  });
}

export default router;
