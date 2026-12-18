import { randomUUID } from 'crypto';
import sql from '../db';
import { maybeDecrypt, maybeEncrypt } from './crypto';
import { nextMrn } from './mrn';

/**
 * A booking made from a patient's Vyasa account is tied to the clinic's own
 * patient record when the doctor confirms it. The same family member is
 * always the same patient (same MRN) within one clinic / organisation; the
 * first booking there creates the record from their profile — name, age,
 * sex, phone, blood group and allergies — so the doctor sees them at once.
 * The link is what later lets the patient see their prescriptions and reports.
 */
export async function linkBookingPatient(booking: Record<string, any>, clinicId: string): Promise<string | null> {
  if (!booking.account_id) return null;
  if (booking.patient_record_id) return booking.patient_record_id as string;
  const profileId = (booking.profile_id as string | null) ?? null;

  // Same person already known to this clinic or another clinic of the same organisation?
  const known = profileId ? await orgRecordFor(profileId, clinicId) : null;
  const id = known ?? await createRecordFromProfile({
    accountId: Number(booking.account_id), profileId, clinicId, doctorId: booking.doctor_id ?? null,
    fallback: { name: booking.patient_name, age: booking.patient_age, gender: booking.patient_gender, phone: booking.patient_phone },
  });
  await sql`UPDATE booking_requests SET patient_record_id = ${id} WHERE id = ${booking.id}`;
  return id;
}

/** This person's record at this clinic or another clinic of the same organisation, if it has one. */
export async function orgRecordFor(profileId: string, clinicId: string): Promise<string | null> {
  const [known] = await sql`
    SELECT pl.patient_id FROM patient_links pl
    JOIN patients p ON p.id = pl.patient_id AND p.deleted_at IS NULL
    WHERE pl.profile_id = ${profileId}
      AND (p.clinic_id = ${clinicId}
           OR p.clinic_id IN (SELECT id FROM clinics WHERE owner_id = (SELECT owner_id FROM clinics WHERE id = ${clinicId})))
    ORDER BY pl.created_at ASC LIMIT 1`;
  return known ? String(known.patient_id) : null;
}

/**
 * A new record at this clinic for a person with a Vyasa account, made from their profile (name,
 * age, sex, phone, blood group, allergies) and linked to the account, so what this clinic writes
 * shows in the patient's app. `fallback` fills what the profile lacks.
 */
export async function createRecordFromProfile(o: {
  accountId: number; profileId: string | null; clinicId: string; doctorId: number | null;
  fallback?: { name?: unknown; age?: unknown; gender?: unknown; phone?: unknown };
}): Promise<string> {
  const [profile] = o.profileId
    ? await sql`SELECT * FROM patient_profiles WHERE id = ${o.profileId} AND account_id = ${o.accountId}`
    : [];
  const [account] = await sql`SELECT phone FROM users WHERE id = ${o.accountId}`;
  const f = o.fallback ?? {};
  const name = (profile ? maybeDecrypt(profile.name as string) : null) || (f.name as string) || 'Patient';
  const age = profile?.dob
    ? Math.floor((Date.now() - new Date(profile.dob).getTime()) / (365.25 * 86_400_000))
    : (profile?.age ?? (f.age as number | null) ?? null);
  const phone = (profile ? maybeDecrypt(profile.phone as string | null) : null) || (account?.phone as string | null) || (f.phone as string | null) || null;
  const [doctor] = o.doctorId ? await sql`SELECT name FROM users WHERE id = ${o.doctorId}` : [];
  const id = `pt-${randomUUID()}`;
  await sql`
    INSERT INTO patients (id, clinic_id, name, age, gender, mrn, phone, blood_group, status, priority, allergies, attending_doctor, attending_doctor_id)
    VALUES (${id}, ${o.clinicId}, ${maybeEncrypt(name)}, ${age}, ${(profile?.sex as string) ?? (f.gender as string) ?? 'M'},
            ${await nextMrn(o.clinicId)}, ${maybeEncrypt(phone)}, ${(profile?.blood_group as string | null) ?? null}, 'OPD', 'Stable',
            ${JSON.stringify(profile?.allergies ?? [])}, ${(doctor?.name as string) ?? null}, ${o.doctorId ?? null})`;
  await sql`
    INSERT INTO patient_links (account_id, patient_id, profile_id, clinic_id)
    VALUES (${o.accountId}, ${id}, ${o.profileId}, ${o.clinicId}) ON CONFLICT DO NOTHING`;
  return id;
}
