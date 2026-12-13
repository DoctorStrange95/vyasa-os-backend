import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';

// Discharge summaries. The whole printable summary (hospital letterhead,
// patient and admission details, diagnosis, course, discharge medicines,
// advice and the treating doctor's signature block) is kept in data.doc, so
// it prints the same later — for the hospital and in the patient's app.
const router = Router();
router.use(requireAuth);

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Keep only the fields a summary has, trimmed (the signature is an image: data URL or https). */
export function cleanDoc(raw: any) {
  if (!raw || typeof raw !== 'object') return null;
  const o = (v: any) => (v && typeof v === 'object' ? v : {});
  const img = (v: unknown) => { const t = str(v, 400_000); return /^(data:image\/(png|jpe?g|webp);base64,|https:\/\/)/.test(t) ? t : ''; };
  const h = o(raw.hospital), p = o(raw.patient), d = o(raw.doctor);
  return {
    hospital: { name: str(h.name, 160), branch: str(h.branch, 160), address: str(h.address, 300), phone: str(h.phone, 40), email: str(h.email, 120), gstin: str(h.gstin, 20), logo: img(h.logo) },
    patient: { name: str(p.name, 160), mrn: str(p.mrn, 40), age: str(String(p.age ?? ''), 10), gender: str(p.gender, 10), phone: str(p.phone, 20), ward: str(p.ward, 60), bed: str(p.bed, 30) },
    admitDate: str(raw.admitDate, 40), dischargeDate: str(raw.dischargeDate, 40), dischargeType: str(raw.dischargeType, 60),
    finalDiagnosis: str(raw.finalDiagnosis, 2000), course: str(raw.course, 6000), procedures: str(raw.procedures, 2000),
    investigations: str(raw.investigations, 4000), condition: str(raw.condition, 1000),
    labs: (() => {
      const l = o(raw.labs);
      const dates = (Array.isArray(l.dates) ? l.dates : []).slice(0, 30).map((x: unknown) => str(x, 20));
      const rows = (Array.isArray(l.rows) ? l.rows : []).slice(0, 80).map((r: any) => ({
        test: str(r?.test, 120), unit: str(r?.unit, 30), ref: str(r?.ref, 60),
        values: dates.map((_: string, i: number) => str(Array.isArray(r?.values) ? r.values[i] : '', 40)),
      })).filter((r: { test: string }) => r.test);
      return rows.length ? { dates, rows } : null;
    })(),
    meds: (Array.isArray(raw.meds) ? raw.meds : []).slice(0, 40).map((m: any) => ({
      drug: str(m?.drug, 160), dose: str(m?.dose, 60), route: str(m?.route, 40), frequency: str(m?.frequency, 60), duration: str(m?.duration, 60), notes: str(m?.notes, 160),
    })).filter((m: { drug: string }) => m.drug),
    advice: (Array.isArray(raw.advice) ? raw.advice : []).slice(0, 20).map((a: unknown) => str(a, 300)).filter(Boolean),
    followUp: str(raw.followUp, 120), referredTo: str(raw.referredTo, 200),
    doctor: { name: str(d.name, 120), degrees: str(d.degrees, 160), specialty: str(d.specialty, 120), regNumber: str(d.regNumber, 60), council: str(d.council, 120), signature: img(d.signature) },
  };
}

export function dischargeToApi(r: Record<string, any>) {
  return {
    id: r.id, patientId: r.patient_id, clinicId: r.clinic_id, doctorId: r.doctor_id, admitDate: r.admit_date, dischargeDate: r.discharge_date,
    dischargeType: r.discharge_type, finalDiagnosis: r.final_diagnosis ?? '', followUp: r.follow_up ?? '',
    doc: r.data?.doc ?? null, createdAt: r.created_at, updatedAt: r.updated_at ?? null,
  };
}

router.post('/', async (req: Request, res: Response) => {
  const doctorId = req.user!.userId;
  const clinicId = req.user!.clinicId;
  const {
    id, patientId, admitDate, dischargeDate, dischargeType,
    finalDiagnosis, conditionAtDischarge, treatmentSummary,
    proceduresDone, instructions, referredTo, followUp, ward, bed, data,
  } = req.body as Record<string, any>;

  if (!id || !patientId) return res.status(400).json({ error: 'id and patientId required' });
  // Only a patient of this clinic / hospital (any of its branches).
  const [pt] = await sql`SELECT clinic_id FROM patients WHERE id = ${patientId} AND (clinic_id = ${clinicId} OR clinic_id IN (SELECT visible_clinics(${doctorId}::int)))`;
  if (!pt) return res.status(404).json({ error: 'Patient not found in your clinic' });
  const home = (pt.clinic_id as string | null) ?? clinicId;
  const doc = cleanDoc(data?.doc);
  const payload = { ...(data && typeof data === 'object' ? data : {}), doc };

  const [row] = await sql`
    INSERT INTO discharge_summaries
      (id, patient_id, clinic_id, doctor_id, admit_date, discharge_date, discharge_type,
       final_diagnosis, condition_at_discharge, treatment_summary, procedures_done,
       instructions, referred_to, follow_up, ward, bed, data, updated_at)
    VALUES
      (${id}, ${patientId}, ${home}, ${doctorId},
       ${admitDate ?? null}, ${dischargeDate ?? new Date().toISOString()},
       ${dischargeType ?? 'Improved'}, ${finalDiagnosis ?? null},
       ${conditionAtDischarge ?? null}, ${treatmentSummary ?? null},
       ${proceduresDone ?? null}, ${instructions ?? null},
       ${referredTo ?? null}, ${followUp ?? null},
       ${ward ?? null}, ${bed ?? null},
       ${JSON.stringify(payload)}, NOW()
      )
    ON CONFLICT (id) DO UPDATE SET
      discharge_type = EXCLUDED.discharge_type, final_diagnosis = EXCLUDED.final_diagnosis,
      condition_at_discharge = EXCLUDED.condition_at_discharge, treatment_summary = EXCLUDED.treatment_summary,
      procedures_done = EXCLUDED.procedures_done, instructions = EXCLUDED.instructions,
      referred_to = EXCLUDED.referred_to, follow_up = EXCLUDED.follow_up,
      data = EXCLUDED.data, updated_at = NOW()
    WHERE discharge_summaries.clinic_id = ${home}
    RETURNING *
  `;
  if (!row) return res.status(409).json({ error: 'This summary belongs to another clinic' });
  res.json({ ok: true, row: dischargeToApi(row) });
});

/** Every summary of this patient at the hospital (all its branches). */
router.get('/patient/:patientId', async (req: Request, res: Response) => {
  const rows = await sql`
    SELECT * FROM discharge_summaries
    WHERE patient_id = ${req.params.patientId}
      AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)))
    ORDER BY discharge_date DESC
  `;
  res.json(rows.map(dischargeToApi));
});

export default router;
