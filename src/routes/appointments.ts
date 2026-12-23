import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { nextToken } from '../lib/mrn';
import { maybeDecrypt } from '../lib/crypto';
import { notifyUser } from '../lib/realtime';

const router = Router();
router.use(requireAuth);

export function istDateStr(offsetDays = 0): string {
  const d = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}


/** The OPD queue lives on the appointment: arrived (checked-in, token) → with the doctor → done. */
export const QUEUE_STATUSES = ['scheduled', 'confirmed', 'checked-in', 'in-consult', 'completed', 'no-show', 'cancelled'];

function toApi(r: Record<string, any>) {
  return ({
    id: r.id,
    patientId: r.patient_id,
    patientName: r.patient_name,
    patientAge: r.patient_age,
    patientGender: r.patient_gender ?? 'M',
    clinicId: r.clinic_id,
    clinicName: r.clinic_name ?? null,
    doctorId: r.doctor_id,
    doctorName: r.doctor_name,
    date: r.date,
    time: r.time,
    reason: r.reason,
    status: r.status,
    notes: r.notes,
    consultationFee: r.consultation_fee,
    amountPaid: r.amount_paid,
    paymentMode: r.payment_mode,
    token: r.token,
    createdAt: r.created_at,
    consultationType: r.consultation_type ?? 'offline',
    googleMeetLink: r.google_meet_link ?? '',
    durationMins: r.duration_mins ?? 30,
    mrn: r.patient_mrn ?? '',
    // The patient's phone from their record, so Call / WhatsApp work from the schedule and OPD.
    patientPhone: maybeDecrypt(r.patient_phone_enc as string | null) ?? undefined,
    paymentStatus: r.payment_status ?? null,
    payFirstAmount: r.pay_first_amount == null ? null : Number(r.pay_first_amount),
    paymentRef: r.payment_ref ?? '',
    checkedInAt: r.checked_in_at ?? null,
    startedAt: r.started_at ?? null,
    completedAt: r.completed_at ?? null,
    // Booked through Vyasa (a booking request): its number, and the call inside Vyasa for phone / video.
    bookingId: r.booking_id == null ? null : Number(r.booking_id),
    viaVyasaApp: !!r.via_app,
    callRoom: (r.call_room as string | null) ?? null,
    callSecs: Number(r.call_secs) || 0,
    callLive: !!r.call_live,
  });
}

router.get('/', async (req: Request, res: Response) => {
  const { date, from, to } = req.query;
  const userId = req.user!.userId;
  const clinicId = req.user!.clinicId;

  // Return appointments for ALL clinics this doctor owns, or where they're the doctor
  let rows;
  if (date) {
    rows = await sql`
      SELECT a.*, cl.name AS clinic_name, p.mrn AS patient_mrn, p.phone AS patient_phone_enc, vb.booking_id, vb.call_room, vb.call_secs, vb.call_live, vb.via_app FROM appointments a
      LEFT JOIN clinics cl ON cl.id = a.clinic_id
      LEFT JOIN patients p ON p.id = a.patient_id
      -- Booked through Vyasa: the booking it came from, and its call inside Vyasa (phone / video).
      LEFT JOIN LATERAL (
        SELECT b.id AS booking_id, b.call_room, b.call_secs, (b.account_id IS NOT NULL) AS via_app,
               (b.call_live_at IS NOT NULL AND b.call_live_at > NOW() - INTERVAL '3 hours' AND (b.call_ended_at IS NULL OR b.call_ended_at < b.call_live_at)) AS call_live
        FROM booking_requests b WHERE b.appointment_id = a.id ORDER BY b.id DESC LIMIT 1
      ) vb ON TRUE
      WHERE (a.doctor_id = ${userId} OR a.clinic_id IN (SELECT visible_clinics(${userId}::int)) OR a.clinic_id = ${clinicId})
        AND a.date = ${date as string} ORDER BY a.time`;
  } else if (from && to) {
    rows = await sql`
      SELECT a.*, cl.name AS clinic_name, p.mrn AS patient_mrn, p.phone AS patient_phone_enc, vb.booking_id, vb.call_room, vb.call_secs, vb.call_live, vb.via_app FROM appointments a
      LEFT JOIN clinics cl ON cl.id = a.clinic_id
      LEFT JOIN patients p ON p.id = a.patient_id
      -- Booked through Vyasa: the booking it came from, and its call inside Vyasa (phone / video).
      LEFT JOIN LATERAL (
        SELECT b.id AS booking_id, b.call_room, b.call_secs, (b.account_id IS NOT NULL) AS via_app,
               (b.call_live_at IS NOT NULL AND b.call_live_at > NOW() - INTERVAL '3 hours' AND (b.call_ended_at IS NULL OR b.call_ended_at < b.call_live_at)) AS call_live
        FROM booking_requests b WHERE b.appointment_id = a.id ORDER BY b.id DESC LIMIT 1
      ) vb ON TRUE
      WHERE (a.doctor_id = ${userId} OR a.clinic_id IN (SELECT visible_clinics(${userId}::int)) OR a.clinic_id = ${clinicId})
        AND a.date >= ${from as string} AND a.date <= ${to as string} ORDER BY a.date, a.time`;
  } else {
    const today = istDateStr(0);
    const future = istDateStr(30);
    rows = await sql`
      SELECT a.*, cl.name AS clinic_name, p.mrn AS patient_mrn, p.phone AS patient_phone_enc, vb.booking_id, vb.call_room, vb.call_secs, vb.call_live, vb.via_app FROM appointments a
      LEFT JOIN clinics cl ON cl.id = a.clinic_id
      LEFT JOIN patients p ON p.id = a.patient_id
      -- Booked through Vyasa: the booking it came from, and its call inside Vyasa (phone / video).
      LEFT JOIN LATERAL (
        SELECT b.id AS booking_id, b.call_room, b.call_secs, (b.account_id IS NOT NULL) AS via_app,
               (b.call_live_at IS NOT NULL AND b.call_live_at > NOW() - INTERVAL '3 hours' AND (b.call_ended_at IS NULL OR b.call_ended_at < b.call_live_at)) AS call_live
        FROM booking_requests b WHERE b.appointment_id = a.id ORDER BY b.id DESC LIMIT 1
      ) vb ON TRUE
      WHERE (a.doctor_id = ${userId} OR a.clinic_id IN (SELECT visible_clinics(${userId}::int)) OR a.clinic_id = ${clinicId})
        AND a.date >= ${today} AND a.date <= ${future} ORDER BY a.date, a.time`;
  }

  res.json(rows.map(toApi));
});

router.post('/', async (req: Request, res: Response) => {
  const d = req.body;
  const userId = req.user!.userId;
  // The clinic chosen at registration, if it's one this user works at (it used
  // to be ignored, so a branch's patients landed in the main clinic).
  let clinicId = req.user!.clinicId;
  if (typeof d.clinicId === 'string' && d.clinicId && d.clinicId !== clinicId) {
    const [ok] = await sql`SELECT 1 AS ok WHERE ${d.clinicId} IN (SELECT visible_clinics(${userId}::int))`;
    if (ok) clinicId = d.clinicId;
  }
  // The doctor the patient will see (reception registers for a doctor).
  const doctorId = Number.isInteger(Number(d.doctorId)) && Number(d.doctorId) > 0 ? Number(d.doctorId) : userId;
  const status = QUEUE_STATUSES.includes(d.status) ? d.status : 'scheduled';
  // Tokens come from the server, so two desks never hand out the same number.
  const here = status === 'checked-in' || status === 'in-consult';
  const token = here ? await nextToken(clinicId, d.date) : null;

  const [row] = await sql`
    INSERT INTO appointments (id, clinic_id, patient_id, patient_name, patient_age, patient_gender, doctor_id, doctor_name,
      date, time, reason, status, notes, consultation_fee, amount_paid, payment_mode, token,
      consultation_type, google_meet_link, google_calendar_event_id, duration_mins)
    VALUES (
      ${d.id}, ${clinicId}, ${d.patientId ?? null}, ${d.patientName}, ${d.patientAge ?? null},
      ${d.patientGender ?? 'M'},
      ${doctorId}, ${d.doctorName ?? null},
      ${d.date}, ${d.time}, ${d.reason ?? ''}, ${status},
      ${d.notes ?? null}, ${d.consultationFee ?? 0}, ${d.amountPaid ?? 0},
      ${d.paymentMode ?? null}, ${token},
      ${d.consultationType ?? 'offline'},
      ${d.googleMeetLink ?? ''},
      ${d.googleCalendarEventId ?? ''},
      ${d.durationMins ?? 30}
    )
    ON CONFLICT (id) DO UPDATE SET
      status = EXCLUDED.status, notes = EXCLUDED.notes,
      amount_paid = EXCLUDED.amount_paid, payment_mode = EXCLUDED.payment_mode,
      patient_id = EXCLUDED.patient_id, reason = EXCLUDED.reason,
      consultation_fee = EXCLUDED.consultation_fee, token = COALESCE(appointments.token, EXCLUDED.token),
      consultation_type = EXCLUDED.consultation_type,
      google_meet_link = EXCLUDED.google_meet_link
    RETURNING *
  `;
  if (here) await sql`UPDATE appointments SET checked_in_at = COALESCE(checked_in_at, NOW()) WHERE id = ${row.id}`;
  const [full] = await sql`SELECT a.*, cl.name AS clinic_name, p.mrn AS patient_mrn, p.phone AS patient_phone_enc, vb.booking_id, vb.call_room, vb.call_secs, vb.call_live, vb.via_app FROM appointments a
    LEFT JOIN clinics cl ON cl.id = a.clinic_id LEFT JOIN patients p ON p.id = a.patient_id
      -- Booked through Vyasa: the booking it came from, and its call inside Vyasa (phone / video).
      LEFT JOIN LATERAL (
        SELECT b.id AS booking_id, b.call_room, b.call_secs, (b.account_id IS NOT NULL) AS via_app,
               (b.call_live_at IS NOT NULL AND b.call_live_at > NOW() - INTERVAL '3 hours' AND (b.call_ended_at IS NULL OR b.call_ended_at < b.call_live_at)) AS call_live
        FROM booking_requests b WHERE b.appointment_id = a.id ORDER BY b.id DESC LIMIT 1
      ) vb ON TRUE WHERE a.id = ${row.id}`;
  res.status(201).json(toApi(full ?? row));
});

router.patch('/:id', async (req: Request, res: Response) => {
  const d = req.body;
  const userId = req.user!.userId;
  if (d.status !== undefined && !QUEUE_STATUSES.includes(d.status)) { res.status(400).json({ error: 'Unknown status' }); return; }
  // Allow update if: doctor owns the clinic, is the assigned doctor, or it's their primary clinic
  const [row] = await sql`
    UPDATE appointments SET
      status = COALESCE(${d.status ?? null}, status),
      amount_paid = COALESCE(${d.amountPaid ?? null}, amount_paid),
      payment_mode = COALESCE(${d.paymentMode ?? null}, payment_mode),
      notes = COALESCE(${d.notes ?? null}, notes),
      patient_id = COALESCE(${d.patientId ?? null}, patient_id)
    WHERE id = ${req.params.id}
      AND (
        doctor_id = ${userId}
        OR clinic_id IN (SELECT visible_clinics(${userId}::int))
        OR clinic_id = ${req.user!.clinicId}
      )
    RETURNING *
  `;
  if (!row) { res.status(404).json({ error: 'Appointment not found' }); return; }
  // Arrived or gone in: a token (if none yet) and the times, for every device.
  if (d.status === 'checked-in' || d.status === 'in-consult') {
    if (row.token == null) await sql`UPDATE appointments SET token = ${await nextToken(row.clinic_id, row.date)} WHERE id = ${row.id} AND token IS NULL`;
    await sql`UPDATE appointments SET checked_in_at = COALESCE(checked_in_at, NOW()) WHERE id = ${row.id}`;
  }
  if (d.status === 'in-consult') await sql`UPDATE appointments SET started_at = NOW() WHERE id = ${row.id}`;
  if (d.status === 'completed') await sql`UPDATE appointments SET completed_at = NOW() WHERE id = ${row.id}`;
  if (d.status === 'scheduled') await sql`UPDATE appointments SET started_at = NULL, completed_at = NULL, checked_in_at = NULL WHERE id = ${row.id}`;
  const [full] = await sql`SELECT a.*, cl.name AS clinic_name, p.mrn AS patient_mrn, p.phone AS patient_phone_enc, vb.booking_id, vb.call_room, vb.call_secs, vb.call_live, vb.via_app FROM appointments a
    LEFT JOIN clinics cl ON cl.id = a.clinic_id LEFT JOIN patients p ON p.id = a.patient_id
      -- Booked through Vyasa: the booking it came from, and its call inside Vyasa (phone / video).
      LEFT JOIN LATERAL (
        SELECT b.id AS booking_id, b.call_room, b.call_secs, (b.account_id IS NOT NULL) AS via_app,
               (b.call_live_at IS NOT NULL AND b.call_live_at > NOW() - INTERVAL '3 hours' AND (b.call_ended_at IS NULL OR b.call_ended_at < b.call_live_at)) AS call_live
        FROM booking_requests b WHERE b.appointment_id = a.id ORDER BY b.id DESC LIMIT 1
      ) vb ON TRUE WHERE a.id = ${row.id}`;
  res.json(toApi(full ?? row));
});

// The doctor confirms the patient's payment (or waives it): the prescription
// is released to the patient's app and they're told.
router.post('/:id/payment', async (req: Request, res: Response) => {
  const { userId, clinicId } = req.user!;
  const action = req.body?.action === 'waive' ? 'waived' : 'received';
  const [a] = await sql`
    UPDATE appointments SET payment_status = ${action}, payment_received_at = NOW(),
      amount_paid = CASE WHEN ${action} = 'received' THEN GREATEST(COALESCE(amount_paid, 0), COALESCE(consultation_fee, 0), COALESCE(pay_first_amount, 0)) ELSE amount_paid END
    WHERE id = ${req.params.id}
      AND (doctor_id = ${userId} OR clinic_id IN (SELECT visible_clinics(${userId}::int)) OR clinic_id = ${clinicId})
    RETURNING *`;
  if (!a) { res.status(404).json({ error: 'Appointment not found' }); return; }
  await sql`UPDATE visits SET held_for_payment = false WHERE appointment_id = ${a.id}`;
  try {
    const [acct] = await sql`
      SELECT u.id, u.email, u.name FROM patient_links pl JOIN users u ON u.id = pl.account_id WHERE pl.patient_id = ${a.patient_id} LIMIT 1`;
    if (acct?.email) {
      const { prescriptionReleasedEmail, sendMail } = await import('../lib/mailer');
      const m = prescriptionReleasedEmail({ patientName: acct.name as string, doctorName: (a.doctor_name as string) || req.user!.name });
      sendMail(acct.email as string, m.subject, m.html);
    }
  } catch (e) { console.error('[payment received notify]', e); }
  const [full] = await sql`SELECT a.*, cl.name AS clinic_name, p.mrn AS patient_mrn, p.phone AS patient_phone_enc, vb.booking_id, vb.call_room, vb.call_secs, vb.call_live, vb.via_app FROM appointments a
    LEFT JOIN clinics cl ON cl.id = a.clinic_id LEFT JOIN patients p ON p.id = a.patient_id
      -- Booked through Vyasa: the booking it came from, and its call inside Vyasa (phone / video).
      LEFT JOIN LATERAL (
        SELECT b.id AS booking_id, b.call_room, b.call_secs, (b.account_id IS NOT NULL) AS via_app,
               (b.call_live_at IS NOT NULL AND b.call_live_at > NOW() - INTERVAL '3 hours' AND (b.call_ended_at IS NULL OR b.call_ended_at < b.call_live_at)) AS call_live
        FROM booking_requests b WHERE b.appointment_id = a.id ORDER BY b.id DESC LIMIT 1
      ) vb ON TRUE WHERE a.id = ${a.id}`;
  res.json(toApi(full ?? a));
});

router.delete('/:id', async (req: Request, res: Response) => {
  await sql`DELETE FROM appointments WHERE id = ${req.params.id} AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${req.user!.userId}::int)))`;
  res.json({ ok: true });
});

export default router;
