import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { drName } from '../lib/mailer';
import { randomUUID } from 'crypto';
import { ensurePatient } from '../lib/ensurePatient';
import { fileLink, storageReady } from '../lib/storage';

type Row = Record<string, any>;
const t = (v: unknown, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : typeof v === 'number' ? String(v) : '');
const list = (v: unknown, max: number): Row[] => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object').slice(0, max) : []);

/**
 * What the referring doctor sends along — only what they ticked, and only with
 * the patient's agreement: the latest note, the medicines, the vitals, the lab
 * results, and chosen documents (opened through the referral, nothing else of
 * the record).
 */
function cleanPacket(p: unknown): Row | null {
  if (!p || typeof p !== 'object') return null;
  const x = p as Row;
  const out: Row = {};
  if (x.note && typeof x.note === 'object') {
    const n = x.note as Row;
    out.note = { date: t(n.date, 40), complaint: t(n.complaint, 1000), history: t(n.history, 2000), exam: t(n.exam, 2000), diagnosis: t(n.diagnosis, 500), advice: t(n.advice, 1000) };
  }
  const meds = list(x.meds, 40).map(m => ({ drug: t(m.drug, 200), dose: t(m.dose, 80), frequency: t(m.frequency, 60), duration: t(m.duration, 60), by: t(m.by, 120) })).filter(m => m.drug);
  if (meds.length) out.meds = meds;
  if (x.vitals && typeof x.vitals === 'object') {
    const v = x.vitals as Row;
    out.vitals = Object.fromEntries(['at', 'bp', 'pulse', 'temp', 'spo2', 'weight', 'sugar'].map(k => [k, t(v[k], 40)]).filter(([, val]) => val));
  }
  const labs = list(x.labs, 40).map(l => ({ test: t(l.test, 200), result: t(l.result, 300), date: t(l.date, 40) })).filter(l => l.test);
  if (labs.length) out.labs = labs;
  return Object.keys(out).length ? out : null;
}

/** The specialist's reply: what they found and changed, and who follows the patient up next. */
function cleanReply(b: Row): Row {
  const by = ['back', 'me', 'both'].includes(String(b.followUpBy)) ? String(b.followUpBy) : 'back';
  return {
    visitId: t(b.visitId, 120), diagnosis: t(b.diagnosis, 500), summary: t(b.summary, 3000), advice: t(b.advice, 1500),
    meds: list(b.meds, 40).map(m => ({ drug: t(m.drug, 200), dose: t(m.dose, 80), route: t(m.route, 40), frequency: t(m.frequency, 60), duration: t(m.duration, 60), instructions: t(m.instructions, 300) })).filter(m => m.drug),
    tests: t(b.tests, 1000), followUp: t(b.followUp, 100), followUpBy: by,
  };
}

const router = Router();
router.use(requireAuth);

// Helper: create a notification
async function notify(userId: number, type: string, title: string, message: string, entityType: string, entityId: string) {
  await sql`
    INSERT INTO notifications (user_id, type, title, message, entity_type, entity_id)
    VALUES (${userId}, ${type}, ${title}, ${message}, ${entityType}, ${entityId})
  `.catch(() => {}); // never block on notification failure
}

function toApi(r: Row, userId: number) {
  const mine = Number(r.referring_doctor_id) === userId;
  const open = mine || r.status === 'accepted';
  const packet = (r.packet ?? null) as Row | null;
  const files = Array.isArray(packet?.files) ? packet!.files as Row[] : [];
  return {
    id: r.id,
    referringDoctorId: r.referring_doctor_id, referringDoctorName: r.referring_doctor_name,
    referringDoctorSpecialty: r.referring_doctor_specialty, referringDoctorPhoto: r.referring_doctor_photo,
    receivingDoctorId: r.receiving_doctor_id, receivingDoctorName: r.receiving_doctor_name,
    receivingDoctorSpecialty: r.receiving_doctor_specialty, receivingDoctorPhoto: r.receiving_doctor_photo,
    // Each doctor sees their own record of the patient, never the other's.
    patientId: mine ? r.patient_id : (r.receiving_patient_id ?? null),
    patientName: r.patient_name, patientAge: r.patient_age, patientGender: r.patient_gender, patientPhone: r.patient_phone,
    reason: r.reason, notes: r.notes, clinicalInfo: r.clinical_info,
    urgency: r.urgency, status: r.status, declinedReason: r.declined_reason,
    createdAt: r.created_at, acceptedAt: r.accepted_at, declinedAt: r.declined_at,
    consent: !!r.consent,
    // The specialist opens what was sent once they accept; before that, only what is there.
    packet: open && packet ? { ...packet, files } : null,
    sentAlong: packet ? { note: !!packet.note, meds: (packet.meds ?? []).length, vitals: !!packet.vitals, labs: (packet.labs ?? []).length, files: files.length } : null,
    reply: r.reply ?? null, repliedAt: r.replied_at ?? null,
  };
}

// ─── GET /referrals — list referrals (sent + received) ───────────────────────
router.get('/', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  // The Neon driver can't nest sql`` fragments (they arrive as "$2" and break
  // the query), so the filters are fixed conditions with plain values.
  const dir = typeof req.query.direction === 'string' ? req.query.direction : '';
  const st = typeof req.query.status === 'string' && req.query.status ? req.query.status : null;

  try {
    const rows = await sql`
      SELECT r.*,
        u_ref.name AS referring_doctor_name,
        u_ref.specialty AS referring_doctor_specialty,
        u_ref.profile_photo_url AS referring_doctor_photo,
        u_rec.name AS receiving_doctor_name,
        u_rec.specialty AS receiving_doctor_specialty,
        u_rec.profile_photo_url AS receiving_doctor_photo
      FROM referrals r
      JOIN users u_ref ON u_ref.id = r.referring_doctor_id
      JOIN users u_rec ON u_rec.id = r.receiving_doctor_id
      WHERE (
        (${dir} = 'sent' AND r.referring_doctor_id = ${userId})
        OR (${dir} = 'received' AND r.receiving_doctor_id = ${userId})
        OR (${dir} NOT IN ('sent', 'received') AND (r.referring_doctor_id = ${userId} OR r.receiving_doctor_id = ${userId}))
      )
      AND (${st}::text IS NULL OR r.status = ${st}::text)
      ORDER BY r.created_at DESC
      LIMIT 100
    `;

    res.json(rows.map(r => toApi(r, userId)));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── POST /referrals — create a referral ─────────────────────────────────────
router.post('/', async (req: Request, res: Response) => {
  const referringDoctorId = req.user!.userId;
  const {
    receivingDoctorId, patientId, patientName, patientAge, patientGender,
    patientPhone, reason, notes, clinicalInfo, urgency,
  } = req.body;
  const packet = cleanPacket(req.body?.packet);
  const fileIds = (Array.isArray(req.body?.fileIds) ? req.body.fileIds as unknown[] : []).map(x => t(x, 120)).filter(Boolean).slice(0, 20);
  const consent = req.body?.consent === true;

  if (!receivingDoctorId || !patientName?.trim() || !reason?.trim()) {
    return res.status(400).json({ error: 'receivingDoctorId, patientName, and reason are required' });
  }
  if (Number(receivingDoctorId) === referringDoctorId) {
    return res.status(400).json({ error: 'Cannot refer a patient to yourself' });
  }

  try {
    // Verify receiving doctor exists and is approved
    const [recDoc] = await sql`
      SELECT id, name, specialty FROM users
      WHERE id = ${Number(receivingDoctorId)} AND approval_status = 'approved'
        AND role IN ('doctor', 'clinic_admin')
    `;
    if (!recDoc) return res.status(404).json({ error: 'Receiving doctor not found' });

    const [refDoc] = await sql`SELECT name FROM users WHERE id = ${referringDoctorId}`;

    // Anything sent along needs the patient's agreement, and comes from this doctor's own record of them.
    if ((packet || fileIds.length) && !consent) return res.status(400).json({ error: 'Confirm the patient agreed to share these with the other doctor' });
    let files: Row[] = [];
    if (fileIds.length) {
      if (!patientId) return res.status(400).json({ error: 'Documents can be sent only for a registered patient' });
      const [own] = await sql`
        SELECT id FROM patients WHERE id = ${String(patientId)} AND deleted_at IS NULL
          AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${referringDoctorId}::int)) OR attending_doctor_id = ${referringDoctorId})`;
      if (!own) return res.status(404).json({ error: 'Patient not found' });
      files = await sql`
        SELECT id, COALESCE(title, file_name) AS title, kind, mime, doc_date FROM visit_files
        WHERE id = ANY(${fileIds}::text[]) AND patient_id = ${String(patientId)} AND deleted_at IS NULL`;
      if (files.length !== fileIds.length) return res.status(400).json({ error: 'Some of those documents were removed — open the referral again' });
    }
    const stored = packet || files.length ? { ...(packet ?? {}), files: files.map(f => ({ id: f.id, title: f.title, kind: f.kind ?? '', mime: f.mime, date: f.doc_date ?? '' })) } : null;

    const [referral] = await sql`
      INSERT INTO referrals (
        referring_doctor_id, receiving_doctor_id,
        patient_id, patient_name, patient_age, patient_gender, patient_phone,
        reason, notes, clinical_info, urgency, packet, file_ids, consent
      ) VALUES (
        ${referringDoctorId}, ${Number(receivingDoctorId)},
        ${patientId ?? null}, ${patientName.trim()},
        ${patientAge ? Number(patientAge) : null},
        ${patientGender ?? 'M'}, ${patientPhone ?? ''},
        ${reason.trim()}, ${notes ?? ''}, ${clinicalInfo ?? ''},
        ${urgency ?? 'routine'}, ${stored ? JSON.stringify(stored) : null}::jsonb, ${files.map(f => String(f.id))}::text[], ${consent}
      )
      RETURNING id
    `;

    // Notify the receiving doctor
    await notify(
      Number(receivingDoctorId),
      'referral_received',
      'Patient Referral',
      `${refDoc?.name ? drName(refDoc.name as string) : 'A colleague'} has referred a patient to you: ${patientName.trim()}. Reason: ${reason.trim().slice(0, 100)}`,
      'referral',
      String(referral.id),
    );

    res.status(201).json({ ok: true, id: referral.id });
  } catch (e: any) {
    console.error('[referrals POST]', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Referrals about one patient record (as either doctor) ──────────────────
router.get('/for-patient/:patientId', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const pid = String(req.params.patientId);
  const rows = await sql`
    SELECT r.*,
      u_ref.name AS referring_doctor_name, u_ref.specialty AS referring_doctor_specialty, u_ref.profile_photo_url AS referring_doctor_photo,
      u_rec.name AS receiving_doctor_name, u_rec.specialty AS receiving_doctor_specialty, u_rec.profile_photo_url AS receiving_doctor_photo
    FROM referrals r
    JOIN users u_ref ON u_ref.id = r.referring_doctor_id
    JOIN users u_rec ON u_rec.id = r.receiving_doctor_id
    WHERE (r.referring_doctor_id = ${userId} AND r.patient_id = ${pid})
       OR (r.receiving_doctor_id = ${userId} AND r.receiving_patient_id = ${pid})
    ORDER BY r.created_at DESC LIMIT 20`;
  res.json(rows.map(r => toApi(r, userId)));
});

// ─── Open a document sent with a referral ───────────────────────────────────
router.get('/:id/files/:fileId/link', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  if (!storageReady()) return res.status(503).json({ error: 'File storage is not set up yet' });
  const [r] = await sql`SELECT * FROM referrals WHERE id = ${Number(req.params.id)}`;
  const fileId = String(req.params.fileId);
  const allowed = r && (Number(r.referring_doctor_id) === userId || (Number(r.receiving_doctor_id) === userId && r.status === 'accepted'));
  if (!allowed || !(r.file_ids ?? []).includes(fileId)) return res.status(404).json({ error: 'This document is not shared with you' });
  const [f] = await sql`SELECT * FROM visit_files WHERE id = ${fileId} AND patient_id = ${r.patient_id} AND deleted_at IS NULL`;
  if (!f) return res.status(404).json({ error: 'This document was removed' });
  res.json({ url: await fileLink(String(f.file_key), String(f.title || f.file_name), String(f.mime)) });
});

// ─── The specialist's reply back to the referring doctor ────────────────────
router.post('/:id/reply', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const [r] = await sql`SELECT * FROM referrals WHERE id = ${Number(req.params.id)}`;
  if (!r || Number(r.receiving_doctor_id) !== userId) return res.status(404).json({ error: 'Referral not found' });
  if (r.status !== 'accepted') return res.status(409).json({ error: `Referral is ${r.status}` });
  const reply = cleanReply((req.body ?? {}) as Row);
  const first = !r.replied_at;
  await sql`UPDATE referrals SET reply = ${JSON.stringify(reply)}::jsonb, replied_at = NOW(), updated_at = NOW() WHERE id = ${r.id}`;
  const [me] = await sql`SELECT name FROM users WHERE id = ${userId}`;
  const who = me?.name ? drName(me.name as string) : 'The specialist';
  const next = reply.followUpBy === 'back' ? 'Back to you for follow-up' : reply.followUpBy === 'me' ? `${who} will follow up` : 'Shared care';
  await notify(
    Number(r.referring_doctor_id), 'referral_reply', first ? `Reply on your referral: ${r.patient_name}` : `Reply updated: ${r.patient_name}`,
    `${who} saw ${r.patient_name}${reply.diagnosis ? ` — ${reply.diagnosis}` : ''}. ${next}.`,
    'referral', String(r.id),
  );
  res.json({ ok: true });
});

// ─── GET /referrals/:id — get referral details ───────────────────────────────
router.get('/:id', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const referralId = Number(req.params.id);

  try {
    const rows = await sql`
      SELECT r.*,
        u_ref.name AS referring_doctor_name, u_ref.specialty AS referring_doctor_specialty,
        u_ref.profile_photo_url AS referring_doctor_photo,
        u_rec.name AS receiving_doctor_name, u_rec.specialty AS receiving_doctor_specialty,
        u_rec.profile_photo_url AS receiving_doctor_photo
      FROM referrals r
      JOIN users u_ref ON u_ref.id = r.referring_doctor_id
      JOIN users u_rec ON u_rec.id = r.receiving_doctor_id
      WHERE r.id = ${referralId}
        AND (r.referring_doctor_id = ${userId} OR r.receiving_doctor_id = ${userId})
    `;
    if (!rows.length) return res.status(404).json({ error: 'Referral not found' });
    res.json(toApi(rows[0], userId));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── PATCH /referrals/:id — accept or decline ────────────────────────────────
router.patch('/:id', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const referralId = Number(req.params.id);
  const { action, declinedReason } = req.body as { action: 'accept' | 'decline' | 'cancel'; declinedReason?: string };

  if (!['accept', 'decline', 'cancel'].includes(action)) {
    return res.status(400).json({ error: 'action must be accept, decline, or cancel' });
  }

  try {
    const [referral] = await sql`SELECT * FROM referrals WHERE id = ${referralId}`;
    if (!referral) return res.status(404).json({ error: 'Referral not found' });

    // Auth checks
    if (action === 'accept' || action === 'decline') {
      if (Number(referral.receiving_doctor_id) !== userId) {
        return res.status(403).json({ error: 'Only the receiving doctor can accept or decline' });
      }
    }
    if (action === 'cancel') {
      if (Number(referral.referring_doctor_id) !== userId) {
        return res.status(403).json({ error: 'Only the referring doctor can cancel' });
      }
    }
    if (referral.status !== 'pending') {
      return res.status(409).json({ error: `Referral is already ${referral.status}` });
    }

    const now = new Date().toISOString();
    let updated;

    if (action === 'accept') {
      // The specialist gets their own record of the patient (their consultations are theirs);
      // the referring doctor's record stays with them.
      const newId = `pt-${randomUUID()}`;
      await ensurePatient({
        id: newId, name: String(referral.patient_name ?? ''), age: referral.patient_age ?? undefined,
        gender: String(referral.patient_gender ?? 'M'), phone: String(referral.patient_phone ?? ''),
      }, req.user!.clinicId, userId, req.user!.name);
      [updated] = await sql`
        UPDATE referrals SET status = 'accepted', accepted_at = ${now}, updated_at = ${now}, receiving_patient_id = ${newId}
        WHERE id = ${referralId} RETURNING *
      `;
      // Notify referring doctor
      const [recDoc] = await sql`SELECT name FROM users WHERE id = ${userId}`;
      await notify(
        Number(referral.referring_doctor_id), 'referral_accepted', 'Referral Accepted',
        `${recDoc?.name ? drName(recDoc.name as string) : 'The doctor'} has accepted your referral for ${referral.patient_name as string}.`,
        'referral', String(referralId),
      );
    } else if (action === 'decline') {
      [updated] = await sql`
        UPDATE referrals SET status = 'declined', declined_at = ${now},
          declined_reason = ${declinedReason ?? ''}, updated_at = ${now}
        WHERE id = ${referralId} RETURNING *
      `;
      const [recDoc] = await sql`SELECT name FROM users WHERE id = ${userId}`;
      await notify(
        Number(referral.referring_doctor_id), 'referral_declined', 'Referral Declined',
        `${recDoc?.name ? drName(recDoc.name as string) : 'The doctor'} has declined your referral for ${referral.patient_name as string}.${declinedReason ? ` Reason: ${declinedReason}` : ''}`,
        'referral', String(referralId),
      );
    } else {
      [updated] = await sql`
        UPDATE referrals SET status = 'cancelled', updated_at = ${now}
        WHERE id = ${referralId} RETURNING *
      `;
    }

    res.json({ ok: true, status: updated.status, patientId: action === 'accept' ? updated.receiving_patient_id : undefined });
  } catch (e: any) {
    console.error('[referrals PATCH]', e);
    res.status(500).json({ error: e.message });
  }
});

export default router;
