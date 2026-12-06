import sql from '../db';
import { linkBookingPatient } from './portalLink';

/**
 * What happens when a booking is confirmed — by the doctor or their staff in
 * Booking Requests, or by a doctor accepting a nearby patient's request:
 * the OPD appointment, the clinic's patient record for app bookings (created
 * with an MRN the first time) and the confirmation to the patient.
 */
export async function onBookingConfirmed(booking: Record<string, any>, userId: number): Promise<void> {
  const aptId = `BOOK-${booking.id}-${Date.now()}`;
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
    let meetLink = '';
    if (consultType === 'video') {
      const [docRow] = await sql`SELECT video_meet_link FROM users WHERE id = ${(booking.doctor_id as number | null) ?? userId}`;
      meetLink = (docRow?.video_meet_link as string) ?? '';
    }

    // Booked from a patient account: tie it to the clinic's record for that
    // person (created with an MRN on first visit), so the queue, the
    // prescription and the patient's own app all point at one record.
    const recordId = await linkBookingPatient(booking, aptClinicId).catch(e => { console.error('[booking→patient link]', e); return null; });
    await sql`
      INSERT INTO appointments (id, clinic_id, patient_id, patient_name, patient_age, patient_gender, doctor_id,
        date, time, reason, status, consultation_type, google_meet_link)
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
        ${meetLink}
      )
      ON CONFLICT DO NOTHING
    `.catch((e) => console.error('[booking→appointment]', e));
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
