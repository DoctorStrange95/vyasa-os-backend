import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import sql from '../db';
import { managerOnly, logActivity, type ActorLevel } from '../lib/partnerStaff';

export interface AuthPayload {
  userId: number;
  email: string;
  role: string;
  clinicId: string;
  name: string;
  approvalStatus?: string;
  /** Working in a clinic's own pharmacy / lab: who really is signed in, and their level there. */
  actorId?: number;
  actorName?: string;
  actorLevel?: ActorLevel;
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
// '/pro': pharmacies and labs pay for their own plan; '/announcements': popups from Vyasa.
// /calls: a phone / video consult inside Vyasa — the route lets in only that booking's doctor and patient.
const PORTAL_PATHS = ['/portal', '/auth', '/invites', '/push', '/pro', '/announcements', '/lab-bench', '/calls'];
// A clinic's lab tech works from the lab's work list (/lab-bench), which shows
// only the patient's name, age, sex, MRN and bed. The rest of the record —
// consultations, prescriptions, nursing, bills, admissions — is not theirs.
// (/patients and /labs limit them inside the routes.)
const LABTECH_BLOCKED = ['/visits', '/vitals', '/prescriptions', '/discharge', '/ipd', '/referrals', '/patient-files',
  '/nursing-notes', '/mar', '/billing', '/appointments', '/booking-requests', '/care-requests', '/ward-supplies'];
// A doctor whose registration is waiting or was not accepted reaches only their
// application: see why, fix the details, send a certificate, apply again.
const DOCTOR_ROLES_NEEDING_APPROVAL = ['clinic_admin', 'doctor'];
const APPLICATION_PATHS = ['/auth/me', '/auth/registration-certificate', '/auth/reapply', '/auth/set-login', '/auth/logout', '/notifications',
  // A referral link opened by a doctor whose registration is still being checked is kept for them.
  '/referrals/claim'];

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
    if (blocked.has(payload.userId) || (payload.actorId && blocked.has(payload.actorId))) { res.status(401).json({ error: 'Your access has been turned off. Contact your clinic.' }); return; }
    // The full address, so routes defined straight on the app (e.g. /auth/me/change-password) count too.
    const url = `${req.baseUrl || ''}${req.path || ''}`;
    if (PORTAL_ROLES.includes(payload.role) && !PORTAL_PATHS.some(p => url === p || url.startsWith(`${p}/`))) {
      res.status(403).json({ error: 'Not available for this account' });
      return;
    }
    if (payload.role === 'labtech' && LABTECH_BLOCKED.some(p => url === p || url.startsWith(`${p}/`))) {
      res.status(403).json({ error: 'Not available for lab staff' });
      return;
    }
    if (DOCTOR_ROLES_NEEDING_APPROVAL.includes(payload.role) && (payload.approvalStatus === 'pending' || payload.approvalStatus === 'rejected')
        && !APPLICATION_PATHS.some(p => url === p || url.startsWith(`${p}/`))) {
      res.status(403).json({ error: 'Your registration is being checked', approvalStatus: payload.approvalStatus });
      return;
    }
    if (payload.actorLevel === 'staff' && managerOnly(req.method, url)) {
      res.status(403).json({ error: 'Only the clinic owner or manager can do this' });
      return;
    }
    if (payload.actorId && req.method !== 'GET') logActivity(req, res, payload.userId, payload.actorId, payload.actorName ?? '');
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
