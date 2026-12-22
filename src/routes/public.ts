import { maybeDecrypt } from '../lib/crypto';
import { readingsFor } from '../lib/readings';
import { fileLink } from '../lib/storage';
import { createHash } from 'crypto';
import { Router, Request, Response } from 'express';
import sql from '../db';
import { addNotification, notifyClinicDesk } from '../lib/notify';
import { photoUrl } from '../lib/doctorPhoto';
import { shrinkPhoto } from '../lib/shrinkPhoto';
import { cityOf, categoryOf, shopTowns } from '../lib/places';
import { sendMail, newBookingDoctorEmail, partnerApplicationNotification } from '../lib/mailer';
import { waNewBookingDoctor } from '../lib/whatsapp';

const router = Router();

// ─── Types mirrored from frontend ────────────────────────────────────────────
interface DaySchedule {
  day: number;       // 0=Sun…6=Sat
  open: boolean;
  sessions: { start: string; end: string }[];
  maxPatients: number;
}

// Generate HH:MM time slots between start and end at given interval (minutes)
function generateSlots(start: string, end: string, intervalMins = 15): string[] {
  const slots: string[] = [];
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  let cur = sh * 60 + sm;
  const endMin = eh * 60 + em;
  while (cur + intervalMins <= endMin) {
    const h = Math.floor(cur / 60).toString().padStart(2, '0');
    const m = (cur % 60).toString().padStart(2, '0');
    slots.push(`${h}:${m}`);
    cur += intervalMins;
  }
  return slots;
}

// IST = UTC+5:30. Server runs in UTC so all date/time ops need +330 min offset.
function istNow(): Date {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000);
}
function dateStr(offsetDays = 0): string {
  const d = istNow();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}
function istTimeStr(): string {
  return istNow().toISOString().slice(11, 16); // HH:MM in IST
}

// ─── GET /public/doctor/:slug ─────────────────────────────────────────────────
// ─── Doctor photos ───────────────────────────────────────────────────────────
// Many photos are stored in the database as data: URLs (up to a few MB each).
// Sending them inside every directory response made the list several MB and
// slow. Lists now carry a short, versioned link; the image comes from
// /public/doctor-photo/:id and can be cached by the browser for good.

const photoCache = new Map<string, { type: string; body: Buffer }>();

router.get('/doctor-photo/:id', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(404).end(); return; }
  // Photos are shown on www.vyasaa.com and app.vyasaa.com, so allow other sites to display them.
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  const v = String(req.query.v ?? '');
  const key = `${id}:${v}`;
  let hit = photoCache.get(key);
  if (!hit) {
    const [row] = await sql`
      SELECT profile_photo_url FROM users
      WHERE id = ${id} AND approval_status = 'approved' AND public_profile_enabled = true`;
    const m = /^data:(image\/(?:png|jpe?g|webp|gif));base64,(.+)$/s.exec((row?.profile_photo_url as string | undefined) ?? '');
    if (!m) { res.status(404).end(); return; }
    // Photos saved before the app shrank them are full phone photos; send a card-sized copy.
    hit = shrinkPhoto({ type: m[1], body: Buffer.from(m[2], 'base64') });
    if (photoCache.size >= 100) photoCache.delete(photoCache.keys().next().value as string);
    photoCache.set(key, hit);
  }
  res.setHeader('Content-Type', hit.type);
  // The link changes whenever the photo changes, so it can be cached for a long time.
  res.setHeader('Cache-Control', v ? 'public, max-age=31536000, immutable' : 'public, max-age=3600');
  res.send(hit.body);
});

router.get('/doctor/:slug', async (req: Request, res: Response) => {
  const { slug } = req.params;
  try {
    const rows = await sql`
      SELECT u.id, u.name, u.specialty, u.degrees,
             CASE WHEN u.show_reg_number = true THEN COALESCE(u.reg_number, u.license_number, p.reg_number) ELSE '' END AS reg_number,
             (COALESCE(u.reg_number, u.license_number, p.reg_number) IS NOT NULL AND COALESCE(u.reg_number, u.license_number, p.reg_number) != '') AS nmc_verified,
             u.bio, u.languages, u.accepting_patients, u.gbp_url,
             u.years_experience, u.consultation_fee, u.tele_fee, u.profile_slug,
             u.public_profile_enabled, CASE WHEN u.profile_photo_url LIKE 'data:%' THEN 'data:' ELSE u.profile_photo_url END AS profile_photo_url, CASE WHEN u.profile_photo_url LIKE 'data:%' THEN left(md5(u.profile_photo_url), 10) END AS photo_v, u.clinic_id,
             u.education, u.services, u.awards,
             u.advance_payment, u.advance_amount, u.payment_qr_url, u.upi_id, u.remote_phone, u.remote_video,
             p.doctor_name, p.email, p.timings,
             COALESCE(NULLIF(u.city, ''), o.city) AS dir_city,
             -- A doctor in a clinic is listed with the clinic's own details.
             -- The clinic they work at, shown openly: organisation, else the clinic they belong to (once it is set up), else their pad.
             COALESCE(NULLIF(o.name, ''), CASE WHEN cl.owner_id IS DISTINCT FROM u.id OR COALESCE(cl.address, '') <> '' THEN NULLIF(cl.name, '') END, p.clinic_name) AS clinic_name,
             (cl.owner_id IS DISTINCT FROM u.id AND cl.id IS NOT NULL) AS works_at_clinic,
             COALESCE(NULLIF(CONCAT_WS(', ', NULLIF(o.address, ''), NULLIF(o.city, ''), NULLIF(o.state, '')), ''), p.address) AS address,
             COALESCE(NULLIF(o.phone, ''), p.phone) AS phone
      FROM users u
      LEFT JOIN pad_settings p ON p.user_id = u.id
      LEFT JOIN organizations o ON o.id = u.org_id
      LEFT JOIN clinics cl ON cl.id = u.clinic_id
      WHERE u.profile_slug = ${slug}
        AND u.public_profile_enabled = true
        AND u.approval_status = 'approved'
    `;
    if (!rows.length) { res.status(404).json({ error: 'Doctor not found' }); return; }
    const r = rows[0];

    // Every clinic the doctor works at (own chamber, clinics of their
    // organisation they are assigned to, older invite links).
    const clinics = await sql`
      SELECT c.id, c.name, c.address, c.phone, c.timings, c.schedule, c.fee,
             c.state, c.city, c.pincode, c.lat, c.lng, o.name AS org_name
      FROM clinics c
      LEFT JOIN organizations o ON o.owner_id = c.owner_id
      WHERE c.id IN (SELECT doctor_clinics(${r.id}::int))
        AND c.public_enabled IS NOT false
      ORDER BY c.created_at ASC
    `;

    res.json({
      id: r.id,
      name: r.doctor_name || r.name,
      specialty: r.specialty || '',
      qualification: r.degrees || '',
      regNumber: r.reg_number || '',
      nmcVerified: r.nmc_verified === true,
      bio: r.bio || '',
      languages: r.languages || '',
      acceptingPatients: r.accepting_patients !== false,
      // Takes phone / video consult requests (needs a clinic to file them under).
      remotePhone: r.accepting_patients !== false && r.remote_phone !== false && clinics.length > 0,
      remoteVideo: r.accepting_patients !== false && r.remote_video !== false && clinics.length > 0,
      gbpUrl: r.gbp_url || '',
      yearsExperience: r.years_experience || 0,
      consultationFee: r.consultation_fee || null,
      // Phone / video consult fee (null when not set).
      teleFee: r.tele_fee == null ? null : Number(r.tele_fee),
      profileSlug: r.profile_slug,
      profilePhotoUrl: photoUrl(req, r),
      education: r.education || '',
      services: r.services || '',
      awards: r.awards || '',
      // Advance payment (QR shown to patients only when enabled with an amount)
      advancePayment: r.advance_payment === true && Number(r.advance_amount) > 0,
      advanceAmount: r.advance_payment === true ? (r.advance_amount ?? null) : null,
      paymentQrUrl: r.advance_payment === true ? (r.payment_qr_url || '') : '',
      // Only while the doctor asks for an advance: the UPI ID the patient pays it to.
      upiId: r.advance_payment === true ? (r.upi_id || '') : '',
      // Primary clinic (from pad_settings for display)
      clinicName: r.clinic_name || '',
      clinicAddress: r.address || '',
      clinicPhone: r.phone || '',
      clinicEmail: r.email || '',
      timings: r.timings || '',
      // The www.vyasaa.com pages this doctor is listed on ("Doctors in Burdwan", "General Physicians").
      cityPage: cityOf(r.dir_city),
      specialtyPage: (() => { const c = categoryOf(r.specialty); return c && { slug: c.slug, name: c.plural }; })(),
      // All clinics
      clinics: clinics.map(c => ({
        id: c.id,
        // "Nilkant — Branch 2" for a branch of an organisation
        name: c.org_name && c.org_name !== c.name ? `${c.org_name} — ${c.name}` : c.name,
        organisation: c.org_name || '',
        fee: c.fee != null ? Number(c.fee) : null,
        address: c.address || '',
        phone: c.phone || '',
        timings: c.timings || '',
        state: c.state || '',
        city: c.city || '',
        pincode: c.pincode || '',
        lat: c.lat != null ? Number(c.lat) : null,
        lng: c.lng != null ? Number(c.lng) : null,
        hasSchedule: Array.isArray(c.schedule) && (c.schedule as { open?: boolean }[]).some(d => d.open),
      })),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── GET /public/doctor/:slug/slots?days=14&interval=15 ──────────────────────
// Returns available time slots per day for the next N days
router.get('/doctor/:slug/slots', async (req: Request, res: Response) => {
  const { slug } = req.params;
  const days = Math.min(Number(req.query.days ?? 14), 30);
  const interval = Number(req.query.interval ?? 15); // slot duration in minutes
  const requestedClinic = (req.query.clinic_id as string | undefined)?.trim() || null;

  try {
    const doctors = await sql`
      SELECT u.id, u.clinic_id FROM users u
      WHERE u.profile_slug = ${slug} AND u.public_profile_enabled = true
        AND u.accepting_patients = true
    `;
    if (!doctors.length) { res.status(404).json({ error: 'Doctor not found or not accepting patients' }); return; }

    const doctorId = doctors[0].id as number;
    const clinicId = doctors[0].clinic_id as string | null;

    // With ?clinic_id= use only that chamber's schedule; otherwise merge all.
    // (Either way, booked-slot conflicts are checked per DOCTOR — they can't
    // be in two chambers at the same time.)
    const clinicRows = requestedClinic
      ? await sql`
          SELECT schedule, max_patients FROM clinics
          WHERE id = ${requestedClinic} AND id IN (SELECT doctor_clinics(${doctorId}::int))
        `
      : await sql`
          SELECT schedule, max_patients FROM clinics
          WHERE id IN (SELECT doctor_clinics(${doctorId}::int))
        `;
    if (requestedClinic && !clinicRows.length) {
      res.status(404).json({ error: 'Clinic not found for this doctor' }); return;
    }
    // Merge per-day: a day is open if ANY clinic is open; sessions are unioned
    const schedule: DaySchedule[] = [];
    for (let day = 0; day < 7; day++) {
      const merged: DaySchedule = { day, open: false, sessions: [], maxPatients: 0 };
      for (const row of clinicRows) {
        const cs = (row.schedule as DaySchedule[]) ?? [];
        const ds = cs.find(s => s.day === day);
        if (ds?.open && ds.sessions?.length) {
          merged.open = true;
          for (const sess of ds.sessions) {
            if (!merged.sessions.some(s => s.start === sess.start && s.end === sess.end)) {
              merged.sessions.push(sess);
            }
          }
          merged.maxPatients += ds.maxPatients ?? (row.max_patients as number) ?? 20;
        }
      }
      merged.sessions.sort((a, b) => a.start.localeCompare(b.start));
      if (merged.open) schedule.push(merged);
    }
    const globalCap = clinicRows.reduce((acc, r) => acc + ((r.max_patients as number) ?? 20), 0) || 20;

    // Dates we'll generate slots for — start today, one entry per day
    const targetDates = Array.from({ length: days }, (_, i) => dateStr(i));

    // Fetch already-booked slots in that range (booking_requests + appointments)
    const fromDate = targetDates[0];
    const toDate = targetDates[targetDates.length - 1];

    const bookedRequests = await sql`
      SELECT preferred_date, preferred_time, status FROM booking_requests
      WHERE doctor_id = ${doctorId}
        AND preferred_date >= ${fromDate} AND preferred_date <= ${toDate}
        AND status IN ('pending', 'confirmed')
    `;
    const bookedAppointments = await sql`
      SELECT date, time, status FROM appointments
      WHERE doctor_id = ${doctorId}
        AND date >= ${fromDate} AND date <= ${toDate}
        AND status NOT IN ('cancelled', 'no-show')
    `;

    // Build a booked count map: { "2026-06-12": { "09:00": 2, "09:15": 1 } }
    const bookedMap: Record<string, Record<string, number>> = {};
    for (const r of [...bookedRequests, ...bookedAppointments]) {
      const d = (r.preferred_date ?? r.date) as string;
      const t = ((r.preferred_time ?? r.time) as string)?.slice(0, 5) ?? '';
      if (!d || !t) continue;
      if (!bookedMap[d]) bookedMap[d] = {};
      bookedMap[d][t] = (bookedMap[d][t] ?? 0) + 1;
    }

    // Build per-day availability
    const result: { date: string; slots: string[]; totalSlots: number; bookedCount: number }[] = [];

    for (const date of targetDates) {
      const dayOfWeek = new Date(date + 'T00:00:00').getDay(); // 0=Sun
      const daySchedule = schedule.find(s => s.day === dayOfWeek);

      if (!daySchedule?.open || !daySchedule.sessions?.length) continue;

      const cap = daySchedule.maxPatients ?? globalCap;
      const dayBooked = bookedMap[date] ?? {};
      const totalBooked = Object.values(dayBooked).reduce((a, b) => a + b, 0);

      if (totalBooked >= cap) continue; // day fully booked

      const allSlots: string[] = [];
      for (const session of daySchedule.sessions) {
        allSlots.push(...generateSlots(session.start, session.end, interval));
      }

      // Filter out slots that are already filled or in the past (compare in IST)
      const nowDate = dateStr(0);
      const nowTime = istTimeStr();

      const available = allSlots.filter(t => {
        if (date === nowDate && t <= nowTime) return false; // past slot today (IST)
        return (dayBooked[t] ?? 0) === 0; // not already booked
      });

      const remaining = Math.max(0, cap - totalBooked);
      // Return all pickable times; totalSlots carries the cap so the date card shows
      // the patient limit rather than the raw time-interval count
      if (available.length > 0 && remaining > 0) {
        result.push({ date, slots: available, totalSlots: cap, bookedCount: totalBooked });
      }
    }

    res.json({ days: result, interval });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── POST /public/doctor/:slug/book ──────────────────────────────────────────
router.post('/doctor/:slug/book', async (req: Request, res: Response) => {
  const r = await bookWithDoctor(String(req.params.slug), req.body ?? {});
  res.status(r.status).json(r.body);
});

/**
 * Book a visit with a doctor: the public page, or a pharmacy / lab the doctor
 * works with booking for a patient (via — shown to the doctor and front desk).
 */
export async function bookWithDoctor(slug: string, b: Record<string, any>, via?: { partnerId: number; partnerName: string }): Promise<{ status: number; body: Record<string, unknown> }> {
  const { patient_name, patient_phone, patient_email, patient_age, patient_gender, reason, preferred_date, preferred_time, clinic_id, consultation_type } = b;
  // In the clinic, a phone call or a video call — only what the doctor takes (checked below).
  const consultType = consultation_type === 'video' ? 'video' : consultation_type === 'phone' ? 'phone' : 'offline';

  if (!patient_name?.trim() || !patient_phone?.trim()) {
    return { status: 400, body: { error: 'Name and phone are required' } };
  }
  if (!preferred_date || !preferred_time) {
    return { status: 400, body: { error: 'Please select an appointment date and time' } };
  }
  // The patient's own booking always says what the problem is (a pharmacy / lab booking for them may not know).
  if (!via && !String(reason ?? '').trim()) {
    return { status: 400, body: { error: 'Write the problem in a few words — the doctor sees it before the visit' } };
  }

  try {
    const doctors = await sql`
      SELECT id, remote_phone, remote_video FROM users WHERE profile_slug = ${slug}
        AND public_profile_enabled = true AND accepting_patients = true
    `;
    if (!doctors.length) { return { status: 404, body: { error: 'Doctor not found' } }; }
    const doctorId = doctors[0].id as number;
    if ((consultType === 'phone' && doctors[0].remote_phone === false) || (consultType === 'video' && doctors[0].remote_video === false)) {
      return { status: 400, body: { error: `This doctor isn't taking ${consultType} consults right now. Please book a clinic visit.` } };
    }

    // Idempotency: check if exact slot already booked
    const existing = await sql`
      SELECT id FROM booking_requests
      WHERE doctor_id = ${doctorId}
        AND preferred_date = ${preferred_date}
        AND preferred_time = ${preferred_time}
        AND status IN ('pending', 'confirmed')
    `;
    if (existing.length) {
      return { status: 409, body: { error: 'This slot was just booked by someone else. Please choose another time.' } };
    }

    // Validate the chosen chamber belongs to this doctor (ignore if not)
    let bookClinic: string | null = null;
    if (clinic_id) {
      const owned = await sql`
        SELECT id FROM clinics WHERE id = ${clinic_id} AND id IN (SELECT doctor_clinics(${doctorId}::int))
      `;
      if (owned.length) bookClinic = clinic_id as string;
    }

    const genderVal = ['M', 'F', 'Other'].includes(patient_gender as string) ? (patient_gender as string) : 'M';
    const [row] = await sql`
      INSERT INTO booking_requests
        (doctor_id, clinic_id, patient_name, patient_phone, patient_email, patient_age, patient_gender, reason, preferred_date, preferred_time, consultation_type, booked_by_partner)
      VALUES
        (${doctorId}, ${bookClinic}, ${patient_name.trim()}, ${patient_phone.replace(/\D/g, '').slice(-10)},
         ${(patient_email as string | undefined)?.trim() || ''},
         ${patient_age ? Number(patient_age) : null}, ${genderVal}, ${(via ? `Booked by ${via.partnerName}` + (reason?.trim() ? ` · ${reason.trim()}` : '') : reason?.trim() || '')},
         ${preferred_date}, ${preferred_time}, ${consultType}, ${via?.partnerId ?? null})
      RETURNING id, status, created_at
    `;
    await addNotification(Number(doctorId), {
      type: 'booking_request', title: `New ${consultType === 'phone' ? 'phone consult' : consultType === 'video' ? 'video consult' : 'booking'} — ${patient_name.trim()}`,
      message: `${preferred_date} at ${preferred_time}${reason?.trim() ? ` · ${reason.trim()}` : ''} (${via ? `booked by ${via.partnerName}` : 'from your public page'})`,
      entityType: 'booking', entityId: String(row.id), link: '/app/bookings',
    });
    // The clinic's front desk confirms bookings too.
    await notifyClinicDesk(bookClinic, Number(doctorId), {
      type: 'booking_request', title: `New booking — ${patient_name.trim()}`,
      message: `${preferred_date} at ${preferred_time} (${via ? `booked by ${via.partnerName}` : 'public page'})`, entityType: 'booking', entityId: String(row.id), link: '/app/bookings',
    });

    // Notify the doctor by email + WhatsApp (fire-and-forget)
    try {
      const [doc] = await sql`
        SELECT u.name, u.email, u.phone, c.name AS clinic_name
        FROM users u LEFT JOIN clinics c ON c.id = ${bookClinic}
        WHERE u.id = ${doctorId}
      `;
      const cleanPhone = patient_phone.replace(/\D/g, '').slice(-10);
      if (doc?.email) {
        const mail = newBookingDoctorEmail({
          doctorName: doc.name as string,
          patientName: patient_name.trim(),
          patientPhone: cleanPhone,
          date: preferred_date, time: preferred_time,
          clinicName: (doc.clinic_name as string) || undefined,
          reason: reason?.trim() || undefined,
          consultType,
        });
        sendMail(doc.email as string, mail.subject, mail.html);
      }
      if (doc?.phone) {
        waNewBookingDoctor(doc.phone as string, {
          patientName: patient_name.trim(), patientPhone: cleanPhone,
          date: preferred_date, time: preferred_time,
        });
      }
    } catch (e) { console.error('[booking notify]', e); }

    return { status: 201, body: { ok: true, id: row.id, status: row.status } };
  } catch (e: any) {
    return { status: 500, body: { error: e.message } };
  }
}

// ─── GET /public/doctors/featured — homepage carousel ─────────────────────────
/**
 * A clinic's / hospital's own booking page (app.vyasaa.com/book/:clinicId):
 * its details, every doctor there that patients can find, and its pharmacy and
 * lab when they take orders from patients.
 */
/** "Show my readings": a patient's home readings summary for a consultation (link valid 30 days). */
router.get('/readings/:token', async (req: Request, res: Response) => {
  try {
    const hash = createHash('sha256').update(String(req.params.token)).digest('hex');
    const [s] = await sql`
      SELECT r.profile_id, r.days, r.created_at, pp.name, pp.age, pp.sex
      FROM reading_summaries r JOIN patient_profiles pp ON pp.id = r.profile_id
      WHERE r.token_hash = ${hash} AND r.expires_at > NOW()`;
    if (!s) return res.status(404).json({ error: 'This readings link has expired. Ask the patient to share it again.' });
    res.json({
      name: maybeDecrypt(s.name as string | null) ?? '', age: s.age ?? null, sex: s.sex ?? '', days: Number(s.days), sharedAt: s.created_at,
      readings: await readingsFor([String(s.profile_id)], Number(s.days)),
    });
  } catch (e) { console.error('[public readings]', e); res.status(500).json({ error: 'Could not open the readings' }); }
});

/** A prescription PDF sent on WhatsApp: who it's from, and a short-lived link to open the file. */
router.get('/rx/:token', async (req: Request, res: Response) => {
  try {
    const hash = createHash('sha256').update(String(req.params.token)).digest('hex');
    const [r] = await sql`
      SELECT s.file_key, s.file_name, s.created_at, s.patient_id, u.name AS doctor_name, c.name AS clinic_name
      FROM rx_pdf_shares s LEFT JOIN users u ON u.id = s.created_by LEFT JOIN clinics c ON c.id = s.clinic_id
      WHERE s.token_hash = ${hash} AND s.expires_at > NOW()`;
    if (!r) return res.status(404).json({ error: 'This prescription link has expired. Ask the clinic to send it again.' });
    await sql`UPDATE rx_pdf_shares SET opened_at = COALESCE(opened_at, NOW()) WHERE token_hash = ${hash}`;
    res.json({
      fileName: r.file_name, date: r.created_at, doctor: r.doctor_name ?? '', clinic: r.clinic_name ?? '',
      url: await fileLink(String(r.file_key), String(r.file_name), 'application/pdf', 900),
    });
  } catch (e) { console.error('[public rx]', e); res.status(500).json({ error: 'Could not open the prescription' }); }
});

router.get('/clinic/:id', async (req: Request, res: Response) => {
  try {
    const [c] = await sql`
      SELECT c.id, c.owner_id, c.name, c.address, c.city, c.state, c.pincode, c.phone, c.schedule, c.fee, c.lat, c.lng,
             o.name AS org_name, o.type AS org_type
      FROM clinics c LEFT JOIN organizations o ON o.owner_id = c.owner_id
      WHERE c.id = ${String(req.params.id)} AND c.public_enabled IS NOT false`;
    if (!c) { res.status(404).json({ error: 'This booking page is not available' }); return; }
    const doctors = await sql`
      SELECT u.id, u.name, u.specialty, u.degrees, u.years_experience, u.consultation_fee, u.tele_fee, u.profile_slug,
             CASE WHEN u.profile_photo_url LIKE 'data:%' THEN 'data:' ELSE u.profile_photo_url END AS profile_photo_url,
             CASE WHEN u.profile_photo_url LIKE 'data:%' THEN left(md5(u.profile_photo_url), 10) END AS photo_v,
             u.accepting_patients, u.remote_phone, u.remote_video, p.doctor_name
      FROM users u LEFT JOIN pad_settings p ON p.user_id = u.id
      WHERE u.role IN ('doctor', 'clinic_admin') AND u.approval_status = 'approved'
        AND u.public_profile_enabled = true AND u.show_in_directory IS NOT false AND u.profile_slug IS NOT NULL
        AND ${String(c.id)} IN (SELECT doctor_clinics(u.id))
      ORDER BY u.accepting_patients DESC NULLS LAST, LOWER(u.specialty), LOWER(u.name)`;
    const shops = await sql`
      SELECT p.user_id, p.kind, p.name, p.home_service, p.hours FROM partners p JOIN users u ON u.id = p.user_id
      WHERE p.clinic_id = ${String(c.id)} AND p.patient_orders IS NOT FALSE AND u.approval_status IN ('approved', 'pending')`;
    const open = Array.isArray(c.schedule) && (c.schedule as { open?: boolean }[]).some(d => d.open);
    // Every branch of the same clinic / hospital, so one shared link shows them all.
    const branches = await sql`
      SELECT id, name, address, city FROM clinics
      WHERE owner_id = ${c.owner_id} AND public_enabled IS NOT false AND COALESCE(address, '') <> ''
      ORDER BY created_at NULLS LAST, name`;
    res.json({
      branches: branches.length > 1 ? branches.map(b => ({ id: String(b.id), name: String(b.name ?? ''), area: [b.address, b.city].filter(Boolean).join(', ') })) : [],
      id: c.id, name: c.org_name || c.name, branch: c.org_name && c.org_name !== c.name ? c.name : '', type: c.org_type ?? 'clinic',
      address: [c.address, c.city, c.state, c.pincode].filter(Boolean).join(', '), phone: c.phone ?? '',
      schedule: Array.isArray(c.schedule) ? c.schedule : [], fee: c.fee == null ? null : Number(c.fee),
      map: c.lat != null && c.lng != null ? `https://www.google.com/maps/search/?api=1&query=${c.lat},${c.lng}` : '',
      doctors: doctors.map(r => {
        const booking = r.accepting_patients !== false;
        return {
          id: Number(r.id), name: r.doctor_name || r.name, specialty: r.specialty || '', qualification: r.degrees || '',
          experience: Number(r.years_experience) || 0, slug: r.profile_slug, photo: photoUrl(req, r),
          fee: r.consultation_fee == null ? (c.fee == null ? null : Number(c.fee)) : Number(r.consultation_fee),
          teleFee: r.tele_fee == null ? null : Number(r.tele_fee),
          inClinic: booking && open, phone: booking && r.remote_phone !== false, video: booking && r.remote_video !== false,
        };
      }),
      shops: shops.map(p => ({ kind: p.kind, name: p.name, homeService: !!p.home_service, hours: p.hours ?? '' })),
    });
  } catch (e) { console.error('[public clinic]', e); res.status(500).json({ error: 'Could not load' }); }
});

router.get('/doctors/featured', async (req: Request, res: Response) => {
  try {
    // (Written out in one query: the Neon driver can't nest sql`` fragments —
    // they'd be sent as text, so scores and "has a schedule" were never computed.)
    // Pinned (is_featured=true) doctors always first, rest ranked by dynamic score
    const rows = await sql`
      SELECT u.id, u.name, u.specialty, u.degrees, u.profile_slug, CASE WHEN u.profile_photo_url LIKE 'data:%' THEN 'data:' ELSE u.profile_photo_url END AS profile_photo_url, CASE WHEN u.profile_photo_url LIKE 'data:%' THEN left(md5(u.profile_photo_url), 10) END AS photo_v,
             u.years_experience, u.consultation_fee, u.accepting_patients, u.city, u.state,
             u.bio, u.is_featured,
             p.doctor_name, p.timings,
             -- The clinic they work at, shown openly: organisation, else the clinic they belong to (once it is set up), else their pad.
             COALESCE(NULLIF(o.name, ''), CASE WHEN cl.owner_id IS DISTINCT FROM u.id OR COALESCE(cl.address, '') <> '' THEN NULLIF(cl.name, '') END, p.clinic_name) AS clinic_name,
             (cl.owner_id IS DISTINCT FROM u.id AND cl.id IS NOT NULL) AS works_at_clinic,
             COALESCE(NULLIF(CONCAT_WS(', ', NULLIF(o.address, ''), NULLIF(o.city, ''), NULLIF(o.state, '')), ''), p.address) AS address,
             COALESCE(NULLIF(o.phone, ''), p.phone) AS phone,
             EXISTS (
               SELECT 1 FROM clinics c2, jsonb_array_elements(CASE WHEN jsonb_typeof(c2.schedule) = 'array' THEN c2.schedule ELSE '[]'::jsonb END) d
               WHERE c2.id IN (SELECT doctor_clinics(u.id)) AND (d->>'open')::boolean) AS has_schedule,
             (CASE WHEN u.profile_photo_url IS NOT NULL AND u.profile_photo_url != '' THEN 5 ELSE 0 END
              + CASE WHEN u.bio IS NOT NULL AND LENGTH(u.bio) > 20 THEN 2 ELSE 0 END
              + CASE WHEN u.years_experience IS NOT NULL AND u.years_experience > 0 THEN 1 ELSE 0 END
              + CASE WHEN u.city IS NOT NULL AND u.city != '' THEN 1 ELSE 0 END
              + CASE WHEN u.consultation_fee IS NOT NULL THEN 1 ELSE 0 END
              + CASE WHEN u.specialty IS NOT NULL AND u.specialty != '' THEN 1 ELSE 0 END) AS completeness,
             (LEAST(COALESCE(br.total_bookings, 0), 10)
              + CASE WHEN ls.last_login > NOW() - INTERVAL '7 days' THEN 5 ELSE 0 END
              + CASE WHEN ls.last_login > NOW() - INTERVAL '30 days' THEN 2 ELSE 0 END
              + CASE WHEN u.accepting_patients = true AND EXISTS (
               SELECT 1 FROM clinics c2, jsonb_array_elements(CASE WHEN jsonb_typeof(c2.schedule) = 'array' THEN c2.schedule ELSE '[]'::jsonb END) d
               WHERE c2.id IN (SELECT doctor_clinics(u.id)) AND (d->>'open')::boolean) THEN 4 ELSE 0 END
              + (CASE WHEN u.profile_photo_url IS NOT NULL AND u.profile_photo_url != '' THEN 5 ELSE 0 END
              + CASE WHEN u.bio IS NOT NULL AND LENGTH(u.bio) > 20 THEN 2 ELSE 0 END
              + CASE WHEN u.years_experience IS NOT NULL AND u.years_experience > 0 THEN 1 ELSE 0 END
              + CASE WHEN u.city IS NOT NULL AND u.city != '' THEN 1 ELSE 0 END
              + CASE WHEN u.consultation_fee IS NOT NULL THEN 1 ELSE 0 END
              + CASE WHEN u.specialty IS NOT NULL AND u.specialty != '' THEN 1 ELSE 0 END)) AS score
      FROM users u
      LEFT JOIN pad_settings p ON p.user_id = u.id
      LEFT JOIN organizations o ON o.id = u.org_id
      LEFT JOIN clinics cl ON cl.id = u.clinic_id
      LEFT JOIN (
        SELECT doctor_id, COUNT(*) AS total_bookings
        FROM booking_requests GROUP BY doctor_id
      ) br ON br.doctor_id = u.id
      LEFT JOIN (
        SELECT user_id, MAX(logged_in_at) AS last_login
        FROM login_sessions GROUP BY user_id
      ) ls ON ls.user_id = u.id
      WHERE u.public_profile_enabled = true
        AND u.approval_status = 'approved'
        AND u.profile_slug IS NOT NULL
        AND u.show_in_directory IS NOT false
        AND u.profile_photo_url IS NOT NULL AND u.profile_photo_url != ''
      ORDER BY
        u.is_featured DESC NULLS LAST,
        score DESC
      LIMIT 6
    `;

    res.json({
      doctors: rows.map(r => ({
        id: r.id,
        name: r.doctor_name || r.name,
        specialty: r.specialty || '',
        qualification: r.degrees || '',
        profileSlug: r.profile_slug,
        profilePhotoUrl: photoUrl(req, r),
        yearsExperience: r.years_experience || 0,
        consultationFee: r.consultation_fee || null,
        bookingOpen: r.accepting_patients !== false && r.has_schedule === true,
        city: r.city || '',
        state: r.state || '',
        clinicName: r.clinic_name || '',
        clinicPhone: r.phone || '',
        timings: r.timings || '',
        bio: (r.bio as string)?.slice(0, 120) || '',
        isFeatured: r.is_featured === true,
      })),
    });
  } catch (err) {
    console.error('[public/doctors/featured]', err);
    res.status(500).json({ error: 'Failed to load featured doctors' });
  }
});

// ─── GET /public/doctors — doctor directory (no auth) ────────────────────────
router.get('/doctors', async (req: Request, res: Response) => {
  const { state, city, specialty, search, limit = '50', offset = '0', sort = 'booking' } = req.query as Record<string, string>;
  // Whitelist the sort key; anything else falls back to the default (booking-open first).
  const sortKey = ['booking', 'experience', 'newest', 'name'].includes(sort) ? sort : 'booking';
  try {
    // Build all filters without dynamic SQL — use nullable params pattern
    const rows = await sql`
      SELECT u.id, u.name, u.specialty, u.degrees,
             u.profile_slug, CASE WHEN u.profile_photo_url LIKE 'data:%' THEN 'data:' ELSE u.profile_photo_url END AS profile_photo_url, CASE WHEN u.profile_photo_url LIKE 'data:%' THEN left(md5(u.profile_photo_url), 10) END AS photo_v,
             u.years_experience, u.consultation_fee,
             u.accepting_patients,
             COALESCE(NULLIF(u.city, ''), o.city) AS city, COALESCE(NULLIF(u.state, ''), o.state) AS state,
             u.bio, u.is_featured,
             p.doctor_name, p.timings,
             -- The clinic they work at, shown openly: organisation, else the clinic they belong to (once it is set up), else their pad.
             COALESCE(NULLIF(o.name, ''), CASE WHEN cl.owner_id IS DISTINCT FROM u.id OR COALESCE(cl.address, '') <> '' THEN NULLIF(cl.name, '') END, p.clinic_name) AS clinic_name,
             (cl.owner_id IS DISTINCT FROM u.id AND cl.id IS NOT NULL) AS works_at_clinic,
             COALESCE(NULLIF(CONCAT_WS(', ', NULLIF(o.address, ''), NULLIF(o.city, ''), NULLIF(o.state, '')), ''), p.address) AS address,
             COALESCE(NULLIF(o.phone, ''), p.phone) AS phone,
             EXISTS (
               SELECT 1 FROM clinics c2, jsonb_array_elements(c2.schedule) d
               WHERE c2.id IN (SELECT doctor_clinics(u.id))
                 AND (d->>'open')::boolean
             ) AS has_schedule
      FROM users u
      LEFT JOIN pad_settings p ON p.user_id = u.id
      LEFT JOIN organizations o ON o.id = u.org_id
      LEFT JOIN clinics cl ON cl.id = u.clinic_id
      WHERE u.public_profile_enabled = true
        AND u.approval_status = 'approved'
        AND u.profile_slug IS NOT NULL
        AND u.show_in_directory IS NOT false
        AND (${state ?? null}::text IS NULL OR LOWER(COALESCE(NULLIF(u.state, ''), o.state)) = LOWER(${state ?? ''}))
        AND (${city ?? null}::text IS NULL OR LOWER(COALESCE(NULLIF(u.city, ''), o.city)) = LOWER(${city ?? ''}))
        AND (${specialty ?? null}::text IS NULL OR LOWER(u.specialty) ILIKE ${specialty ? `%${specialty}%` : ''})
        AND (${search ?? null}::text IS NULL
             OR LOWER(u.name) ILIKE ${search ? `%${search}%` : ''}
             OR LOWER(u.specialty) ILIKE ${search ? `%${search}%` : ''}
             OR LOWER(u.city) ILIKE ${search ? `%${search}%` : ''}
             OR LOWER(p.clinic_name) ILIKE ${search ? `%${search}%` : ''}
             OR LOWER(o.name) ILIKE ${search ? `%${search}%` : ''})
      ORDER BY
        CASE WHEN ${sortKey} = 'experience' THEN u.years_experience END DESC NULLS LAST,
        CASE WHEN ${sortKey} = 'newest'     THEN u.created_at END DESC,
        CASE WHEN ${sortKey} = 'name'       THEN LOWER(u.name) END ASC NULLS LAST,
        (u.accepting_patients IS NOT FALSE AND EXISTS (
           SELECT 1 FROM clinics c2, jsonb_array_elements(c2.schedule) d
           WHERE c2.id IN (SELECT doctor_clinics(u.id))
             AND (d->>'open')::boolean
         )) DESC,
        u.is_featured DESC NULLS LAST,
        (u.profile_photo_url IS NOT NULL AND u.profile_photo_url != '') DESC,
        u.created_at DESC
      LIMIT ${Number(limit)} OFFSET ${Number(offset)}
    `;

    const total = await sql`
      SELECT COUNT(*) AS n FROM users u
      LEFT JOIN pad_settings p ON p.user_id = u.id
      WHERE u.public_profile_enabled = true
        AND u.approval_status = 'approved'
        AND u.profile_slug IS NOT NULL
        AND u.show_in_directory IS NOT false
    `;

    // Fetch distinct states + cities for filter UI
    const states = await sql`
      SELECT DISTINCT state FROM users
      WHERE public_profile_enabled = true AND approval_status = 'approved'
        AND profile_slug IS NOT NULL AND state IS NOT NULL AND state != ''
      ORDER BY state
    `;
    const cities = await sql`
      SELECT DISTINCT city FROM users
      WHERE public_profile_enabled = true AND approval_status = 'approved'
        AND profile_slug IS NOT NULL AND city IS NOT NULL AND city != ''
        AND (${state ?? null}::text IS NULL OR LOWER(state) = LOWER(${state ?? ''}))
      ORDER BY city
    `;
    const specialties = await sql`
      SELECT DISTINCT specialty FROM users
      WHERE public_profile_enabled = true AND approval_status = 'approved'
        AND profile_slug IS NOT NULL AND specialty IS NOT NULL AND specialty != ''
      ORDER BY specialty
    `;

    res.json({
      doctors: rows.map(r => ({
        id: r.id,
        name: r.doctor_name || r.name,
        specialty: r.specialty || '',
        qualification: r.degrees || '',
        profileSlug: r.profile_slug,
        profilePhotoUrl: photoUrl(req, r),
        yearsExperience: r.years_experience || 0,
        consultationFee: r.consultation_fee || null,
        acceptingPatients: r.accepting_patients !== false,
        // True only when the doctor has at least one clinic with an open weekly schedule
        bookingOpen: r.accepting_patients !== false && r.has_schedule === true,
        city: r.city || '',
        state: r.state || '',
        clinicName: r.clinic_name || '',
        clinicAddress: r.address || '',
        clinicPhone: r.phone || '',
        timings: r.timings || '',
        bio: (r.bio as string)?.slice(0, 120) || '',
      })),
      total: Number(total[0]?.n ?? 0),
      filters: {
        states: states.map(r => r.state as string),
        cities: cities.map(r => r.city as string),
        specialties: specialties.map(r => r.specialty as string),
      },
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── GET /public/directory — everything the www.vyasaa.com city / specialty pages show ─
// Public doctors, and pharmacies and labs that are verified and have their shop
// details in, with cities and specialties already grouped (lib/places). One
// small answer, kept for a few minutes, so the pages stay fast.
let directoryCache: { at: number; body: unknown } | null = null;
/** Build the list afresh on the next ask (someone was shown or hidden). */
export function forgetDirectory() { directoryCache = null; }
router.get('/directory', async (req: Request, res: Response) => {
  try {
    if (!directoryCache || Date.now() - directoryCache.at > 5 * 60_000) {
      const docs = await sql`
        SELECT u.id, u.name, u.specialty, u.degrees, u.profile_slug, u.years_experience, u.consultation_fee, u.tele_fee,
               u.accepting_patients, u.remote_phone, u.remote_video, u.languages, u.is_featured,
               CASE WHEN u.profile_photo_url LIKE 'data:%' THEN 'data:' ELSE u.profile_photo_url END AS profile_photo_url,
               CASE WHEN u.profile_photo_url LIKE 'data:%' THEN left(md5(u.profile_photo_url), 10) END AS photo_v,
               COALESCE(NULLIF(u.city, ''), o.city) AS city, COALESCE(NULLIF(u.state, ''), o.state) AS state,
               p.doctor_name,
               COALESCE(NULLIF(o.name, ''), CASE WHEN cl.owner_id IS DISTINCT FROM u.id OR COALESCE(cl.address, '') <> '' THEN NULLIF(cl.name, '') END, p.clinic_name) AS clinic_name,
               (COALESCE(u.reg_number, u.license_number, p.reg_number) IS NOT NULL AND COALESCE(u.reg_number, u.license_number, p.reg_number) != '') AS reg_checked,
               EXISTS (SELECT 1 FROM clinics c2 WHERE c2.id IN (SELECT doctor_clinics(u.id)) AND c2.public_enabled IS NOT false) AS has_clinic,
               -- The fee their own page shows: their clinic's, when the profile has none.
               (SELECT c2.fee FROM clinics c2 WHERE c2.id IN (SELECT doctor_clinics(u.id)) AND c2.public_enabled IS NOT false AND c2.fee IS NOT NULL
                ORDER BY c2.created_at ASC LIMIT 1) AS clinic_fee,
               EXISTS (SELECT 1 FROM clinics c2, jsonb_array_elements(c2.schedule) d
                       WHERE c2.id IN (SELECT doctor_clinics(u.id)) AND (d->>'open')::boolean) AS has_schedule
        FROM users u
        LEFT JOIN pad_settings p ON p.user_id = u.id
        LEFT JOIN organizations o ON o.id = u.org_id
        LEFT JOIN clinics cl ON cl.id = u.clinic_id
        WHERE u.public_profile_enabled = true AND u.approval_status = 'approved'
          AND u.profile_slug IS NOT NULL AND u.profile_slug != '' AND u.show_in_directory IS NOT false
        ORDER BY u.is_featured DESC NULLS LAST, (u.profile_photo_url IS NOT NULL AND u.profile_photo_url != '') DESC, u.created_at ASC`;
      // Same rule as patients' "near me" lists: verified, taking patient orders, shop details in.
      const shops = await sql`
        SELECT p.user_id, p.kind, p.name, p.address, p.city, p.state, p.pincode, p.lat, p.lng, p.hours, p.home_service, p.tests
        FROM partners p JOIN users u ON u.id = p.user_id
        WHERE u.role = p.kind AND u.approval_status = 'approved'
          AND (p.clinic_id IS NULL OR p.patient_orders IS NOT FALSE)
          AND p.public_hidden IS NOT TRUE -- hidden by the super admin (a test shop, say)
          AND LENGTH(regexp_replace(COALESCE(p.phone, ''), '[^0-9]', '', 'g')) >= 10
          AND LENGTH(TRIM(COALESCE(p.address, ''))) >= 5 AND COALESCE(p.pincode, '') ~ '^[0-9]{6}$'
        ORDER BY p.created_at ASC`;
      const doctorCities = docs.map(r => cityOf(r.city));
      const towns = shopTowns(shops, doctorCities);
      directoryCache = {
        at: Date.now(),
        body: {
          doctors: docs.map((r, i) => {
            const remote = r.accepting_patients !== false && r.has_clinic === true;
            return {
              slug: r.profile_slug,
              name: String(r.doctor_name || r.name || '').replace(/^\s*(dr\.\s*|dr\s+)+/i, '').trim(),
              degrees: r.degrees || '',
              specialty: r.specialty || '',
              category: categoryOf(r.specialty),
              city: doctorCities[i],
              state: r.state || '',
              clinicName: r.clinic_name || '',
              photo: photoUrl(req, r),
              years: Number(r.years_experience) || 0,
              fee: r.consultation_fee != null ? Number(r.consultation_fee) : r.clinic_fee != null ? Number(r.clinic_fee) : null,
              teleFee: r.tele_fee != null ? Number(r.tele_fee) : null,
              languages: r.languages || '',
              regChecked: r.reg_checked === true,
              accepting: r.accepting_patients !== false,
              bookingOpen: r.accepting_patients !== false && r.has_schedule === true,
              phone: remote && r.remote_phone !== false,
              video: remote && r.remote_video !== false,
            };
          }),
          partners: shops.map((p, i) => ({
            kind: p.kind,
            name: p.name,
            address: p.address || '',
            city: towns[i],
            state: p.state || '',
            pincode: p.pincode || '',
            lat: p.lat != null ? Number(p.lat) : null,
            lng: p.lng != null ? Number(p.lng) : null,
            hours: p.hours || '',
            homeService: p.home_service === true,
            // A lab's own price list, as patients see it when booking.
            tests: (Array.isArray(p.tests) ? p.tests as { name?: string; price?: number }[] : [])
              .filter(t => t && t.name).slice(0, 8).map(t => ({ name: String(t.name), price: Number(t.price) || null })),
          })),
          at: new Date().toISOString(),
        },
      };
    }
    res.set('Cache-Control', 'public, max-age=300');
    res.json(directoryCache.body);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── GET /public/sitemap.xml — all public doctor profiles for search engines ─
const APP_ORIGIN = 'https://app.vyasaa.com';

router.get('/sitemap.xml', async (_req: Request, res: Response) => {
  try {
    const rows = await sql`
      SELECT profile_slug FROM users
      WHERE public_profile_enabled = true
        AND approval_status = 'approved'
        AND show_in_directory IS NOT false
        AND profile_slug IS NOT NULL AND profile_slug != ''
      ORDER BY is_featured DESC NULLS LAST, created_at DESC
    `;
    const today = new Date().toISOString().slice(0, 10);
    const staticUrls = [
      `  <url>\n    <loc>${APP_ORIGIN}/doctors</loc>\n    <changefreq>daily</changefreq>\n    <priority>0.9</priority>\n    <lastmod>${today}</lastmod>\n  </url>`,
    ];
    // No <lastmod> for doctors: users has no "profile changed" date (asking for
    // updated_at made this whole sitemap fail from June to December 2026).
    const doctorUrls = rows.map(r =>
      `  <url>\n    <loc>${APP_ORIGIN}/dr/${encodeURIComponent(r.profile_slug as string)}</loc>\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>`);
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${[...staticUrls, ...doctorUrls].join('\n')}\n</urlset>\n`;
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(xml);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── POST /public/partner-applications — lab and pharmacy interest forms ───
// This intentionally writes to a separate queue so it cannot affect existing
// doctor approvals, bookings, or clinical workflows.
router.post('/partner-applications', async (req: Request, res: Response) => {
  try {
    const partnerType = String(req.body?.partnerType ?? '').trim().toLowerCase();
    const organisation = String(req.body?.organisation ?? '').trim();
    const contactName = String(req.body?.contactName ?? '').trim();
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const phone = String(req.body?.phone ?? '').trim();
    const location = String(req.body?.location ?? '').trim();
    const note = String(req.body?.note ?? '').trim();

    if (!['lab', 'pharmacy'].includes(partnerType)) {
      res.status(400).json({ error: 'Choose either a laboratory or pharmacy application.' }); return;
    }
    if (!organisation || organisation.length > 160 || !contactName || contactName.length > 120 ||
        !location || location.length > 160 || note.length > 3000) {
      res.status(400).json({ error: 'Please complete the required fields with valid details.' }); return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      res.status(400).json({ error: 'Please enter a valid work email.' }); return;
    }
    if (!/^[+()\-\s0-9]{7,24}$/.test(phone)) {
      res.status(400).json({ error: 'Please enter a valid phone number.' }); return;
    }

    const [application] = await sql`
      INSERT INTO partner_applications (partner_type, organisation, contact_name, email, phone, location, note)
      VALUES (${partnerType}, ${organisation}, ${contactName}, ${email}, ${phone}, ${location}, ${note})
      RETURNING id, status, created_at
    `;
    const notification = partnerApplicationNotification({ partnerType, organisation, contactName, email, phone, location, note });
    const primaryRecipient = process.env.PARTNER_APPLICATION_NOTIFICATION_EMAIL ?? 'support@vyasaa.com';
    const cc = primaryRecipient.toLowerCase() === 'kaartkaroo@gmail.com'
      ? []
      : ['kaartkaroo@gmail.com'];
    sendMail(primaryRecipient, notification.subject, notification.html, cc);
    res.status(201).json(application);
  } catch (e: any) {
    console.error('[public/partner-applications]', e);
    res.status(500).json({ error: 'Unable to submit your interest right now. Please try again.' });
  }
});

// ─── GET /public/doctors/search?q= — lightweight doctor search for referrals ─
router.get('/doctors/search', async (req: Request, res: Response) => {
  const q = ((req.query.q as string) ?? '').trim();
  if (q.length < 2) { res.json([]); return; }
  const pattern = `%${q}%`;
  try {
    const rows = await sql`
      SELECT id, name, specialty, degrees, CASE WHEN profile_photo_url LIKE 'data:%' THEN 'data:' ELSE profile_photo_url END AS profile_photo_url, CASE WHEN profile_photo_url LIKE 'data:%' THEN left(md5(profile_photo_url), 10) END AS photo_v, city, state, profile_slug
      FROM users
      WHERE approval_status = 'approved'
        AND public_profile_enabled = true
        AND profile_slug IS NOT NULL
        AND (LOWER(name) ILIKE ${pattern} OR LOWER(specialty) ILIKE ${pattern})
      ORDER BY is_featured DESC NULLS LAST, name ASC
      LIMIT 20
    `;
    res.json(rows.map(r => ({
      id: r.id,
      name: r.name,
      specialty: r.specialty || '',
      qualification: r.degrees || '',
      profilePhotoUrl: photoUrl(req, r),
      city: r.city || '',
      state: r.state || '',
      profileSlug: r.profile_slug,
    })));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
