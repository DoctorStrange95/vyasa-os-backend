import sql from '../db';
import { notifyUser } from './realtime';
import { sendPush } from './push';

/**
 * A notification that stays in the doctor's bell until they clear it (new
 * booking, reports from a patient, a patient says they paid …). Also nudges an
 * open app to refresh its bell at once. Never throws — a notification must not
 * break the action that caused it.
 */
export async function addNotification(userId: number, n: {
  type: string; title: string; message: string; entityType?: string; entityId?: string; link?: string;
}): Promise<void> {
  try {
    await sql`
      INSERT INTO notifications (user_id, type, title, message, entity_type, entity_id, link)
      VALUES (${userId}, ${n.type}, ${n.title.slice(0, 200)}, ${n.message.slice(0, 500)}, ${n.entityType ?? ''}, ${n.entityId ?? ''}, ${n.link ?? null})`;
    notifyUser(userId, 'notification', { type: n.type });
    // And on their phone / computer, even when Vyasa is closed (not for campaigns).
    const push = pushText(n);
    if (push) void sendPush(userId, { ...push, link: n.link ?? '/', tag: `${n.type}:${n.entityId ?? ''}` });
  } catch (e) { console.error('[notification]', e); }
}

/**
 * What a push alert says. Lock screens are visible to anyone nearby, so alerts
 * never include a patient's name or problem — the details are inside Vyasa.
 */
function pushText(n: { type: string; title: string; message: string }): { title: string; body: string; urgent?: boolean } | null {
  switch (n.type) {
    case 'campaign': return null;
    case 'booking_request': return { title: 'New booking request', body: 'Tap to see it and confirm a time', urgent: true };
    case 'care_expired': return { title: 'No doctor could take your request', body: 'Search again in one tap — your details are kept', urgent: true };
    case 'care_stopped': return { title: 'Your search for a doctor was stopped', body: 'Search again in one tap — your details are kept' };
    case 'care_no_doctor': return { title: 'No clinic doctor has accepted yet', body: 'Talk to a doctor on a call, or call a clinic near you' };
    case 'care_desk_booked': return { title: 'Your front desk booked a patient for you', body: 'Tap to see the time' };
    case 'care_request_desk': return { title: 'A patient nearby needs a doctor', body: 'Tap to give them a time with your doctor', urgent: true };
    case 'payment_reported': return { title: 'A patient says they paid', body: 'Check and confirm to release the prescription' };
    case 'patient_files': return { title: 'A patient sent reports', body: 'Tap to view them before the visit' };
    case 'invite': return { title: n.title, body: n.message };
    case 'partner_update': return { title: n.title, body: n.message || 'Tap to open' };
    case 'partner_link': return { title: n.title, body: n.message || 'Tap to open' };
    case 'clinic_partner_status': return { title: n.title, body: 'Tap to open' };
    case 'clinic_partner_order': return { title: n.title, body: 'Tap to send a quote', urgent: true };
    // Lock screens: no names. The doctor's side and the patient's side say the same plain thing.
    case 'booking_cancelled': return { title: 'A booking was cancelled', body: 'Tap to see which one' };
    case 'bed_assigned': return { title: n.title, body: n.message };
    case 'bed_needed': return { title: n.title, body: n.message, urgent: true };
    case 'order_update': return { title: n.title, body: 'Tap to see your order' };
    case 'followup_reminder': return { title: 'Your follow-up visit is due', body: 'Tap to book a time with your doctor' };
    default: return { title: 'New update in Vyasa', body: 'Tap to open' };
  }
}

/**
 * A clinic's front desk: reception, managers / admins and the clinic owner —
 * the people who confirm bookings — except the person already told.
 */
export async function notifyClinicDesk(clinicId: string | null | undefined, exceptUserId: number, n: Parameters<typeof addNotification>[1]): Promise<void> {
  if (!clinicId) return;
  try {
    const desk = await sql`
      SELECT DISTINCT u.id FROM users u
      WHERE u.id <> ${exceptUserId} AND u.approval_status = 'approved'
        AND (
          (u.role IN ('receptionist', 'clinic_manager', 'admin') AND u.clinic_id = ${clinicId})
          OR u.id = (SELECT owner_id FROM clinics WHERE id = ${clinicId})
          OR (u.role IN ('clinic_manager', 'admin') AND u.org_id IS NOT NULL
              AND u.org_id IN (SELECT o.id FROM organizations o JOIN clinics c ON c.owner_id = o.owner_id WHERE c.id = ${clinicId}))
        )`;
    for (const d of desk) await addNotification(Number(d.id), n);
  } catch (e) { console.error('[clinic desk notify]', e); }
}
