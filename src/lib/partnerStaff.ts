import { Request, Response } from 'express';
import sql from '../db';

// ─── People working in a clinic's own pharmacy / lab ─────────────────────────
// Clinic staff open the clinic's pharmacy or lab from their own account. The
// session then carries who they really are (the "actor") and their level:
//   manager — the clinic's owner, clinic admin or clinic manager: everything.
//   staff   — pharmacist, lab tech, other doctors: the day-to-day work only.
// Changes that could harm the shop (its profile and licence, prices, voiding
// bills, deleting or adjusting stock, accepting doctors, sales figures) are for
// managers. Every change made through a clinic session is logged with the name
// of the person who made it, so the owner can see who did what.

export type ActorLevel = 'manager' | 'staff';
export const MANAGER_ROLES = ['clinic_admin', 'clinic_manager'];
export const USE_ROLES: Record<'pharmacy' | 'lab', string[]> = {
  pharmacy: ['clinic_admin', 'clinic_manager', 'doctor', 'pharmacist'],
  lab: ['clinic_admin', 'clinic_manager', 'doctor', 'labtech'],
};

/** The clinics this person works in. */
export async function myClinics(userId: number): Promise<string[]> {
  const rows = await sql`
    SELECT doctor_clinics(${userId}::int) AS id
    UNION SELECT clinic_id FROM users WHERE id = ${userId} AND COALESCE(clinic_id, '') <> ''
    UNION SELECT id FROM clinics WHERE owner_id = ${userId}`;
  return [...new Set(rows.map(r => String(r.id)).filter(Boolean))];
}

/**
 * This person's level in the clinic's pharmacy / lab — or null if they may no
 * longer work in it (left the clinic, access turned off, role changed).
 */
export async function actorLevel(actorId: number, partnerUserId: number): Promise<ActorLevel | null> {
  const [row] = await sql`
    SELECT u.role, u.approval_status, p.kind, p.clinic_id,
      EXISTS (SELECT 1 FROM clinics c WHERE c.id = p.clinic_id AND c.owner_id = u.id) AS owner
    FROM users u, partners p
    WHERE u.id = ${actorId} AND p.user_id = ${partnerUserId} AND p.clinic_id IS NOT NULL`;
  if (!row || ['suspended', 'rejected', 'deleted'].includes(String(row.approval_status ?? ''))) return null;
  if (row.owner) return 'manager';
  if (!USE_ROLES[row.kind as 'pharmacy' | 'lab']?.includes(String(row.role))) return null;
  if (!(await myClinics(actorId)).includes(String(row.clinic_id))) return null;
  return MANAGER_ROLES.includes(String(row.role)) ? 'manager' : 'staff';
}

// ─── What staff may not do ───────────────────────────────────────────────────
const MANAGER_ONLY: [string, RegExp][] = [
  ['PATCH', /^\/portal\/partner$/],                              // shop profile, licence, lab test prices
  ['POST', /^\/portal\/partner\/resubmit$/],                     // sending the licence for review again
  ['POST', /^\/portal\/partner-links\/setup$/],                  // password & licence
  ['POST', /^\/portal\/partner-links\/ask$/],                    // asking a doctor to work together
  ['POST', /^\/portal\/partner-links\/[^/]+\/(accept|decline)$/],
  ['GET', /^\/portal\/partner\/analytics$/],                     // sales figures
  ['GET', /^\/portal\/partner\/activity$/],
  ['PUT', /^\/portal\/partner\/bill\/settings$/],
  ['POST', /^\/portal\/partner\/bills\/[^/]+\/void$/],
  ['PATCH', /^\/portal\/partner\/items\/[^/]+$/],                // prices / MRP
  ['DELETE', /^\/portal\/partner\/items\/[^/]+$/],
  ['POST', /^\/portal\/partner\/stock\/adjust$/],                // write-offs, count corrections
  ['PATCH', /^\/portal\/partner\/suppliers\/[^/]+$/],
  ['DELETE', /^\/portal\/partner\/suppliers\/[^/]+$/],
];

/** Staff can't do this in the clinic's pharmacy / lab. */
export function managerOnly(method: string, url: string): boolean {
  if (method !== 'GET' && (url === '/auth/me' || url.startsWith('/auth/me/'))) return true; // account, password
  if (method !== 'GET' && url.startsWith('/invites')) return true;
  return MANAGER_ONLY.some(([m, re]) => m === method && re.test(url));
}

// ─── Who did what ────────────────────────────────────────────────────────────
const LABELS: [string, RegExp, string | ((b: Record<string, unknown>) => string)][] = [
  ['POST', /^\/portal\/partner\/orders\/[^/]+\/respond$/, b => ({ quote: 'Sent a price for an order', accept: 'Accepted a doctor\'s order', decline: 'Turned down an order' } as Record<string, string>)[String(b.action)] ?? 'Replied to an order'],
  ['POST', /^\/portal\/partner\/orders\/[^/]+\/status$/, b => `Marked an order ${String(b.status ?? '').replace(/_/g, ' ')}`],
  ['POST', /^\/portal\/partner\/orders\/[^/]+\/report$/, 'Uploaded a lab report'],
  ['POST', /^\/portal\/partner\/orders\/[^/]+\/pick$/, 'Picked medicines for an order from stock'],
  ['POST', /^\/portal\/partner\/bills$/, 'Made a bill'],
  ['POST', /^\/portal\/partner\/bills\/[^/]+\/void$/, 'Voided a bill'],
  ['PUT', /^\/portal\/partner\/bill\/settings$/, 'Changed bill settings'],
  ['POST', /^\/portal\/partner\/stock\/receive$/, 'Received stock'],
  ['POST', /^\/portal\/partner\/stock\/adjust$/, 'Adjusted stock'],
  ['POST', /^\/portal\/partner\/items$/, 'Added a medicine'],
  ['PATCH', /^\/portal\/partner\/items\/[^/]+$/, 'Edited a medicine'],
  ['DELETE', /^\/portal\/partner\/items\/[^/]+$/, 'Deleted a medicine'],
  ['POST', /^\/portal\/partner\/suppliers$/, 'Added a supplier'],
  ['PATCH', /^\/portal\/partner\/suppliers\/[^/]+$/, 'Edited a supplier'],
  ['DELETE', /^\/portal\/partner\/suppliers\/[^/]+$/, 'Deleted a supplier'],
  ['POST', /^\/portal\/partner\/indents$/, 'Made an indent'],
  ['PATCH', /^\/portal\/partner\/indents\/[^/]+$/, 'Edited an indent'],
  ['POST', /^\/portal\/partner\/indents\/[^/]+\/send$/, 'Sent an indent'],
  ['POST', /^\/portal\/partner\/indents\/[^/]+\/cancel$/, 'Cancelled an indent'],
  ['POST', /^\/portal\/partner\/indents\/[^/]+\/receive$/, 'Received an indent'],
  ['PATCH', /^\/portal\/partner$/, 'Edited the shop profile / prices'],
  ['POST', /^\/portal\/partner-links\/setup$/, 'Changed the password / licence'],
  ['POST', /^\/portal\/partner-links\/ask$/, 'Asked a doctor to work together'],
  ['POST', /^\/portal\/partner-links\/[^/]+\/accept$/, 'Accepted a doctor'],
  ['POST', /^\/portal\/partner-links\/[^/]+\/decline$/, 'Declined a doctor'],
  ['POST', /^\/portal\/partner-links\/[^/]+\/book$/, 'Booked a visit for a patient'],
];

/** After a change made through a clinic session succeeds, note who made it. */
export function logActivity(req: Request, res: Response, partnerId: number, actorId: number, actorName: string): void {
  const url = `${req.baseUrl || ''}${req.path || ''}`;
  const hit = LABELS.find(([m, re]) => m === req.method && re.test(url));
  if (!hit) return;
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const what = typeof hit[2] === 'function' ? hit[2](body) : hit[2];
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    sql`INSERT INTO partner_activity (partner_id, actor_id, actor_name, what) VALUES (${partnerId}, ${actorId}, ${actorName.slice(0, 120)}, ${what})`
      .catch(e => console.error('[partner activity]', e));
  });
}
