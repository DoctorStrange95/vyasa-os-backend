import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { maybeDecrypt } from '../lib/crypto';
import { onBookingConfirmed } from '../lib/bookingConfirm';
import { callPath, callUrl, newCallRoom } from '../lib/calls';
import { notifyUser } from '../lib/realtime';
import { sendPush } from '../lib/push';
import { addNotification } from '../lib/notify';

// Doctors' side of "ask nearby doctors": the open requests sent to me, and
// accepting one (the first doctor to accept gets the visit) or declining it.
// A clinic's front desk (reception, manager) sees the requests sent to its
// doctors and can accept for them — the doctor is often busy with a patient.
// The desk can't decline for a doctor.
// Until a doctor accepts, they see age, sex, the problem and the area only —
// never the patient's name or phone.
const router = Router();
router.use(requireAuth);

const DOCTOR_ROLES = ['doctor', 'clinic_admin'];
const WINDOWS: Record<string, string> = { now: 'Now', morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening', any: 'Any time' };

const DESK_ROLES = ['receptionist', 'clinic_manager'];

function doctorsOnly(req: Request, res: Response): boolean {
  if (DOCTOR_ROLES.includes(req.user!.role)) return true;
  res.status(403).json({ error: 'Only doctors can take these requests' });
  return false;
}

/** The clinic a front-desk person works at, or null (not desk staff, or no clinic). */
async function deskClinic(req: Request): Promise<string | null> {
  if (!DESK_ROLES.includes(req.user!.role)) return null;
  const [u] = await sql`SELECT clinic_id FROM users WHERE id = ${req.user!.userId} AND approval_status = 'approved'`;
  return (u?.clinic_id as string | null) || null;
}

router.get('/', async (req: Request, res: Response) => {
  const desk = await deskClinic(req).catch(() => null);
  if (desk) {
    // The front desk: requests sent to this clinic's doctors, one card each, with the doctors it went to.
    try {
      const rows = await sql`
        SELECT cr.id, cr.patient_age, cr.patient_sex, cr.specialty, cr.complaint, cr.pref_date, cr.time_window, cr.city, cr.pincode, cr.mode,
               cr.expires_at, cr.created_at, t.doctor_id, t.distance_km, COALESCE(NULLIF(p.doctor_name, ''), u.name) AS doctor_name
        FROM care_request_targets t
        JOIN care_requests cr ON cr.id = t.request_id
        JOIN users u ON u.id = t.doctor_id
        LEFT JOIN pad_settings p ON p.user_id = u.id
        WHERE NOT t.declined AND cr.status = 'open' AND cr.expires_at > NOW()
          AND ${desk} IN (SELECT doctor_clinics(t.doctor_id))
        ORDER BY cr.created_at DESC, t.distance_km ASC NULLS LAST LIMIT 100`;
      const [clinic] = await sql`SELECT id, name FROM clinics WHERE id = ${desk}`;
      const byId = new Map<number, Record<string, any>>();
      for (const r of rows) {
        const id = Number(r.id);
        const doc = { id: Number(r.doctor_id), name: String(r.doctor_name ?? '') };
        const had = byId.get(id);
        if (had) { had.doctors.push(doc); continue; }
        byId.set(id, {
          id, mode: r.mode ?? 'clinic', age: r.patient_age ?? null, sex: r.patient_sex ?? '', specialty: r.specialty ?? '', complaint: r.complaint ?? '',
          date: r.pref_date, window: r.time_window, windowLabel: WINDOWS[r.time_window as string] ?? 'Any time',
          distanceKm: r.distance_km == null ? null : Number(r.distance_km), area: r.city || r.pincode || '',
          clinicId: desk, clinicName: clinic?.name ?? '', expiresAt: r.expires_at, createdAt: r.created_at, doctors: [doc],
        });
      }
      res.json({ requests: [...byId.values()].slice(0, 50), clinics: clinic ? [{ id: clinic.id, name: clinic.name }] : [], desk: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
    return;
  }
  if (!doctorsOnly(req, res)) return;
  const me = req.user!.userId;
  try {
    const rows = await sql`
      SELECT cr.id, cr.patient_age, cr.patient_sex, cr.specialty, cr.complaint, cr.pref_date, cr.time_window, cr.city, cr.pincode, cr.mode,
             cr.expires_at, cr.created_at, t.clinic_id, t.distance_km, c.name AS clinic_name
      FROM care_request_targets t
      JOIN care_requests cr ON cr.id = t.request_id
      LEFT JOIN clinics c ON c.id = t.clinic_id
      WHERE t.doctor_id = ${me} AND NOT t.declined AND cr.status = 'open' AND cr.expires_at > NOW()
      ORDER BY cr.created_at DESC LIMIT 50`;
    const clinics = await sql`SELECT id, name FROM clinics WHERE id IN (SELECT doctor_clinics(${me}::int)) ORDER BY name`;
    // Shown on the doctor's screen now — the patient sees "seen by N doctors".
    const ids = rows.map(r => Number(r.id));
    if (ids.length) await sql`UPDATE care_request_targets SET seen_at = NOW() WHERE doctor_id = ${me} AND request_id = ANY(${ids}::bigint[]) AND seen_at IS NULL`;
    res.json({
      requests: rows.map(r => ({
        id: Number(r.id), mode: r.mode ?? 'clinic', age: r.patient_age ?? null, sex: r.patient_sex ?? '', specialty: r.specialty ?? '', complaint: r.complaint ?? '',
        date: r.pref_date, window: r.time_window, windowLabel: WINDOWS[r.time_window as string] ?? 'Any time',
        distanceKm: r.distance_km == null ? null : Number(r.distance_km), area: r.city || r.pincode || '',
        clinicId: r.clinic_id ?? null, clinicName: r.clinic_name ?? '', expiresAt: r.expires_at, createdAt: r.created_at,
      })),
      clinics: clinics.map(c => ({ id: c.id, name: c.name })),
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/accept', async (req: Request, res: Response) => {
  // The front desk accepts for one of its doctors; a doctor accepts for themself.
  const desk = await deskClinic(req).catch(() => null);
  if (!desk && !doctorsOnly(req, res)) return;
  const actor = req.user!.userId;
  const me = desk ? Number(req.body?.doctorId) : actor; // the doctor who will see the patient
  const id = Number(req.params.id);
  const clinicId = desk ?? (typeof req.body?.clinicId === 'string' ? req.body.clinicId.trim() : '');
  const time = typeof req.body?.time === 'string' ? req.body.time.trim() : '';
  if (desk && !Number.isInteger(me)) { res.status(400).json({ error: 'Choose the doctor' }); return; }
  if (!/^\d{2}:\d{2}$/.test(time)) { res.status(400).json({ error: desk ? 'Choose the time the doctor will see the patient' : 'Choose the time you will see the patient' }); return; }
  try {
    const [target] = desk
      ? await sql`SELECT 1 AS ok FROM care_request_targets WHERE request_id = ${id} AND doctor_id = ${me} AND NOT declined AND ${desk} IN (SELECT doctor_clinics(${me}::int))`
      : await sql`SELECT 1 AS ok FROM care_request_targets WHERE request_id = ${id} AND doctor_id = ${me} AND NOT declined`;
    if (!target) { res.status(404).json({ error: desk ? 'This request was not sent to that doctor' : 'This request was not sent to you' }); return; }
    const [crMode] = await sql`SELECT mode FROM care_requests WHERE id = ${id}`;
    const mode = (crMode?.mode as string) ?? 'clinic';
    const remote = mode === 'phone' || mode === 'video';
    // A clinic visit needs one of the doctor's clinics; a phone / video consult is
    // filed under the doctor's clinic the request reached them through.
    let useClinic = clinicId;
    const [okClinic] = await sql`SELECT id FROM clinics WHERE id = ${clinicId} AND id IN (SELECT doctor_clinics(${me}::int))`;
    if (!okClinic) {
      if (!remote) { res.status(400).json({ error: 'Choose one of your clinics' }); return; }
      const [t] = await sql`
        SELECT COALESCE(t.clinic_id, (SELECT dc FROM doctor_clinics(${me}::int) dc LIMIT 1)) AS clinic_id
        FROM care_request_targets t WHERE t.request_id = ${id} AND t.doctor_id = ${me}`;
      useClinic = (t?.clinic_id as string) ?? '';
      if (!useClinic) { res.status(400).json({ error: 'Add a clinic in Settings first' }); return; }
    }
    // Phone / video: a private call room inside Vyasa. Video uses the doctor's own meeting link if they set one.
    const callRoom = remote ? newCallRoom() : null;
    let meetingLink: string | null = null;
    if (mode === 'video') {
      const [doc] = await sql`SELECT video_meet_link FROM users WHERE id = ${me}`;
      meetingLink = ((doc?.video_meet_link as string) || '').trim() || callUrl(callRoom!);
    }

    // Only one doctor can win: the request flips from open exactly once.
    const [cr] = await sql`
      UPDATE care_requests SET status = 'accepted', accepted_by = ${me}, accepted_clinic_id = ${useClinic}, accepted_time = ${time}, meeting_link = ${meetingLink}
      WHERE id = ${id} AND status = 'open' AND expires_at > NOW()
      RETURNING *`;
    if (!cr) { res.status(409).json({ error: 'Another doctor has already accepted this patient, or the request was withdrawn.' }); return; }

    const [acct] = await sql`SELECT email, phone FROM users WHERE id = ${cr.account_id}`;
    const [profile] = cr.profile_id ? await sql`SELECT phone FROM patient_profiles WHERE id = ${cr.profile_id}` : [];
    const phone = (profile ? maybeDecrypt(profile.phone as string | null) : null) || (acct?.phone as string | null) || '';
    const [booking] = await sql`
      INSERT INTO booking_requests (doctor_id, clinic_id, patient_name, patient_phone, patient_email, patient_age, patient_gender,
                                    reason, preferred_date, preferred_time, status, notes, confirmed_at, confirmed_by, account_id, profile_id,
                                    consultation_type, meeting_link, call_room)
      VALUES (${me}, ${useClinic}, ${cr.patient_name}, ${phone.replace(/\D/g, '').slice(-10)}, ${acct?.email ?? ''}, ${cr.patient_age},
              ${cr.patient_sex ?? 'M'}, ${cr.complaint}, ${cr.pref_date}, ${time}, 'confirmed',
              ${mode === 'phone' ? 'Phone consultation' : mode === 'video' ? 'Video consultation' : 'From a request to nearby doctors'},
              NOW(), ${actor}, ${cr.account_id}, ${cr.profile_id}, ${remote ? mode : 'offline'}, ${meetingLink}, ${callRoom})
      RETURNING *`;
    await sql`UPDATE care_requests SET booking_id = ${booking.id} WHERE id = ${id}`;
    const others = await sql`SELECT doctor_id FROM care_request_targets WHERE request_id = ${id} AND doctor_id <> ${me}`;
    for (const t of others) notifyUser(Number(t.doctor_id), 'care_request_closed', { id });
    // The linked request (clinic visit ↔ video/phone) closes: the patient has a doctor.
    if (cr.pair_id) {
      const [closed] = await sql`
        UPDATE care_requests SET status = 'cancelled', closed_note = 'pair_accepted'
        WHERE id = ${cr.pair_id} AND status = 'open' RETURNING id`;
      if (closed) {
        const pairTargets = await sql`SELECT doctor_id FROM care_request_targets WHERE request_id = ${closed.id} AND doctor_id <> ${me}`;
        for (const t of pairTargets) notifyUser(Number(t.doctor_id), 'care_request_closed', { id: Number(closed.id) });
      }
    }
    // Same as confirming any booking: OPD appointment, patient record with MRN, email to the patient.
    await onBookingConfirmed(booking, me);
    // And on the patient's phone, even with Vyasa closed (no names on a lock screen).
    void sendPush(Number(cr.account_id), { title: 'A doctor accepted your request', body: 'Tap to see the doctor and the time', link: `/patient/ask?watch=${id}`, tag: `care:${id}` });
    // The doctor's own screen, when the desk accepted for them.
    if (desk) {
      notifyUser(me, 'care_request_closed', { id });
      await addNotification(me, {
        type: 'care_desk_booked', title: `Your front desk booked a patient for you — ${cr.patient_name}`,
        message: `${mode === 'phone' ? 'Phone call' : mode === 'video' ? 'Video call' : 'Clinic visit'} · ${cr.pref_date} at ${time}`,
        entityType: 'booking', entityId: String(booking.id), link: '/app/bookings',
      });
    }
    res.json({ ok: true, bookingId: Number(booking.id), patientName: cr.patient_name, patientPhone: phone, date: cr.pref_date, time, mode, meetingLink, callLink: callRoom ? callPath(callRoom) : null });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/decline', async (req: Request, res: Response) => {
  if (!doctorsOnly(req, res)) return;
  try {
    await sql`UPDATE care_request_targets SET declined = true WHERE request_id = ${Number(req.params.id)} AND doctor_id = ${req.user!.userId}`;
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

export default router;
