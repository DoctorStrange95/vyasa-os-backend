import sql from '../db';
import { maybeEncrypt } from './crypto';
import { nextMrn } from './mrn';

export interface PatientSnapshot {
  id?: string; name?: string; age?: number | string; gender?: string; mrn?: string; phone?: string;
}

/**
 * Makes sure a clinical record never points at a patient the server does not
 * have. Consultations, prescriptions and lab orders carry a small copy of the
 * patient; when that patient was created offline and never reached the server
 * (or its upload failed), the patient row is created from this copy.
 * An existing patient is never overwritten from here.
 */
export async function ensurePatient(p: PatientSnapshot | undefined, clinicId: string, userId: number, userName: string): Promise<void> {
  if (!p?.id || typeof p.name !== 'string' || !p.name.trim()) return;
  const [existing] = await sql`SELECT id FROM patients WHERE id = ${p.id}`;
  if (existing) return;
  const age = p.age != null && !Number.isNaN(Number(p.age)) ? Number(p.age) : null;
  await sql`
    INSERT INTO patients (id, clinic_id, name, age, gender, mrn, phone, status, priority, attending_doctor, attending_doctor_id)
    VALUES (${p.id}, ${clinicId}, ${maybeEncrypt(p.name.trim())}, ${age}, ${p.gender ?? 'M'}, ${await nextMrn(clinicId)},
            ${maybeEncrypt(p.phone ?? null)}, 'OPD', 'Stable', ${userName}, ${userId})
    ON CONFLICT (id) DO NOTHING
  `;
}
