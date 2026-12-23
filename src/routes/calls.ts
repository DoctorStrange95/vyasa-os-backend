import { Router, Request, Response } from 'express';
import sql from '../db';
import { requireAuth } from '../middleware/auth';
import { notifyUser } from '../lib/realtime';
import { sendPush } from '../lib/push';
import { callPath } from '../lib/calls';

// ─── Calls inside Vyasa ───────────────────────────────────────────────────────
// A phone / video consult happens in the browser, doctor to patient, with no
// phone numbers shared. The call itself goes directly between the two devices
// (WebRTC); this route only tells each side how to reach the other, over the
// live connection both already have open (Socket.io, user:<id>).
// Who may join: the booking's doctor, and the patient account that booked it
// (once confirmed, and paid if the doctor asked for payment first).
const router = Router();
router.use(requireAuth);

type Party = { role: 'doctor' | 'patient'; otherId: number; otherName: string; myName: string; mode: 'phone' | 'video'; bookingId: number; date: string; time: string; patientName: string; appointmentId: string | null; patientId: string | null;
  /** The doctor has written the prescription. */ consulted: boolean;
  /** A call is in progress (connected, not ended). */ live: boolean };

async function party(room: string, userId: number): Promise<Party | { error: string; status: number }> {
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(room)) return { error: 'This call link is not valid', status: 404 };
  const [b] = await sql`
    SELECT b.id, b.doctor_id, b.account_id, b.consultation_type, b.status, b.patient_name, b.preferred_date, b.preferred_time, b.appointment_id,
           (SELECT a.patient_id FROM appointments a WHERE a.id = b.appointment_id) AS patient_id,
           (SELECT a.status FROM appointments a WHERE a.id = b.appointment_id) AS appt_status,
           (b.call_live_at IS NOT NULL AND b.call_live_at > NOW() - INTERVAL '3 hours' AND (b.call_ended_at IS NULL OR b.call_ended_at < b.call_live_at)) AS call_live,
           COALESCE(NULLIF(p.doctor_name, ''), d.name) AS doctor_name,
           (SELECT a.payment_status IN ('requested', 'reported') AND a.pay_first_amount IS NOT NULL
              FROM appointments a WHERE a.id = b.appointment_id) AS pay_pending
    FROM booking_requests b
    JOIN users d ON d.id = b.doctor_id
    LEFT JOIN pad_settings p ON p.user_id = b.doctor_id
    WHERE b.call_room = ${room}`;
  if (!b) return { error: 'This call link is not valid', status: 404 };
  const mode = b.consultation_type === 'video' ? 'video' : 'phone';
  const doctor = `Dr. ${String(b.doctor_name ?? '').replace(/^\s*dr\.?\s*/i, '')}`;
  const patient = String(b.patient_name ?? 'Patient');
  const base = { mode, bookingId: Number(b.id), date: String(b.preferred_date ?? ''), time: String(b.preferred_time ?? ''), patientName: String(b.patient_name ?? ''),
    appointmentId: (b.appointment_id as string | null) ?? null, patientId: (b.patient_id as string | null) ?? null,
    consulted: b.appt_status === 'completed', live: !!b.call_live } as const;
  if (Number(b.doctor_id) === userId) {
    if (!b.account_id) return { error: 'This patient booked without a Vyasa account — call them by phone instead.', status: 409 };
    return { ...base, role: 'doctor', otherId: Number(b.account_id), otherName: patient, myName: doctor };
  }
  if (Number(b.account_id) === userId) {
    if (b.status !== 'confirmed') return { error: 'This consultation is not confirmed yet.', status: 409 };
    // A fee asked for during a call (the doctor saved the prescription mid-call) doesn't cut the call off.
    if (b.pay_pending && !b.call_live) return { error: 'The doctor asked for payment before the consultation — pay first, then join.', status: 409 };
    return { ...base, role: 'patient', otherId: Number(b.doctor_id), otherName: doctor, myName: patient };
  }
  return { error: 'This call is for someone else.', status: 403 };
}

/** How the two devices reach each other: STUN always; Cloudflare TURN (relay) when its key is set. */
async function iceServers(userId: number): Promise<RTCIceServerLike[]> {
  const stun: RTCIceServerLike[] = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  const id = process.env.TURN_KEY_ID, token = process.env.TURN_KEY_API_TOKEN;
  if (!id || !token) return stun;
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${id}/credentials/generate-ice-servers`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 4 * 3600, customIdentifier: `u${userId}` }),
    });
    if (!r.ok) { console.error('[calls] TURN credentials', r.status); return stun; }
    const j = await r.json() as { iceServers?: RTCIceServerLike[] };
    return j.iceServers?.length ? j.iceServers : stun;
  } catch (e) { console.error('[calls] TURN credentials', e); return stun; }
}
type RTCIceServerLike = { urls: string | string[]; username?: string; credential?: string };

/** After a call: whether the prescription has been written ("Consulted") or not yet ("Call ended"). */
router.get('/:room/status', async (req: Request, res: Response) => {
  try {
    const p = await party(String(req.params.room), req.user!.userId);
    if ('error' in p) { res.status(p.status).json({ error: p.error }); return; }
    res.json({ consulted: p.consulted, live: p.live, patientId: p.role === 'doctor' ? p.patientId : null });
  } catch (e) { console.error('[calls status]', e); res.status(500).json({ error: 'Could not check' }); }
});

router.get('/:room', async (req: Request, res: Response) => {
  try {
    const p = await party(String(req.params.room), req.user!.userId);
    if ('error' in p) { res.status(p.status).json({ error: p.error }); return; }
    // Consulted (prescription written) and no call going on: the call is closed. A call in progress
    // stays open — the doctor often writes and sends the prescription while still talking.
    if (p.consulted && !p.live) {
      res.status(410).json({ error: p.role === 'doctor'
        ? 'This consultation is done — the prescription has been written. For a follow-up, book a new consultation.'
        : 'This consultation is done. Your prescription is in My records.' });
      return;
    }
    res.json({ role: p.role, mode: p.mode, otherName: p.otherName, patientName: p.patientName, date: p.date, time: p.time,
      // The doctor's "Write prescription" after the call opens this patient's consultation.
      patientId: p.role === 'doctor' ? p.patientId : null, iceServers: await iceServers(req.user!.userId) });
  } catch (e) { console.error('[calls get]', e); res.status(500).json({ error: 'Could not open the call' }); }
});

const TYPES = new Set(['hello', 'hello-back', 'offer', 'answer', 'ice', 'bye']);
const rung = new Map<string, number>(); // one "calling you" alert per room and side every minute

/** Pass one message to the other side (only to them, and only between this booking's two people). */
router.post('/:room/signal', async (req: Request, res: Response) => {
  try {
    const room = String(req.params.room);
    const type = String(req.body?.type ?? '');
    const sid = String(req.body?.sid ?? '').slice(0, 40);
    const to = req.body?.to == null ? null : String(req.body.to).slice(0, 40);
    const data = req.body?.data ?? null;
    if (!TYPES.has(type) || !sid) { res.status(400).json({ error: 'Bad message' }); return; }
    if (JSON.stringify(data ?? '').length > 30_000) { res.status(413).json({ error: 'Too large' }); return; }
    const p = await party(room, req.user!.userId);
    if ('error' in p) { res.status(p.status).json({ error: p.error }); return; }
    notifyUser(p.otherId, 'call_signal', { room, from: p.role, name: p.myName, type, sid, to, data, mode: p.mode });
    // Who is in the call screen (for the team's Live view): refreshed while they wait, cleared when they leave.
    if (type === 'hello' || type === 'hello-back') {
      if (p.role === 'doctor') await sql`UPDATE booking_requests SET call_doctor_seen_at = NOW() WHERE id = ${p.bookingId}`;
      else await sql`UPDATE booking_requests SET call_patient_seen_at = NOW() WHERE id = ${p.bookingId}`;
    } else if (type === 'bye') {
      if (p.role === 'doctor') await sql`UPDATE booking_requests SET call_doctor_seen_at = NULL WHERE id = ${p.bookingId}`;
      else await sql`UPDATE booking_requests SET call_patient_seen_at = NULL WHERE id = ${p.bookingId}`;
    }
    // Joining rings the other side's phone too, when Vyasa isn't open there.
    if (type === 'hello') {
      const key = `${room}:${p.role}`;
      if ((rung.get(key) ?? 0) < Date.now() - 60_000) {
        if (rung.size > 2000) for (const [k, t] of rung) if (t < Date.now() - 60_000) rung.delete(k);
        rung.set(key, Date.now());
        const how = p.mode === 'video' ? 'video' : 'voice';
        if (p.role === 'doctor') {
          void sendPush(p.otherId, { title: `${p.myName} is calling you on Vyasa`, body: `Tap to join the ${how} call`, link: callPath(room), tag: `call:${room}`, urgent: true });
        } else {
          void sendPush(p.otherId, { title: 'Your patient is waiting in the call', body: `Tap to join the ${how} call on Vyasa`, link: callPath(room), tag: `call:${room}`, urgent: true });
        }
      }
    }
    res.json({ ok: true });
  } catch (e) { console.error('[calls signal]', e); res.status(500).json({ error: 'Could not reach the other side' }); }
});

/**
 * The doctor's side reports the call: connected (the OPD shows "With the doctor"),
 * then ended with its length (the booking shows "Consulted on call"). The visit
 * itself is completed when the prescription is saved, as for any consult — that
 * is also when payment is asked for and the prescription held until paid.
 */
router.post('/:room/state', async (req: Request, res: Response) => {
  try {
    const p = await party(String(req.params.room), req.user!.userId);
    if ('error' in p) { res.status(p.status).json({ error: p.error }); return; }
    if (p.role !== 'doctor') { res.json({ ok: true }); return; }
    const event = String(req.body?.event ?? '');
    if (event === 'connected') {
      await sql`UPDATE booking_requests SET call_started_at = COALESCE(call_started_at, NOW()), call_live_at = NOW() WHERE id = ${p.bookingId}`;
      if (p.appointmentId) await sql`UPDATE appointments SET status = 'in-consult' WHERE id = ${p.appointmentId} AND status IN ('scheduled', 'confirmed', 'checked-in')`;
    } else if (event === 'ended') {
      const secs = Math.max(0, Math.min(6 * 3600, Math.round(Number(req.body?.secs) || 0)));
      await sql`UPDATE booking_requests SET call_secs = GREATEST(COALESCE(call_secs, 0), ${secs}), call_ended_at = NOW() WHERE id = ${p.bookingId}`;
    } else { res.status(400).json({ error: 'Bad event' }); return; }
    res.json({ ok: true });
  } catch (e) { console.error('[calls state]', e); res.status(500).json({ error: 'Could not save' }); }
});

export default router;
