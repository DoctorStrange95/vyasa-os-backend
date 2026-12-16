import sql from '../db';
import { maybeDecrypt } from './crypto';
import { addNotification, notifyClinicDesk } from './notify';

interface Bed { id?: string; number?: string; ward?: string; type?: string; maintenance?: boolean }

/**
 * An admitted patient saved without a bed gets the first free one: in their ward if it
 * has one free, else any ward. The doctor (and the desk) are told which bed — or that
 * none is free. Returns the bed given, if any.
 */
export async function autoAssignBed(patientId: string, byUserId: number): Promise<{ bed: string; ward: string } | null> {
  const [p] = await sql`
    SELECT id, clinic_id, name, status, ward, bed, attending_doctor_id, age, gender FROM patients
    WHERE id = ${patientId} AND deleted_at IS NULL`;
  if (!p || !['IPD', 'Critical'].includes(String(p.status)) || (p.bed && String(p.bed).trim()) || !p.clinic_id) return null;
  const [c] = await sql`SELECT beds FROM clinics WHERE id = ${p.clinic_id}`;
  const beds: Bed[] = Array.isArray(c?.beds) ? c.beds : [];
  const name = maybeDecrypt(p.name as string | null) ?? 'A patient';
  const doctor = Number(p.attending_doctor_id) || byUserId;
  const link = `/app/patients/${p.id}`;
  if (!beds.length) return null; // no beds set up: nothing to choose from (the admit form says so)

  const taken = await sql`
    SELECT bed, ward FROM patients
    WHERE clinic_id = ${p.clinic_id} AND status IN ('IPD', 'Critical') AND bed IS NOT NULL AND id <> ${p.id} AND deleted_at IS NULL`;
  const isTaken = (b: Bed) => taken.some(t => t.bed === b.id || (t.bed === b.number && (!t.ward || t.ward === b.ward)));
  const free = beds.filter(b => b.id && !b.maintenance && !isTaken(b));
  const wanted = String(p.ward ?? '').trim().toLowerCase();
  // Their own ward first; else the best ordinary ward for them. ICU / HDU / emergency beds
  // only when nothing else is free; no children's ward for adults, no women's ward for men.
  const age = Number(p.age), male = String(p.gender ?? '').toUpperCase().startsWith('M');
  const score = (b: Bed) => {
    const w = `${b.ward ?? ''} ${b.type ?? ''}`.toLowerCase();
    if (/\b(icu|iccu|ccu|hdu|nicu|picu|sicu|micu|emergency|casualty|ot)\b/.test(w)) return 9;
    const kids = /paed|pediat|child|nicu|neonat/.test(w), women = /female|women|matern|labou?r|gyn|obst|postnatal|antenatal/.test(w), men = /\bmale\b|\bmen\b/.test(w) && !women;
    if (kids && !(age > 0 && age < 14)) return 8;
    if (!kids && age > 0 && age < 14) return 4;
    if (women && male) return 8;
    if (men && !male) return 8;
    if (/general|medicine|medical|\bward\b/.test(w) || men || women) return 0;
    return 2;
  };
  const own = wanted && wanted !== 'general' ? free.find(b => (b.ward ?? 'General').toLowerCase() === wanted) : undefined;
  const pick = own ?? [...free].sort((x, y) => score(x) - score(y))[0];

  if (!pick) {
    const n = { type: 'bed_needed', title: `No free bed for ${name}`, message: `${name} was admitted but every bed is taken. Free one or add a bed in Beds & wards, then assign it.`, link };
    await addNotification(doctor, n);
    await notifyClinicDesk(p.clinic_id as string, doctor, n);
    return null;
  }
  const ward = pick.ward || 'General';
  // Only if still without a bed (two saves at once must not give two beds).
  const [u] = await sql`
    UPDATE patients SET bed = ${pick.id!}, ward = ${ward}
    WHERE id = ${p.id} AND (bed IS NULL OR TRIM(bed) = '') RETURNING id`;
  if (!u) return null;
  const n = { type: 'bed_assigned', title: `Bed given: ${ward} · Bed ${pick.number ?? pick.id}`, message: `${name} was admitted without a bed, so Vyasa gave the first free one: ${ward}, bed ${pick.number ?? pick.id}. You can move them from Transfer.`, link };
  await addNotification(doctor, n);
  await notifyClinicDesk(p.clinic_id as string, doctor, n);
  return { bed: pick.id!, ward };
}
