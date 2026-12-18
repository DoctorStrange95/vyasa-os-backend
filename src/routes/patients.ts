import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { autoAssignBed } from '../lib/autoBed';
import { createHash, randomBytes } from 'crypto';
import { nextMrn } from '../lib/mrn';
import { maybeEncrypt, maybeDecrypt } from '../lib/crypto';
import { auditFromReq } from '../lib/audit';
import { putFile, sniffType, storageReady, fileLink } from '../lib/storage';
import { storeVisitFile, FileProblem, docToApi, deleteVisitFile, DOC_KINDS } from '../lib/visitFiles';
import { addNotification } from '../lib/notify';
import { readingsFor } from '../lib/readings';
import { createRecordFromProfile, orgRecordFor } from '../lib/portalLink';

/**
 * Allergies are a list. Accept "Penicillin, Sulfa" or a stored text value too — one oddly saved
 * patient must never break the whole hospital's patient list.
 */
export function allergyList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(x => String(x).trim()).filter(Boolean);
  if (typeof v !== 'string' || !v.trim()) return [];
  try { const parsed: unknown = JSON.parse(v); if (Array.isArray(parsed) || typeof parsed === 'string') return allergyList(parsed); } catch { /* plain text */ }
  return v.split(/[,;\n]/).map(x => x.trim()).filter(Boolean);
}

const router = Router();
router.use(requireAuth);

// A lab tech sees only the patients whose tests the lab has to do, and only who
// they are (name, age, sex, MRN, bed) — never the clinical record. The lab's
// work list (/lab-bench) is where they work; nothing here may change a record.
router.use(async (req: Request, res: Response, next) => {
  if (req.user!.role !== 'labtech') return next();
  if (req.method === 'GET' && req.path === '/deleted') return next();
  if (req.method !== 'GET' || req.path !== '/') return res.status(403).json({ error: 'Not available for lab staff' });
  const { userId, clinicId } = req.user!;
  const rows = await sql`
    SELECT DISTINCT p.id, p.clinic_id, p.name, p.age, p.gender, p.mrn, p.health_id, p.status, p.ward, p.bed, p.created_at
    FROM patients p JOIN lab_orders l ON l.patient_id = p.id
    WHERE (l.clinic_id IN (SELECT visible_clinics(${userId}::int)) OR l.clinic_id = ${clinicId})
      AND p.deleted_at IS NULL AND COALESCE(l.panel, '') <> 'Ward chart'
      AND l.ordered_at >= ${new Date(Date.now() - 90 * 86_400_000).toISOString()}
    ORDER BY p.created_at DESC
    LIMIT 500`;
  res.json(rows.map(p => ({
    id: p.id, clinicId: p.clinic_id, name: maybeDecrypt(p.name as string), age: p.age, gender: p.gender, mrn: p.mrn,
    healthId: p.health_id ?? null, status: p.status, ward: p.ward, bed: p.bed,
  })));
});

function mapPatient(p: Record<string, unknown>): Record<string, unknown> {
  return {
    id: p.id,
    clinicId: p.clinic_id,
    name: maybeDecrypt(p.name as string),
    age: p.age,
    gender: p.gender,
    mrn: p.mrn,
    healthId: p.health_id ?? null,
    phone: maybeDecrypt(p.phone as string),
    email: p.email,
    bloodGroup: p.blood_group,
    status: p.status,
    priority: p.priority,
    ward: p.ward,
    bed: p.bed,
    admitDate: p.admit_date,
    dischargeDate: p.discharge_date,
    diagnosis: maybeDecrypt(p.diagnosis as string),
    allergies: allergyList(p.allergies),
    insurance: p.insurance,
    attendingDoctor: p.attending_doctor,
    attendingDoctorId: p.attending_doctor_id,
    assignedNurseId: p.assigned_nurse_id,
    assignedNurseName: p.assigned_nurse_name,
    deathDate: p.death_date,
    deathCause: p.death_cause,
    referredHospital: p.referred_hospital,
    referredDept: p.referred_dept,
    referredDoctor: p.referred_doctor,
    referralReason: p.referral_reason,
    referralUrgency: p.referral_urgency,
    locality: p.locality,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

// ─── List patients for clinic ─────────────────────────────────────────────────

router.get('/', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const jwtClinicId = req.user!.clinicId;
  const rows = await sql`
    SELECT * FROM patients
    WHERE (
            clinic_id IN (SELECT visible_clinics(${userId}::int))
         OR clinic_id = ${jwtClinicId}
         OR attending_doctor_id = ${userId}
          )
      AND deleted_at IS NULL
    ORDER BY created_at DESC
  `;
  const patients = rows.map(mapPatient);
  auditFromReq(req, 'patient.read', 'patients', jwtClinicId, { count: patients.length });
  res.json(patients);
});

// ─── Single patient ───────────────────────────────────────────────────────────

// Ids of patients this doctor's scope has deleted. Devices use this during
// sync to drop their own copies — and any saves still queued for them — so a
// deletion on one device actually takes effect on every other device.
router.get('/deleted', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const jwtClinicId = req.user!.clinicId;
  const rows = await sql`
    SELECT id FROM patients
    WHERE deleted_at IS NOT NULL
      AND (
        clinic_id IN (SELECT visible_clinics(${userId}::int))
        OR clinic_id = ${jwtClinicId}
        OR attending_doctor_id = ${userId}
      )
  `;
  res.json(rows.map(r => r.id as string));
});

router.get('/:id', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const jwtClinicId = req.user!.clinicId;
  const [p] = await sql`
    SELECT * FROM patients
    WHERE id = ${req.params.id}
      AND (
        clinic_id IN (SELECT visible_clinics(${userId}::int))
        OR clinic_id = ${jwtClinicId}
        OR attending_doctor_id = ${userId}
      )
      AND deleted_at IS NULL
  `;
  if (!p) { res.status(404).json({ error: 'Patient not found' }); return; }
  auditFromReq(req, 'patient.read', 'patient', req.params.id);
  res.json(mapPatient(p as Record<string, unknown>));
});

// ─── Vyasa Health ID: find or connect a patient who has the Vyasa app ────────
/** "vy 1234 5678", "VY12345678", "vy-1234-5678" → "VY-1234-5678"; null when it isn't one. */
export function normHealthId(raw: unknown): string | null {
  const d = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const m = /^(?:VY)?(\d{8})$/.exec(d);
  return m ? `VY-${m[1].slice(0, 4)}-${m[1].slice(4)}` : null;
}

/**
 * The patient tells the clinic their Health ID and mobile number (both: a number alone never
 * opens anyone's details). With `patientId`, that existing record of this clinic is connected to
 * them; without it, their record here is opened, or made from their profile. Either way what this
 * clinic writes now shows in their app, and they can send their reports to this doctor.
 */
router.post('/health-id', async (req: Request, res: Response) => {
  if (!['doctor', 'clinic_admin', 'clinic_manager', 'receptionist', 'admin', 'nurse'].includes(req.user!.role)) {
    return res.status(403).json({ error: 'Not allowed' });
  }
  const { userId, clinicId } = req.user!;
  const hid = normHealthId(req.body?.healthId);
  if (!hid) return res.status(400).json({ error: 'A Vyasa Health ID looks like VY-1234-5678' });
  const phone = String(req.body?.phone ?? '').replace(/\D/g, '').slice(-10);
  if (phone.length !== 10) return res.status(400).json({ error: "Enter the patient's 10-digit mobile number" });
  const [pp] = await sql`
    SELECT pp.id, pp.account_id, pp.name, pp.phone, u.phone AS account_phone
    FROM patient_profiles pp JOIN users u ON u.id = pp.account_id
    WHERE pp.health_id = ${hid} AND u.role = 'patient'`;
  const phones = pp ? [maybeDecrypt(pp.phone as string | null), pp.account_phone as string | null] : [];
  if (!pp || !phones.some(x => String(x ?? '').replace(/\D/g, '').slice(-10) === phone)) {
    return res.status(404).json({ error: "That Health ID and mobile number don't match. Check both with the patient." });
  }
  const profileId = String(pp.id), accountId = Number(pp.account_id);
  const scope = await sql`SELECT visible_clinics(${userId}::int) AS id`;
  const mine = (cid: unknown) => cid === clinicId || scope.some(r => r.id === cid);
  const here = await orgRecordFor(profileId, clinicId);

  const wanted = typeof req.body?.patientId === 'string' ? req.body.patientId : '';
  let id: string;
  if (wanted) {
    const [p] = await sql`SELECT id, clinic_id, health_id FROM patients WHERE id = ${wanted} AND deleted_at IS NULL`;
    if (!p || !mine(p.clinic_id)) return res.status(404).json({ error: 'Patient not found' });
    if (p.health_id && p.health_id !== hid) return res.status(409).json({ error: 'This record is already connected to a different Health ID', code: 'other_id' });
    if (here && here !== wanted) {
      const [o] = await sql`SELECT mrn FROM patients WHERE id = ${here}`;
      return res.status(409).json({ error: `This person already has a record here${o?.mrn ? ` (${o.mrn})` : ''}. Open that record instead.`, code: 'has_record', patientId: here });
    }
    await sql`
      INSERT INTO patient_links (account_id, patient_id, profile_id, clinic_id)
      VALUES (${accountId}, ${wanted}, ${profileId}, ${p.clinic_id}) ON CONFLICT DO NOTHING`;
    id = wanted;
  } else {
    id = here ?? await createRecordFromProfile({
      accountId, profileId, clinicId, doctorId: ['doctor', 'clinic_admin'].includes(req.user!.role) ? userId : null,
    });
  }
  const [row] = await sql`SELECT * FROM patients WHERE id = ${id}`;
  auditFromReq(req, wanted || here ? 'patient.update' : 'patient.create', 'patient', id, { healthId: true, connected: !!wanted, created: !wanted && !here });
  res.json({ patient: mapPatient(row as Record<string, unknown>), created: !wanted && !here });
});

// ─── Create / Upsert patient ──────────────────────────────────────────────────

router.post('/', async (req: Request, res: Response) => {
  const clinicId = req.user!.clinicId;
  const d = req.body;

  // Minimal validation: id + name are NOT NULL in the schema; age must be numeric
  if (typeof d.id !== 'string' || !d.id.trim() || typeof d.name !== 'string' || !d.name.trim()) {
    res.status(400).json({ error: 'Patient id and name are required' });
    return;
  }
  if (d.age != null && Number.isNaN(Number(d.age))) {
    res.status(400).json({ error: 'Age must be a number' });
    return;
  }

  const userId = req.user!.userId;
  const [existing] = await sql`SELECT deleted_at, mrn FROM patients WHERE id = ${d.id}`;
  if (existing?.deleted_at) {
    // A device replaying a save for a patient someone deleted. Refuse it with
    // 410 so the client drops the queued write instead of re-creating the row.
    res.status(410).json({ error: 'Patient was deleted', code: 'deleted' });
    return;
  }

  // The server issues the MRN when the patient is first saved (or still has none).
  const mrn = existing?.mrn && String(existing.mrn).trim() ? null : await nextMrn(clinicId);

  const encName = maybeEncrypt(d.name);
  const encPhone = maybeEncrypt(d.phone ?? null);
  const encDiagnosis = maybeEncrypt(d.diagnosis ?? null);

  // The ON CONFLICT ... WHERE below only overwrites a row this doctor can
  // already see. Without it, any signed-in user could overwrite another
  // clinic's patient by reusing its id.
  const [patient] = await sql`
    INSERT INTO patients (
      id, clinic_id, name, age, gender, mrn, phone, email, blood_group,
      status, priority, ward, bed, admit_date, discharge_date, diagnosis, allergies,
      insurance, attending_doctor, attending_doctor_id, assigned_nurse_id, assigned_nurse_name,
      death_date, death_cause, referred_hospital, referred_dept, referred_doctor,
      referral_reason, referral_urgency, locality
    ) VALUES (
      ${d.id}, ${clinicId}, ${encName}, ${d.age ?? null}, ${d.gender ?? 'M'}, ${mrn},
      ${encPhone}, ${d.email ?? null}, ${d.bloodGroup ?? null},
      ${d.status ?? 'OPD'}, ${d.priority ?? 'Stable'}, ${d.ward ?? null}, ${d.bed ?? null},
      ${d.admitDate ?? null}, ${d.dischargeDate ?? null}, ${encDiagnosis},
      ${JSON.stringify(allergyList(d.allergies))},
      ${d.insurance ?? null}, ${d.attendingDoctor ?? null}, ${d.attendingDoctorId ?? null},
      ${d.assignedNurseId ?? null}, ${d.assignedNurseName ?? null},
      ${d.deathDate ?? null}, ${d.deathCause ?? null}, ${d.referredHospital ?? null},
      ${d.referredDept ?? null}, ${d.referredDoctor ?? null},
      ${d.referralReason ?? null}, ${d.referralUrgency ?? null}, ${d.locality ?? null}
    )
    ON CONFLICT (id) DO UPDATE SET
      mrn = COALESCE(NULLIF(TRIM(patients.mrn), ''), EXCLUDED.mrn),
      name = EXCLUDED.name, age = EXCLUDED.age, gender = EXCLUDED.gender,
      phone = EXCLUDED.phone, email = EXCLUDED.email, blood_group = EXCLUDED.blood_group,
      status = EXCLUDED.status, priority = EXCLUDED.priority,
      -- Still admitted but saved without a bed (an older copy on a device): keep the bed it has.
      ward = CASE WHEN EXCLUDED.bed IS NULL AND EXCLUDED.status IN ('IPD', 'Critical') AND patients.bed IS NOT NULL THEN patients.ward ELSE EXCLUDED.ward END,
      bed = CASE WHEN EXCLUDED.bed IS NULL AND EXCLUDED.status IN ('IPD', 'Critical') THEN patients.bed ELSE EXCLUDED.bed END,
      admit_date = EXCLUDED.admit_date,
      discharge_date = EXCLUDED.discharge_date, diagnosis = EXCLUDED.diagnosis,
      allergies = EXCLUDED.allergies, insurance = EXCLUDED.insurance,
      attending_doctor = EXCLUDED.attending_doctor, attending_doctor_id = EXCLUDED.attending_doctor_id,
      assigned_nurse_id = EXCLUDED.assigned_nurse_id, assigned_nurse_name = EXCLUDED.assigned_nurse_name,
      death_date = EXCLUDED.death_date, death_cause = EXCLUDED.death_cause,
      referred_hospital = EXCLUDED.referred_hospital, referred_dept = EXCLUDED.referred_dept,
      referred_doctor = EXCLUDED.referred_doctor, referral_reason = EXCLUDED.referral_reason,
      referral_urgency = EXCLUDED.referral_urgency, locality = EXCLUDED.locality, updated_at = NOW()
    WHERE patients.clinic_id IN (SELECT visible_clinics(${userId}::int))
       OR patients.clinic_id = ${clinicId}
       OR patients.attending_doctor_id = ${userId}
    RETURNING *
  `;
  if (!patient) {
    res.status(409).json({ error: 'A patient with this id belongs to another clinic', code: 'conflict' });
    return;
  }

  auditFromReq(req, 'patient.create', 'patient', d.id, { mrn: patient.mrn, status: d.status });
  // Admitted with no bed: give the first free one and tell the doctor.
  const given = await autoAssignBed(String(patient.id), userId).catch(e => { console.error('[auto bed]', e); return null; });
  res.status(201).json(mapPatient({ ...(patient as Record<string, unknown>), ...(given ?? {}) }));
});

// ─── Update patient ───────────────────────────────────────────────────────────

// A sign-in link for the patient, sent with their prescription on WhatsApp:
// it opens their records without a form (once, within 30 days).
/**
 * The patient's home readings (BP, sugar…) — only when they chose to share them live with this
 * clinic (Vyasa patient app → My readings → Share). Last 90 days.
 */
router.get('/:id/home-readings', async (req: Request, res: Response) => {
  const [p] = await sql`
    SELECT id FROM patients
    WHERE id = ${req.params.id} AND deleted_at IS NULL
      AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)))`;
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const links = await sql`SELECT profile_id FROM patient_links WHERE patient_id = ${p.id} AND share_readings = true AND profile_id IS NOT NULL`;
  const linked = await sql`SELECT 1 AS x FROM patient_links WHERE patient_id = ${p.id} LIMIT 1`;
  const profiles = [...new Set(links.map(l => String(l.profile_id)))];
  res.json({ shared: profiles.length > 0, onVyasa: linked.length > 0, readings: await readingsFor(profiles, 90) });
});

/**
 * The prescription PDF, kept so it can go on WhatsApp as a link (WhatsApp links can't carry a file).
 * Body: { file: "data:application/pdf;base64,…", fileName }. Returns { url } — a private page, 90 days.
 */
// ─── Photos and reports attached to a consultation (stored in R2) ────────────
const ATTACH_ROLES = ['doctor', 'clinic_admin', 'clinic_manager', 'nurse', 'admin', 'receptionist'];

async function patientInScope(req: Request, id: string) {
  const [p] = await sql`
    SELECT id, clinic_id FROM patients
    WHERE id = ${id} AND deleted_at IS NULL
      AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)) OR attending_doctor_id = ${req.user!.userId})`;
  return p;
}

router.post('/:id/attachments', async (req: Request, res: Response) => {
  if (!ATTACH_ROLES.includes(req.user!.role)) return res.status(403).json({ error: 'Not allowed' });
  if (!storageReady()) return res.status(503).json({ error: 'Photo storage is not set up yet' });
  const p = await patientInScope(req, String(req.params.id));
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const file = typeof req.body?.file === 'string' ? req.body.file : '';
  try {
    const f = await storeVisitFile({
      patientId: String(p.id), clinicId: p.clinic_id ? String(p.clinic_id) : null, by: req.user!.userId,
      visitId: typeof req.body?.visitId === 'string' ? req.body.visitId.slice(0, 120) : null,
      dataUrl: file, fileName: typeof req.body?.fileName === 'string' ? req.body.fileName : '',
      // A consultation photo: on the record's documents, not shown to the patient unless the doctor chooses.
      doc: { title: '', kind: '', docDate: '', forPatient: false, byName: req.user!.name },
    });
    res.status(201).json({ fileId: f.id, mime: f.mime, size: f.size, fileName: f.fileName });
  } catch (e) {
    if (e instanceof FileProblem) return res.status(400).json({ error: e.message });
    throw e;
  }
});

/** A short-lived link to open one attached file. */
router.get('/:id/attachments/:fileId/link', async (req: Request, res: Response) => {
  if (!storageReady()) return res.status(503).json({ error: 'Photo storage is not set up yet' });
  const p = await patientInScope(req, String(req.params.id));
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const [f] = await sql`SELECT file_key, mime, file_name FROM visit_files WHERE id = ${req.params.fileId} AND patient_id = ${p.id} AND deleted_at IS NULL`;
  if (!f) return res.status(404).json({ error: 'File not found' });
  res.json({ url: await fileLink(String(f.file_key), String(f.file_name), String(f.mime), 900), mime: f.mime });
});

// ─── Documents on the record: uploaded by the doctor any time ────────────────

router.get('/:id/documents', async (req: Request, res: Response) => {
  const p = await patientInScope(req, String(req.params.id));
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const rows = await sql`SELECT * FROM visit_files WHERE patient_id = ${p.id} AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 300`;
  res.json(rows.map(r => docToApi(r, req.user!)));
});

router.post('/:id/documents', async (req: Request, res: Response) => {
  if (!ATTACH_ROLES.includes(req.user!.role)) return res.status(403).json({ error: 'Not allowed' });
  if (!storageReady()) return res.status(503).json({ error: 'File storage is not set up yet' });
  const p = await patientInScope(req, String(req.params.id));
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const b = req.body ?? {};
  const kind = (DOC_KINDS as readonly string[]).includes(b.kind) ? String(b.kind) : 'other';
  const docDate = typeof b.docDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.docDate) ? b.docDate : '';
  const fileName = typeof b.fileName === 'string' ? b.fileName : '';
  const title = (typeof b.title === 'string' ? b.title.trim() : '').slice(0, 120) || fileName.replace(/\.[a-z0-9]+$/i, '').slice(0, 120);
  try {
    const f = await storeVisitFile({
      patientId: String(p.id), clinicId: p.clinic_id ? String(p.clinic_id) : null, by: req.user!.userId,
      dataUrl: typeof b.file === 'string' ? b.file : '', fileName,
      doc: { title, kind, docDate, forPatient: b.forPatient !== false, byName: req.user!.name },
    });
    const [row] = await sql`SELECT * FROM visit_files WHERE id = ${f.id}`;
    if (row.for_patient) await tellPatientOfDocument(String(p.id), title, req.user!.name);
    res.status(201).json(docToApi(row, req.user!));
  } catch (e) {
    if (e instanceof FileProblem) return res.status(400).json({ error: e.message });
    throw e;
  }
});

/** Show or hide a document in the patient's app; rename or re-type it. */
router.patch('/:id/documents/:fileId', async (req: Request, res: Response) => {
  if (!ATTACH_ROLES.includes(req.user!.role)) return res.status(403).json({ error: 'Not allowed' });
  const p = await patientInScope(req, String(req.params.id));
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const b = req.body ?? {};
  const [before] = await sql`SELECT * FROM visit_files WHERE id = ${req.params.fileId} AND patient_id = ${p.id} AND deleted_at IS NULL`;
  if (!before) return res.status(404).json({ error: 'Document not found' });
  const title = typeof b.title === 'string' && b.title.trim() ? b.title.trim().slice(0, 120) : before.title;
  const kind = (DOC_KINDS as readonly string[]).includes(b.kind) ? String(b.kind) : before.kind;
  const forPatient = typeof b.forPatient === 'boolean' ? b.forPatient : !!before.for_patient;
  const [row] = await sql`UPDATE visit_files SET title = ${title}, kind = ${kind}, for_patient = ${forPatient} WHERE id = ${before.id} RETURNING *`;
  if (forPatient && !before.for_patient) await tellPatientOfDocument(String(p.id), String(title || before.file_name), req.user!.name);
  res.json(docToApi(row, req.user!));
});

/** Uploaded by mistake: the file is removed from storage. */
router.delete('/:id/documents/:fileId', async (req: Request, res: Response) => {
  const p = await patientInScope(req, String(req.params.id));
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const [row] = await sql`SELECT * FROM visit_files WHERE id = ${req.params.fileId} AND patient_id = ${p.id} AND deleted_at IS NULL`;
  if (!row) return res.status(404).json({ error: 'Document not found' });
  if (!docToApi(row, req.user!).canDelete) return res.status(403).json({ error: 'Only the person who uploaded it, or a doctor of the clinic, can delete it' });
  await deleteVisitFile(row, req.user!.name);
  res.json({ ok: true });
});

/** The patient's app account(s) hear that a document was added to their records. */
async function tellPatientOfDocument(patientId: string, title: string, by: string) {
  const accounts = await sql`SELECT DISTINCT account_id FROM patient_links WHERE patient_id = ${patientId}`;
  for (const a of accounts) {
    await addNotification(Number(a.account_id), {
      type: 'record_document', title: `New in your records: ${title}`.slice(0, 120), message: `Added by ${by}`,
      entityType: 'patient', entityId: patientId, link: '/patient/records',
    }).catch(() => {});
  }
}

router.post('/:id/rx-pdf', async (req: Request, res: Response) => {
  if (!['doctor', 'clinic_admin', 'clinic_manager', 'receptionist', 'admin', 'nurse'].includes(req.user!.role)) {
    return res.status(403).json({ error: 'Not allowed' });
  }
  if (!storageReady()) return res.status(503).json({ error: 'File storage is not set up' });
  const [p] = await sql`
    SELECT id, clinic_id FROM patients
    WHERE id = ${req.params.id} AND deleted_at IS NULL
      AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)))`;
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const raw = typeof req.body?.file === 'string' ? req.body.file : '';
  const body = Buffer.from(raw.replace(/^data:[^,]*,/, ''), 'base64');
  if (!body.length || body.length > 6 * 1024 * 1024) return res.status(400).json({ error: 'The PDF is empty or too large' });
  if (sniffType(body) !== 'application/pdf') return res.status(400).json({ error: 'Not a PDF' });
  const fileName = (typeof req.body?.fileName === 'string' ? req.body.fileName : 'Prescription.pdf').replace(/[^\w.\- ]/g, '_').slice(0, 120) || 'Prescription.pdf';
  const token = randomBytes(24).toString('base64url');
  const key = `rx-shares/${String(p.clinic_id ?? 'none')}/${randomBytes(12).toString('hex')}.pdf`;
  await putFile(key, body, 'application/pdf');
  await sql`
    INSERT INTO rx_pdf_shares (token_hash, patient_id, clinic_id, file_key, file_name, created_by, expires_at)
    VALUES (${createHash('sha256').update(token).digest('hex')}, ${p.id}, ${p.clinic_id}, ${key}, ${fileName.endsWith('.pdf') ? fileName : `${fileName}.pdf`},
            ${req.user!.userId}, NOW() + INTERVAL '90 days')`;
  const app = process.env.FRONTEND_URL || 'https://app.vyasaa.com';
  res.json({ url: `${app.replace(/\/$/, '')}/rx/${token}` });
});

router.post('/:id/login-link', async (req: Request, res: Response) => {
  if (!['doctor', 'clinic_admin', 'clinic_manager', 'receptionist', 'admin', 'nurse'].includes(req.user!.role)) {
    return res.status(403).json({ error: 'Not allowed' });
  }
  const [p] = await sql`
    SELECT id, clinic_id FROM patients
    WHERE id = ${req.params.id} AND deleted_at IS NULL
      AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)))`;
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const token = randomBytes(24).toString('base64url');
  await sql`
    INSERT INTO patient_login_links (token_hash, patient_id, clinic_id, created_by, expires_at)
    VALUES (${createHash('sha256').update(token).digest('hex')}, ${p.id}, ${p.clinic_id}, ${req.user!.userId}, NOW() + INTERVAL '30 days')`;
  const app = process.env.FRONTEND_URL || 'https://app.vyasaa.com';
  res.json({ url: `${app.replace(/\/$/, '')}/p/${token}` });
});

router.patch('/:id', async (req: Request, res: Response) => {
  const d = req.body;
  const encName = d.name != null ? maybeEncrypt(d.name) : null;
  const encPhone = d.phone != null ? maybeEncrypt(d.phone) : null;
  const encDiagnosis = d.diagnosis != null ? maybeEncrypt(d.diagnosis) : null;

  const [patient] = await sql`
    UPDATE patients SET
      name = COALESCE(${encName}, name),
      age = COALESCE(${d.age ?? null}, age),
      gender = COALESCE(${d.gender ?? null}, gender),
      phone = COALESCE(${encPhone}, phone),
      email = COALESCE(${d.email ?? null}, email),
      blood_group = COALESCE(${d.bloodGroup ?? null}, blood_group),
      status = COALESCE(${d.status ?? null}, status),
      priority = COALESCE(${d.priority ?? null}, priority),
      ward = COALESCE(${d.ward ?? null}, ward),
      bed = COALESCE(${d.bed ?? null}, bed),
      admit_date = COALESCE(${d.admitDate ?? null}, admit_date),
      discharge_date = COALESCE(${d.dischargeDate ?? null}, discharge_date),
      diagnosis = COALESCE(${encDiagnosis}, diagnosis),
      allergies = COALESCE(${d.allergies != null ? JSON.stringify(allergyList(d.allergies)) : null}::jsonb, allergies),
      insurance = COALESCE(${d.insurance ?? null}, insurance),
      attending_doctor = COALESCE(${d.attendingDoctor ?? null}, attending_doctor),
      attending_doctor_id = COALESCE(${Number.isInteger(Number(d.attendingDoctorId)) && Number(d.attendingDoctorId) > 0 ? Number(d.attendingDoctorId) : null}, attending_doctor_id),
      assigned_nurse_id = COALESCE(${d.assignedNurseId ?? null}, assigned_nurse_id),
      assigned_nurse_name = COALESCE(${d.assignedNurseName ?? null}, assigned_nurse_name),
      death_date = COALESCE(${d.deathDate ?? null}, death_date),
      death_cause = COALESCE(${d.deathCause ?? null}, death_cause),
      referred_hospital = COALESCE(${d.referredHospital ?? null}, referred_hospital),
      referred_dept = COALESCE(${d.referredDept ?? null}, referred_dept),
      referred_doctor = COALESCE(${d.referredDoctor ?? null}, referred_doctor),
      referral_reason = COALESCE(${d.referralReason ?? null}, referral_reason),
      referral_urgency = COALESCE(${d.referralUrgency ?? null}, referral_urgency),
      updated_at = NOW()
    WHERE id = ${req.params.id}
      AND deleted_at IS NULL
      AND (
        clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int))
        OR clinic_id = ${req.user!.clinicId}
        OR attending_doctor_id = ${req.user!.userId}
      )
    RETURNING *
  `;
  if (!patient) { res.status(404).json({ error: 'Patient not found' }); return; }

  auditFromReq(req, 'patient.update', 'patient', req.params.id, {
    fields: Object.keys(d).filter(k => d[k] != null),
  });
  const given = await autoAssignBed(String(patient.id), req.user!.userId).catch(e => { console.error('[auto bed]', e); return null; });
  res.json(mapPatient({ ...(patient as Record<string, unknown>), ...(given ?? {}) }));
});

// ─── Delete patient ───────────────────────────────────────────────────────────

router.delete('/:id', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const jwtClinicId = req.user!.clinicId;
  // Soft delete, matched with the same scope as reads. Previously a patient
  // visible through attending_doctor_id could not be deleted, yet the endpoint
  // still answered ok, so it silently reappeared on the next sync.
  const rows = await sql`
    UPDATE patients SET deleted_at = NOW(), updated_at = NOW()
    WHERE id = ${req.params.id}
      AND deleted_at IS NULL
      AND (
        clinic_id IN (SELECT visible_clinics(${userId}::int))
        OR clinic_id = ${jwtClinicId}
        OR attending_doctor_id = ${userId}
      )
    RETURNING id
  `;
  if (rows.length) auditFromReq(req, 'patient.delete', 'patient', req.params.id);
  // Idempotent: deleting an already-deleted patient is still a success.
  res.json({ ok: true, deleted: rows.length > 0 });
});

export default router;
