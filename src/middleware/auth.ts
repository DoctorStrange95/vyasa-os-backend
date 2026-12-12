import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import sql from '../db';

export interface AuthPayload {
  userId: number;
  email: string;
  role: string;
  clinicId: string;
  name: string;
  approvalStatus?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthPayload;
    }
  }
}

// Patients, pharmacies and labs have their own accounts. They must never reach
// the clinic's records (patients, visits, billing …) through the staff API —
// only their own portal API and the sign-in endpoints.
export const PORTAL_ROLES = ['patient', 'pharmacy', 'lab'];
// '/invites': everyone can invite people to Vyasa — it only touches their own invite code.
const PORTAL_PATHS = ['/portal', '/auth', '/invites', '/push'];

// "Last seen" for the command centre — written at most every 5 minutes per person.
const seenAt = new Map<number, number>();
function touchSeen(userId: number) {
  const now = Date.now();
  if ((seenAt.get(userId) ?? 0) > now - 5 * 60_000) return;
  seenAt.set(userId, now);
  if (seenAt.size > 20_000) seenAt.clear();
  sql`UPDATE users SET last_seen_at = NOW() WHERE id = ${userId}`.catch(() => {});
}

// People whose access was turned off (by their clinic or the super admin): refused
// at once, not only when their 15-minute sign-in runs out.
const blocked = new Set<number>();
export function setBlocked(userId: number, on: boolean) { if (on) blocked.add(userId); else blocked.delete(userId); }
export async function loadBlocked(): Promise<void> {
  try { for (const r of await sql`SELECT id FROM users WHERE approval_status = 'suspended'`) blocked.add(Number(r.id)); }
  catch (e) { console.error('[blocked users]', e); }
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing token' });
    return;
  }
  const token = header.slice(7);
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET!) as AuthPayload;
    if (blocked.has(payload.userId)) { res.status(401).json({ error: 'Your access has been turned off. Contact your clinic.' }); return; }
    // The full address, so routes defined straight on the app (e.g. /auth/me/change-password) count too.
    const url = `${req.baseUrl || ''}${req.path || ''}`;
    if (PORTAL_ROLES.includes(payload.role) && !PORTAL_PATHS.some(p => url === p || url.startsWith(`${p}/`))) {
      res.status(403).json({ error: 'Not available for this account' });
      return;
    }
    req.user = { ...payload, clinicId: effectiveClinicId(payload) };
    touchSeen(payload.userId);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// A user with no clinic of their own used to carry clinicId ''. Because the
// data queries compare `clinic_id = ${clinicId}`, every such user matched every
// other one's rows — so independent solo doctors could read each other's
// patients. Falling back to a per-user value puts each of them in their own
// bucket, while doctors sharing a real clinic_id still share data as intended.
// Done here so every route is covered, including any added later.
export function effectiveClinicId(payload: AuthPayload): string {
  const id = (payload.clinicId ?? '').trim();
  return id === '' ? `solo_${payload.userId}` : id;
}

export function requireSuperAdmin(req: Request, res: Response, next: NextFunction) {
  requireAuth(req, res, () => {
    if (req.user?.role !== 'superadmin') {
      res.status(403).json({ error: 'Superadmin access required' });
      return;
    }
    next();
  });
}
