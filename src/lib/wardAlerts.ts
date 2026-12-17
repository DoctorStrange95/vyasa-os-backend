import sql from '../db';
import { notifyUser } from './realtime';
import { sendPush } from './push';
import { maybeDecrypt } from './crypto';

/**
 * A doctor started a medicine or ordered a test for an admitted patient: the
 * hospital's own pharmacy / lab (its staff and its workspace account) gets a
 * popup, a bell note and a phone alert at once.
 */
export async function alertWard(kind: 'pharmacy' | 'lab', patientId: string, what: string, by: string, heading?: string, opts?: { anyPatient?: boolean }): Promise<void> {
  try {
    const [p] = await sql`
      SELECT name, mrn, ward, clinic_id, status,
             COALESCE((SELECT b->>'number' FROM clinics c, jsonb_array_elements(COALESCE(c.beds, '[]'::jsonb)) b
                       WHERE c.id = patients.clinic_id AND b->>'id' = patients.bed LIMIT 1), bed) AS bed
      FROM patients WHERE id = ${patientId}`;
    if (!p) return;
    // OPD medicines go through "Send to pharmacy"; a doctor sending OPD tests to the clinic's own lab says anyPatient.
    if (!opts?.anyPatient && !['IPD', 'Critical'].includes(String(p.status))) return;
    const clinicId = String(p.clinic_id ?? '');
    if (!clinicId) return;
    const staffRole = kind === 'pharmacy' ? 'pharmacist' : 'labtech';
    const staff = await sql`
      SELECT id FROM users WHERE role = ${staffRole} AND approval_status = 'approved'
        AND (clinic_id = ${clinicId} OR id IN (SELECT user_id FROM staff_clinics WHERE clinic_id = ${clinicId}))`;
    const shops = await sql`
      SELECT p.user_id FROM partners p JOIN users u ON u.id = p.user_id
      WHERE p.clinic_id = ${clinicId} AND p.kind = ${kind} AND u.approval_status IN ('approved', 'pending')`;
    const where = [p.ward, p.bed && `bed ${p.bed}`].filter(Boolean).join(' · ');
    const title = heading || (kind === 'pharmacy' ? 'New medicine for a ward patient' : 'New test for a ward patient');
    const message = `${maybeDecrypt(p.name as string | null) ?? 'Patient'}${p.mrn ? ` (${p.mrn})` : ''}${where ? ` — ${where}` : ''}: ${what}${by ? ` · ${by}` : ''}`;
    const targets = [
      ...staff.map(s => ({ id: Number(s.id), link: kind === 'pharmacy' ? '/app/pharmacy' : '/app/labtech' })),
      ...shops.map(s => ({ id: Number(s.user_id), link: '/partner' })),
    ];
    for (const t of targets) {
      await sql`INSERT INTO notifications (user_id, type, title, message, entity_type, entity_id, link)
        VALUES (${t.id}, 'ward_order', ${title}, ${message}, ${kind}, ${patientId}, ${t.link})`.catch(() => {});
      notifyUser(t.id, 'notification', { type: 'ward_order', kind, title, message, link: t.link });
      void sendPush(t.id, { title, body: message.slice(0, 140), link: t.link, tag: `ward:${kind}:${patientId}` }).catch(() => {});
    }
  } catch (e) { console.warn('[ward alert]', e); }
}

/**
 * A doctor saved a ward round: the nurses of the patient's hospital get one alert
 * with what changed (medicines started, changed, held or stopped, and new orders).
 * It opens the patient's record, where the nurse already looks; nothing new to learn.
 */
export async function alertNurses(patientId: string, title: string, what: string, by: string, link: string): Promise<void> {
  try {
    const [p] = await sql`
      SELECT name, mrn, ward, clinic_id, status,
             COALESCE((SELECT b->>'number' FROM clinics c, jsonb_array_elements(COALESCE(c.beds, '[]'::jsonb)) b
                       WHERE c.id = patients.clinic_id AND b->>'id' = patients.bed LIMIT 1), bed) AS bed
      FROM patients WHERE id = ${patientId}`;
    if (!p || !['IPD', 'Critical'].includes(String(p.status))) return;
    const clinicId = String(p.clinic_id ?? '');
    if (!clinicId) return;
    const nurses = await sql`
      SELECT id FROM users WHERE role = 'nurse' AND approval_status = 'approved'
        AND (clinic_id = ${clinicId} OR id IN (SELECT user_id FROM staff_clinics WHERE clinic_id = ${clinicId}))`;
    const where = [p.ward, p.bed && `bed ${p.bed}`].filter(Boolean).join(' · ');
    const message = `${maybeDecrypt(p.name as string | null) ?? 'Patient'}${p.mrn ? ` (${p.mrn})` : ''}${where ? ` — ${where}` : ''}: ${what}${by ? ` · ${by}` : ''}`.slice(0, 900);
    for (const n of nurses) {
      const id = Number(n.id);
      await sql`INSERT INTO notifications (user_id, type, title, message, entity_type, entity_id, link)
        VALUES (${id}, 'ward_round', ${title}, ${message}, 'nurse', ${patientId}, ${link})`.catch(() => {});
      notifyUser(id, 'notification', { type: 'ward_round', kind: 'nurse', title, message, link });
      void sendPush(id, { title, body: message.slice(0, 140), link, tag: `ward:nurse:${patientId}` }).catch(() => {});
    }
  } catch (e) { console.warn('[nurse alert]', e); }
}
