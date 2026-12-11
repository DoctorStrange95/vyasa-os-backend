import { randomInt } from 'crypto';
import sql from '../db';
import { addNotification } from './notify';

// ─── Invite & Recommend ──────────────────────────────────────────────────────
// Every user has one personal code (e.g. ROSH4K). A new account opened from
// someone's link remembers who invited it — once, at sign-up, decided here on
// the server. Patients who join stay anonymous to whoever invited them.

const SAFE = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O, 1/I/L
const DOCTOR_ROLES = ['doctor', 'clinic_admin'];
const PORTAL_LINK: Record<string, string> = { patient: '/patient/invite', pharmacy: '/partner/invite', lab: '/partner/invite' };

export const inviteLinkFor = (role: string) => PORTAL_LINK[role] ?? '/app/invite';
export const cleanCode = (v: unknown) => (typeof v === 'string' ? v.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) : '');

function makeCode(name: string, extra: number): string {
  const letters = name.replace(/^\s*(dr\.?\s+)+/i, '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4).padEnd(4, 'V');
  let tail = '';
  for (let i = 0; i < 2 + extra; i++) tail += SAFE[randomInt(SAFE.length)];
  return letters + tail;
}

/** This user's code, made the first time it is asked for. */
export async function ensureRefCode(userId: number): Promise<string> {
  const [u] = await sql`SELECT ref_code, name FROM users WHERE id = ${userId}`;
  if (!u) throw new Error('No such user');
  if (u.ref_code) return String(u.ref_code);
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = makeCode(String(u.name ?? ''), attempt < 4 ? 0 : 2);
    try {
      const [set] = await sql`UPDATE users SET ref_code = ${code} WHERE id = ${userId} AND ref_code IS NULL RETURNING ref_code`;
      if (set) return String(set.ref_code);
      const [again] = await sql`SELECT ref_code FROM users WHERE id = ${userId}`; // set at the same moment elsewhere
      if (again?.ref_code) return String(again.ref_code);
    } catch (e) {
      if ((e as { code?: string }).code !== '23505') throw e; // taken — try another
    }
  }
  throw new Error('Could not create an invite code');
}

const display = (name: string, role: string) =>
  (DOCTOR_ROLES.includes(role) && !/^\s*dr\b/i.test(name) ? `Dr ${name}` : name);

/**
 * A brand-new account came from an invite link: remember who invited it and
 * tell them. Never throws — sign-up must not fail because of an invite.
 */
export async function creditSignup(newUserId: number, rawCode: unknown, rawSource?: unknown): Promise<void> {
  const code = cleanCode(rawCode);
  if (code.length < 4) return;
  try {
    const [ref] = await sql`SELECT id, role FROM users WHERE ref_code = ${code} AND approval_status NOT IN ('rejected', 'suspended')`;
    if (!ref || Number(ref.id) === newUserId) return;
    const [joined] = await sql`
      UPDATE users SET referred_by = ${ref.id}, referred_at = NOW(), referred_source = ${rawSource === 'rx' ? 'rx' : 'link'}
      WHERE id = ${newUserId} AND referred_by IS NULL AND created_at > NOW() - INTERVAL '1 day'
      RETURNING name, role`;
    if (!joined) return;
    const role = String(joined.role);
    const name = display(String(joined.name ?? ''), role);
    const n = role === 'patient'
      ? { title: 'Someone you invited joined Vyasa 🎉', message: 'Thank you for telling people about Vyasa.' }
      : DOCTOR_ROLES.includes(role)
        ? { title: `${name} signed up from your invite 🎉`, message: "We're checking their registration — we'll tell you when they're approved." }
        : role === 'pharmacy' || role === 'lab'
          ? { title: `${name} signed up from your invite 🎉`, message: "We're checking their details — we'll tell you when they're approved." }
          : { title: `${name} joined Vyasa from your invite 🎉`, message: 'Thank you for inviting them.' };
    await addNotification(Number(ref.id), { type: 'invite', ...n, entityType: 'invite', entityId: String(newUserId), link: inviteLinkFor(String(ref.role)) });
  } catch (e) { console.error('[invite credit]', e); }
}

/** Someone who was invited has just been approved: good news for whoever invited them. */
export async function creditApproval(userId: number): Promise<void> {
  try {
    const [u] = await sql`
      SELECT u.name, u.role, r.id AS ref_id, r.role AS ref_role FROM users u JOIN users r ON r.id = u.referred_by
      WHERE u.id = ${userId}`;
    if (!u) return;
    const name = display(String(u.name ?? ''), String(u.role));
    await addNotification(Number(u.ref_id), {
      type: 'invite', title: `${name} is now on Vyasa ✅`, message: 'Your invite worked — thank you for growing the network.',
      entityType: 'invite', entityId: String(userId), link: inviteLinkFor(String(u.ref_role)),
    });
  } catch (e) { console.error('[invite approval]', e); }
}
