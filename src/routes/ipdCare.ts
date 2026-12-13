import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { notifyUser } from '../lib/realtime';
import { sendPush } from '../lib/push';

// In-patient care across the hospital's team.
// • Cross-consultation: any doctor (also mid-round) or the hospital admin asks a
//   specialist of the hospital to see an admitted patient. The specialist gives
//   an opinion; the patient stays under their consultant.
// • Transfer: the patient moves to another consultant, ward or bed — recorded
//   with who did it and why.
const router = Router();
router.use(requireAuth);

const STAFF = ['doctor', 'clinic_admin', 'clinic_manager', 'admin', 'nurse', 'receptionist', 'billing'];
// Moving a patient (consultant / ward / bed) is for doctors and the hospital's admin.
const CAN_TRANSFER = ['doctor', 'clinic_admin', 'clinic_manager', 'admin'];
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** The patient, if this person may see them (their clinic or the hospital's other branches). */
async function visiblePatient(req: Request, patientId: string) {
  const [p] = await sql`
    SELECT id, clinic_id, attending_doctor, attending_doctor_id, ward, bed, status FROM patients
    WHERE id = ${patientId} AND deleted_at IS NULL
      AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)))`;
  return p;
}
async function tell(userId: number, title: string, message: string, link: string) {
  await sql`INSERT INTO notifications (user_id, type, title, message, entity_type, link) VALUES (${userId}, 'team', ${title}, ${message}, 'ipd', ${link})`.catch(() => {});
  notifyUser(userId, 'notification', { type: 'team' });
  void sendPush(userId, { title, body: message.slice(0, 140), link, tag: `ipd:${link}` }).catch(() => {});
}

function consultToApi(r: Record<string, any>) {
  return {
    id: Number(r.id), patientId: r.patient_id, reason: r.reason, urgency: r.urgency, status: r.status, opinion: r.opinion ?? '',
    requestedBy: { id: Number(r.requested_by), name: r.requested_by_name ?? '' },
    specialist: { id: Number(r.specialist_id), name: r.specialist_name ?? '', specialty: r.specialist_specialty ?? '' },
    createdAt: r.created_at, seenAt: r.seen_at ?? null,
  };
}

/** Specialist opinions asked for, and transfers, for one patient. */
router.get('/:patientId', async (req: Request, res: Response) => {
  if (!STAFF.includes(req.user!.role)) return res.status(403).json({ error: 'For the care team' });
  const p = await visiblePatient(req, String(req.params.patientId));
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const consults = await sql`
    SELECT c.*, u.name AS specialist_name, u.specialty AS specialist_specialty FROM cross_consults c
    LEFT JOIN users u ON u.id = c.specialist_id WHERE c.patient_id = ${p.id} ORDER BY c.created_at DESC LIMIT 100`;
  const transfers = await sql`SELECT * FROM patient_transfers WHERE patient_id = ${p.id} ORDER BY at DESC LIMIT 100`;
  res.json({
    consults: consults.map(consultToApi),
    transfers: transfers.map(t => ({
      id: Number(t.id), at: t.at, by: t.by_name ?? '', reason: t.reason ?? '',
      from: { doctor: t.from_doctor ?? '', ward: t.from_ward ?? '', bed: t.from_bed ?? '' },
      to: { doctor: t.to_doctor ?? '', ward: t.to_ward ?? '', bed: t.to_bed ?? '' },
    })),
  });
});

/** Ask a specialist of the hospital to see this patient. */
router.post('/:patientId/consults', async (req: Request, res: Response) => {
  if (!STAFF.includes(req.user!.role) || ['nurse', 'receptionist', 'billing'].includes(req.user!.role)) {
    return res.status(403).json({ error: 'Doctors and the hospital admin can ask a specialist' });
  }
  const p = await visiblePatient(req, String(req.params.patientId));
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const specialistId = Number(req.body?.specialistId);
  const reason = str(req.body?.reason, 1000);
  const urgency = ['routine', 'urgent', 'emergency'].includes(req.body?.urgency) ? req.body.urgency : 'routine';
  if (reason.length < 3) return res.status(400).json({ error: 'Write what you want the specialist to look at' });
  if (specialistId === req.user!.userId) return res.status(400).json({ error: 'Choose another doctor' });
  // A doctor who works at this patient's hospital.
  const [doc] = await sql`
    SELECT id, name, specialty FROM users
    WHERE id = ${specialistId} AND role IN ('doctor', 'clinic_admin') AND approval_status = 'approved'
      AND ${p.clinic_id} IN (SELECT doctor_clinics(${specialistId}::int))`;
  if (!doc) return res.status(404).json({ error: 'Choose a doctor of this hospital' });
  const [row] = await sql`
    INSERT INTO cross_consults (patient_id, clinic_id, requested_by, requested_by_name, specialist_id, reason, urgency)
    VALUES (${p.id}, ${p.clinic_id}, ${req.user!.userId}, ${req.user!.name}, ${specialistId}, ${reason}, ${urgency})
    RETURNING *`;
  const [pt] = await sql`SELECT mrn FROM patients WHERE id = ${p.id}`;
  await tell(specialistId, `${urgency === 'routine' ? '' : `${urgency[0].toUpperCase()}${urgency.slice(1)}: `}please see a patient`,
    `${req.user!.name} asks your opinion on ${pt?.mrn ?? 'a patient'}${p.ward ? ` (${p.ward}${p.bed ? ` bed ${p.bed}` : ''})` : ''}: ${reason}`, `/app/patients/${p.id}`);
  res.status(201).json(consultToApi({ ...row, specialist_name: doc.name, specialist_specialty: doc.specialty }));
});

/** The specialist records their opinion (seen), or the asker cancels. */
router.patch('/consults/:id', async (req: Request, res: Response) => {
  const [c] = await sql`SELECT * FROM cross_consults WHERE id = ${Number(req.params.id)}`;
  if (!c) return res.status(404).json({ error: 'Not found' });
  const p = await visiblePatient(req, c.patient_id as string);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const action = req.body?.action;
  if (action === 'seen') {
    if (Number(c.specialist_id) !== req.user!.userId) return res.status(403).json({ error: 'Only the specialist asked can answer' });
    const opinion = str(req.body?.opinion, 4000);
    if (opinion.length < 3) return res.status(400).json({ error: 'Write your opinion' });
    const [row] = await sql`UPDATE cross_consults SET status = 'seen', opinion = ${opinion}, seen_at = NOW() WHERE id = ${c.id} RETURNING *`;
    const notifyIds = [...new Set([Number(c.requested_by), Number(p.attending_doctor_id) || 0].filter(x => x && x !== req.user!.userId))];
    for (const id of notifyIds) await tell(id, 'Specialist opinion given', `${req.user!.name}: ${opinion.slice(0, 160)}`, `/app/patients/${p.id}`);
    const [u] = await sql`SELECT name, specialty FROM users WHERE id = ${c.specialist_id}`;
    return res.json(consultToApi({ ...row, specialist_name: u?.name, specialist_specialty: u?.specialty }));
  }
  if (action === 'cancel') {
    const manager = ['clinic_manager', 'admin', 'clinic_admin'].includes(req.user!.role);
    if (Number(c.requested_by) !== req.user!.userId && !manager) return res.status(403).json({ error: 'Only who asked can cancel' });
    await sql`UPDATE cross_consults SET status = 'cancelled' WHERE id = ${c.id} AND status = 'requested'`;
    return res.json({ ok: true });
  }
  res.status(400).json({ error: 'Unknown action' });
});

/** Move the patient to another consultant, ward or bed. */
router.post('/:patientId/transfer', async (req: Request, res: Response) => {
  if (!CAN_TRANSFER.includes(req.user!.role)) return res.status(403).json({ error: 'Doctors and the hospital admin can transfer a patient' });
  const p = await visiblePatient(req, String(req.params.patientId));
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const b = req.body ?? {};
  const reason = str(b.reason, 500);
  if (reason.length < 3) return res.status(400).json({ error: 'Write why the patient is moving' });
  let doctor: { id: number; name: string } | null = null;
  if (b.doctorId) {
    const [d] = await sql`
      SELECT id, name FROM users WHERE id = ${Number(b.doctorId)} AND role IN ('doctor', 'clinic_admin') AND approval_status = 'approved'
        AND ${p.clinic_id} IN (SELECT doctor_clinics(${Number(b.doctorId)}::int))`;
    if (!d) return res.status(404).json({ error: 'Choose a doctor of this hospital' });
    doctor = { id: Number(d.id), name: String(d.name) };
  }
  const ward = b.ward !== undefined ? str(b.ward, 60) : (p.ward as string | null) ?? '';
  const bed = b.bed !== undefined ? str(b.bed, 40) : (p.bed as string | null) ?? '';
  if (!doctor && ward === (p.ward ?? '') && bed === (p.bed ?? '')) return res.status(400).json({ error: 'Choose a new consultant, ward or bed' });
  // The bed must be free (no other admitted patient in it).
  if (bed && bed !== p.bed) {
    const [taken] = await sql`SELECT 1 AS x FROM patients WHERE bed = ${bed} AND clinic_id = ${p.clinic_id} AND status IN ('IPD', 'Critical') AND id <> ${p.id} AND deleted_at IS NULL LIMIT 1`;
    if (taken) return res.status(409).json({ error: 'That bed is occupied' });
  }
  await sql`
    UPDATE patients SET ward = ${ward || null}, bed = ${bed || null},
      attending_doctor = ${doctor ? doctor.name : p.attending_doctor}, attending_doctor_id = ${doctor ? doctor.id : p.attending_doctor_id}
    WHERE id = ${p.id}`;
  await sql`
    INSERT INTO patient_transfers (patient_id, clinic_id, by_id, by_name, from_doctor, to_doctor, to_doctor_id, from_ward, to_ward, from_bed, to_bed, reason)
    VALUES (${p.id}, ${p.clinic_id}, ${req.user!.userId}, ${req.user!.name}, ${p.attending_doctor ?? ''}, ${doctor ? doctor.name : p.attending_doctor ?? ''},
            ${doctor ? doctor.id : p.attending_doctor_id ?? null}, ${p.ward ?? ''}, ${ward}, ${p.bed ?? ''}, ${bed}, ${reason})`;
  if (doctor && doctor.id !== req.user!.userId) {
    await tell(doctor.id, 'A patient is now under your care', `${req.user!.name} transferred a patient to you${ward ? ` (${ward}${bed ? ` bed ${bed}` : ''})` : ''}: ${reason}`, `/app/patients/${p.id}`);
  }
  res.json({ ok: true, attendingDoctor: doctor ? doctor.name : p.attending_doctor, attendingDoctorId: doctor ? doctor.id : p.attending_doctor_id, ward, bed });
});

export default router;
