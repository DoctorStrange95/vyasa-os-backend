import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { alertWard } from '../lib/wardAlerts';
import { slug, untouched } from '../lib/consultTests';
import { splitTests } from '../lib/partnerMatch';
import { applyEdit, editBlock, findVisit } from './visits';

const router = Router();
router.use(requireAuth);

// A lab order is visible to whoever can see the patient: the clinic in the
// token, clinics this user owns, or the doctor who ordered it. Each query
// spells this out because the driver does not compose query fragments.

// Report files can be several hundred KB each, so lists only say whether one
// exists; the file itself comes from GET /labs/:id/report when opened.
export function labToApi(r: Record<string, any>) {
  return {
    id: r.id,
    patientId: r.patient_id,
    testName: r.test_name,
    panel: r.panel,
    orderedBy: r.ordered_by,
    orderedAt: r.ordered_at,
    status: r.status,
    urgency: r.urgency,
    result: r.result,
    unit: r.unit,
    refRange: r.ref_range,
    critical: r.critical,
    resultTime: r.result_time,
    params: r.params ?? undefined,
    notes: r.notes ?? undefined,
    labName: r.lab_name ?? undefined,
    reportDate: r.report_date ?? undefined,
    hasReport: !!r.has_report,
    // Approved by a lab on Vyasa: its printed report can be opened (GET /lab-bench/report?lab=).
    releasedAt: r.released_at ?? undefined, reportNo: r.report_no ?? undefined,
    sampleId: r.sample_id ?? undefined, collectedAt: r.collected_at ?? undefined,
    sentAt: r.sent_at ?? undefined, visitId: r.visit_id ?? undefined,
  };
}

// ─── Create lab order ─────────────────────────────────────────────────────────

// Tests are ordered by doctors and worked in the lab's own workspace
// (/lab-bench): a lab tech neither orders tests nor types into the chart.
const LAB_WORKSPACE = 'Results are entered in the lab’s work list. They reach the patient’s record when the lab approves them.';

router.post('/', async (req: Request, res: Response) => {
  if (req.user!.role === 'labtech') return res.status(403).json({ error: LAB_WORKSPACE });
  const doctorId = req.user!.userId;
  const clinicId = req.user!.clinicId;
  const { id, patientId, testName, panel, orderedBy, orderedAt, status, urgency } = req.body as Record<string, string>;

  if (!id || !patientId || !testName) return res.status(400).json({ error: 'id, patientId, testName required' });
  // A consultation's tests (vlab-<visit>-<test>) come and go with its Investigations box only. A device
  // sending one the consultation no longer has (an old copy) must not bring it back.
  if (String(id).startsWith('vlab-')) {
    const [have] = await sql`SELECT 1 AS x FROM lab_orders WHERE id = ${id}`;
    if (!have) return res.json({ ok: true, created: false, removed: true });
  }

  const [row] = await sql`
    INSERT INTO lab_orders (id, patient_id, clinic_id, doctor_id, test_name, panel, ordered_by, ordered_at, status, urgency)
    VALUES (${id}, ${patientId}, ${clinicId}, ${doctorId}, ${testName}, ${panel ?? null}, ${orderedBy ?? null}, ${orderedAt ?? new Date().toISOString()}, ${status ?? 'ordered'}, ${urgency ?? null})
    ON CONFLICT (id) DO NOTHING
    RETURNING id
  `;
  // A new test for an admitted patient pops up in the hospital's lab — not values typed straight into the ward lab chart.
  if (row && panel !== 'Ward chart' && (status ?? 'ordered') === 'ordered') {
    void alertWard('lab', patientId, `${testName}${urgency && urgency !== 'routine' ? ` (${urgency})` : ''}`, orderedBy ?? req.user!.name);
  }
  res.json({ ok: true, created: !!row });
});

// ─── Remove a test ordered by mistake ────────────────────────────────────────
// Only one nobody has started: no sample, not sent to a lab, no result or report.
// A consultation's test also leaves that consultation's Investigations (the
// previous text is kept in its history), so it is not ordered again. A
// consultation that can no longer be edited keeps its text; the test is marked
// removed instead.
router.delete('/:id', async (req: Request, res: Response) => {
  if (req.user!.role === 'labtech') return res.status(403).json({ error: LAB_WORKSPACE });
  const { userId, clinicId, name } = req.user!;
  const id = String(req.params.id);
  const [o] = await sql`
    SELECT * FROM lab_orders WHERE id = ${id}
      AND (clinic_id IN (SELECT visible_clinics(${userId}::int)) OR clinic_id = ${clinicId} OR doctor_id = ${userId})`;
  if (!o) return res.status(404).json({ error: 'This test is not on your list any more' });
  if (!untouched(o) || o.released_at || o.collected_at || (o.report_data_url ?? '') !== '') {
    return res.status(409).json({ error: 'This test has already been started (sample, lab or result), so it cannot be removed.' });
  }
  let visitId: string | null = null, investigation: string | undefined;
  if (id.startsWith('vlab-') && o.visit_id) {
    const v = await findVisit(String(o.visit_id), userId, clinicId);
    if (v) {
      visitId = String(v.id);
      const data = (v.data as Record<string, unknown>) ?? {};
      const k = id.slice(`vlab-${v.id}-`.length);
      if (!editBlock(v, userId, name)) {
        investigation = splitTests(String(data.investigation ?? '')).filter(t => slug(t) !== k).join(', ');
        await applyEdit(v, { ...data, investigation });
      } else {
        const removed = [...new Set([...(Array.isArray(data.removedTests) ? (data.removedTests as unknown[]).map(String) : []), k])];
        await sql`UPDATE visits SET data = COALESCE(data, '{}'::jsonb) || ${JSON.stringify({ removedTests: removed })}::jsonb WHERE id = ${v.id}`;
      }
    }
  }
  await sql`DELETE FROM lab_orders WHERE id = ${id} AND status = 'ordered'`;
  res.json({ ok: true, visitId, investigation });
});

// ─── Get all lab orders for the clinic (doctor + their staff portals) ────────

router.get('/clinic', async (req: Request, res: Response) => {
  const { userId, clinicId } = req.user!;
  const rows = await sql`
    SELECT id, patient_id, test_name, panel, ordered_by, ordered_at, status, urgency, result, unit, ref_range,
      critical, result_time, params, notes, lab_name, report_date, released_at, report_no, sample_id, collected_at, sent_at, visit_id,
      (report_data_url IS NOT NULL AND report_data_url <> '') AS has_report
    FROM lab_orders
    WHERE (clinic_id IN (SELECT visible_clinics(${userId}::int)) OR clinic_id = ${clinicId} OR doctor_id = ${userId})
    ORDER BY ordered_at DESC
    LIMIT 1000
  `;
  res.json(rows.map(labToApi));
});

// ─── Get lab orders for a patient ────────────────────────────────────────────

router.get('/patient/:patientId', async (req: Request, res: Response) => {
  const { userId, clinicId } = req.user!;
  const rows = await sql`
    SELECT id, patient_id, test_name, panel, ordered_by, ordered_at, status, urgency, result, unit, ref_range,
      critical, result_time, params, notes, lab_name, report_date, released_at, report_no, sample_id, collected_at, sent_at, visit_id,
      (report_data_url IS NOT NULL AND report_data_url <> '') AS has_report
    FROM lab_orders
    WHERE patient_id = ${req.params.patientId} AND (clinic_id IN (SELECT visible_clinics(${userId}::int)) OR clinic_id = ${clinicId} OR doctor_id = ${userId})
    ORDER BY ordered_at DESC
  `;
  res.json(rows.map(labToApi));
});

// ─── The uploaded report file ────────────────────────────────────────────────

router.get('/:id/report', async (req: Request, res: Response) => {
  const { userId, clinicId } = req.user!;
  const [row] = await sql`
    SELECT report_data_url FROM lab_orders WHERE id = ${req.params.id} AND (clinic_id IN (SELECT visible_clinics(${userId}::int)) OR clinic_id = ${clinicId} OR doctor_id = ${userId})
  `;
  if (!row?.report_data_url) return res.status(404).json({ error: 'No report uploaded' });
  res.json({ reportDataUrl: row.report_data_url });
});

// ─── Enter / update result ────────────────────────────────────────────────────
// Fields left out of the body are kept as they are, so editing a value does
// not wipe the uploaded report. Send reportDataUrl: null to remove a report.

router.patch('/:id/result', async (req: Request, res: Response) => {
  if (req.user!.role === 'labtech') return res.status(403).json({ error: LAB_WORKSPACE });
  // A result the lab approved is the lab's signed report: only the lab corrects it (in its work list).
  const [approved] = await sql`SELECT 1 FROM lab_orders WHERE id = ${req.params.id} AND released_at IS NOT NULL`;
  if (approved) return res.status(409).json({ error: 'The lab approved this result. Ask the lab to correct it in its work list.' });
  const b = req.body as Record<string, any>;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);
  const { userId, clinicId } = req.user!;
  const [row] = await sql`
    UPDATE lab_orders SET
      result          = CASE WHEN ${has('result')}        THEN ${b.result ?? null}        ELSE result END,
      unit            = CASE WHEN ${has('unit')}          THEN ${b.unit ?? null}          ELSE unit END,
      ref_range       = CASE WHEN ${has('refRange')}      THEN ${b.refRange ?? null}      ELSE ref_range END,
      critical        = CASE WHEN ${has('critical')}      THEN ${!!b.critical}            ELSE critical END,
      params          = CASE WHEN ${has('params')}        THEN ${b.params ? JSON.stringify(b.params) : null}::jsonb ELSE params END,
      notes           = CASE WHEN ${has('notes')}         THEN ${b.notes ?? null}         ELSE notes END,
      lab_name        = CASE WHEN ${has('labName')}       THEN ${b.labName ?? null}       ELSE lab_name END,
      report_date     = CASE WHEN ${has('reportDate')}    THEN ${b.reportDate ?? null}    ELSE report_date END,
      report_data_url = CASE WHEN ${has('reportDataUrl')} THEN ${b.reportDataUrl ?? null} ELSE report_data_url END,
      result_time     = ${b.resultTime ?? new Date().toISOString()},
      status          = ${b.status ?? 'resulted'}
    WHERE id = ${req.params.id} AND (clinic_id IN (SELECT visible_clinics(${userId}::int)) OR clinic_id = ${clinicId} OR doctor_id = ${userId})
    RETURNING id
  `;
  if (!row) return res.status(404).json({ error: 'Lab order not found' });
  res.json({ ok: true });
});

export default router;
