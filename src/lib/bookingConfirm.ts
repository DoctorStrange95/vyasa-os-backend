import { randomBytes } from 'crypto';
import sql from '../db';
import { callUrl, newCallRoom } from './calls';
import { linkBookingPatient, registeredRecord } from './portalLink';

/**
 * What happens when a booking is confirmed — by the doctor or their staff in
 * Booking Requests, or by a doctor accepting a nearby patient's request:
 * the OPD appointment, the clinic's patient record for app bookings (created
 * with an MRN the first time) and the confirmation to the patient.
 */
export async function onBookingConfirmed(booking: Record<string, any>, userId: number): Promise<void> {
  // A phone / video consult gets its private call room inside Vyasa (no phone numbers shared) —
  // when the patient has a Vyasa account to join it with. Without one: a phone call / meeting link as before.
  if ((booking.consultation_type === 'video' || booking.consultation_type === 'phone') && !booking.call_room && booking.account_id) {
    const room = newCallRoom();
    const [r] = await sql`UPDATE booking_requests SET call_room = COALESCE(call_room, ${room}) WHERE id = ${booking.id} RETURNING call_room`;
    booking.call_room = r?.call_room ?? room;
  }
  let joinLink = (booking.meeting_link as string | null) ?? '';
  // Confirming the same booking again must not add a second appointment.
  const [already] = await sql`
    SELECT id FROM appointments WHERE id = ${(booking.appointment_id as string | null) ?? ''} OR id LIKE ${`BOOK-${booking.id}-%`} LIMIT 1`;
  if (already) {
    await sql`UPDATE appointments SET status = 'scheduled' WHERE id = ${already.id} AND status IN ('cancelled')`;
    await sql`UPDATE booking_requests SET appointment_id = ${already.id} WHERE id = ${booking.id} AND appointment_id IS NULL`;
    return;
  }
  const aptId = `BOOK-${booking.id}-${Date.now()}`;
  let payFirstAmount: number | null = null;
  const [existingClinic] = await sql`SELECT id FROM clinics WHERE owner_id = ${userId} LIMIT 1`;
  const aptClinicId = (booking.clinic_id as string | null) ?? existingClinic?.id ?? null;

  if (aptClinicId) {
    // Use today's date if preferred_date is in the past or missing
    const today = new Date().toISOString().slice(0, 10);
    const rawDate = (booking.preferred_date as string | null) ?? today;
    const aptDate = rawDate < today ? today : rawDate;

    // Await the INSERT so refreshAppointments() on the frontend sees it immediately
    // If the booking is video type, pull the doctor's personal meet link
    const consultType = (booking.consultation_type as string | null) ?? 'offline';
    let meetLink = (booking.meeting_link as string | null) ?? '';
    if (consultType === 'video' && !meetLink) {
      // The doctor's own meeting link, else the video call inside Vyasa (or, for a patient
      // without a Vyasa account, a meeting room that needs no account).
      const [docRow] = await sql`SELECT video_meet_link FROM users WHERE id = ${(booking.doctor_id as number | null) ?? userId}`;
      meetLink = ((docRow?.video_meet_link as string) || '').trim()
        || (booking.call_room ? callUrl(String(booking.call_room)) : `https://meet.jit.si/Vyasa-${randomBytes(6).toString('hex')}`);
      await sql`UPDATE booking_requests SET meeting_link = ${meetLink} WHERE id = ${booking.id}`;
    }
    joinLink = meetLink;

    // Booked from a patient account: tie it to the clinic's record for that
    // person (created with an MRN on first visit), so the queue, the
    // prescription and the patient's own app all point at one record.
    const linked = await linkBookingPatient(booking, aptClinicId).catch(e => { console.error('[booking→patient link]', e); return null; });
    // Booked without an account (the public page, or the front desk for someone): the clinic's
    // own record of this person if it has one (same mobile and name), so the booking, its
    // complaint and the consultation sit with their history instead of a second record.
    const recordId = linked ?? (booking.account_id ? null
      : await registeredRecord(aptClinicId, String(booking.patient_name ?? ''), (booking.patient_phone as string | null) ?? null, true)
          .catch(e => { console.error('[booking→registered record]', e); return null; }));
    // Phone / video: the doctor's tele-consult fee (else their usual fee), asked for after the call.
    let fee = 0;
    if (consultType === 'phone' || consultType === 'video') {
      const [d] = await sql`SELECT COALESCE(tele_fee, consultation_fee, 0)::int AS fee FROM users WHERE id = ${(booking.doctor_id as number | null) ?? userId}`;
      fee = Number(d?.fee) || 0;
    }
    // Doctor asks for payment first: once confirmed, the patient pays before the visit —
    // the whole phone / video fee, or the advance for a clinic visit. Only for bookings
    // from a patient account (that's where they see the payment and tap "I've paid").
    let payFirst: number | null = null;
    if (booking.account_id && recordId) {
      const [d] = await sql`
        SELECT advance_payment, advance_amount, upi_id, payment_qr_url FROM users WHERE id = ${(booking.doctor_id as number | null) ?? userId}`;
      if (d?.advance_payment === true && (d.upi_id || d.payment_qr_url)) {
        const amt = consultType === 'phone' || consultType === 'video' ? (fee || Number(d.advance_amount) || 0) : (Number(d.advance_amount) || 0);
        if (amt > 0) payFirst = amt;
      }
    }
    await sql`
      INSERT INTO appointments (id, clinic_id, patient_id, patient_name, patient_age, patient_gender, doctor_id,
        date, time, reason, status, consultation_type, google_meet_link, consultation_fee, pay_first_amount, payment_status)
      VALUES (
        ${aptId}, ${aptClinicId}, ${recordId}, ${booking.patient_name as string},
        ${booking.patient_age ? Number(booking.patient_age) : null},
        ${(booking.patient_gender as string | null) ?? 'M'},
        ${(booking.doctor_id as number | null) ?? userId},
        ${aptDate},
        ${(booking.preferred_time as string | null) ?? '09:00'},
        ${(booking.reason as string | null) ?? 'OPD Appointment'},
        'scheduled',
        ${consultType},
        ${meetLink},
        ${fee},
        ${payFirst},
        ${payFirst ? 'requested' : null}
      )
      ON CONFLICT DO NOTHING
    `.catch((e) => console.error('[booking→appointment]', e));
    payFirstAmount = payFirst;
    await sql`UPDATE booking_requests SET appointment_id = ${aptId} WHERE id = ${booking.id}`.catch(() => {});
  }

  try {
    const [doc] = await sql`
      SELECT u.name, u.consultation_fee, c.name AS clinic_name, c.address AS clinic_address, c.phone AS clinic_phone
      FROM users u LEFT JOIN clinics c ON c.id = ${(booking.clinic_id as string | null) ?? '__none__'}
      WHERE u.id = ${userId}
    `;
    if (booking.patient_email) {
      const { bookingConfirmedPatientEmail, sendMail } = await import('./mailer');
      const mail = bookingConfirmedPatientEmail({
        patientName: booking.patient_name as string,
        doctorName: (doc?.name as string) ?? 'your doctor',
        date: booking.preferred_date as string,
        time: booking.preferred_time as string,
        clinicName: (doc?.clinic_name as string) || undefined,
        clinicAddress: (doc?.clinic_address as string) || undefined,
        clinicPhone: (doc?.clinic_phone as string) || undefined,
        fee: doc?.consultation_fee ? Number(doc.consultation_fee) : null,
        mode: (booking.consultation_type as string | null) ?? 'offline', meetLink: joinLink,
        payFirst: payFirstAmount,
      });
      sendMail(booking.patient_email as string, mail.subject, mail.html);
    }
    if (booking.patient_phone) {
      const { waBookingConfirmedPatient } = await import('./whatsapp');
      waBookingConfirmedPatient(booking.patient_phone as string, {
        doctorName: (doc?.name as string) ?? 'your doctor',
        date: booking.preferred_date as string,
        time: booking.preferred_time as string,
        clinicName: (doc?.clinic_name as string) || '',
      });
    }
  } catch (e) { console.error('[confirmation notify]', e); }
}
