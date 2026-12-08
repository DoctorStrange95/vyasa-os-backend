import sql from '../db';
import { notifyUser } from './realtime';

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
  } catch (e) { console.error('[notification]', e); }
}
