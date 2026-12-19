import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';
import { drName } from '../lib/mailer';
import { randomBytes, randomUUID } from 'crypto';
import { ensureRefCode } from '../lib/referrals';
import { resolveOrgId } from './org';
import { ensurePatient } from '../lib/ensurePatient';
import { createRecordFromProfile, orgRecordFor } from '../lib/portalLink';
import { fileLink, storageReady } from '../lib/storage';
import { issuersFor, recordVisit } from './portal';
import { labToApi } from './labs';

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
  // The past visits the referring doctor chose, seen by the specialist after accepting (checked against the record below).
  const visitIds = [...new Set((Array.isArray(x.visitIds) ? x.visitIds as unknown[] : []).map(v => t(v, 120)).filter(Boolean))].slice(0, 100);
  if (visitIds.length) out.visitIds = visitIds;
  return Object.keys(out).length ? out : null;
}

/**
 * A reply as the visit stands now: the specialist's diagnosis, prescription, tests and advice are read
 * from their consultation, so an edit or an added note reaches the referring doctor too. Only who
 * follows up next (and when it was sent) comes from the reply itself.
 */
function replyFromVisit(entry: Row, v: Row): Row {
  const d = (v.data ?? {}) as Row;
  const diagnosis = [d.diagnosis, d.secondaryDx].map(x => t(x, 300)).filter(Boolean).join('; ');
  const exam = [d.generalExam, d.systemicExam].map(x => t(x, 1500)).filter(Boolean).join('; ');
  const summary = [d.chiefComplaint ? `Complaint: ${t(d.chiefComplaint, 1000)}` : '', exam ? `Examination: ${exam}` : ''].filter(Boolean).join('\n');
  const followUp = t(d.followUp, 100);
  return {
    ...entry, diagnosis, summary,
    meds: list(d.drugs, 40).map(m => ({ drug: t(m.drug, 200), dose: t(m.dose, 80), route: t(m.route, 40), frequency: t(m.frequency, 60), duration: t(m.duration, 60), instructions: t(m.instructions, 300) })).filter(m => m.drug),
    tests: t(d.investigation, 1000), advice: t(d.advice, 1500), followUp: followUp === 'No follow-up' ? '' : followUp,
    updatedAt: v.updated_at ?? null,
    addenda: (Array.isArray(v.addenda) ? v.addenda as Row[] : []).map(a => ({ text: t(a.text, 4000), at: t(a.at, 40), by: t(a.by, 120) })),
  };
}

/** Referrals with each reply read from the specialist's visit as it is now (a withdrawn visit drops out). */
async function withLiveReplies(rows: Row[]): Promise<Row[]> {
  const ids = [...new Set(rows.flatMap(r => (Array.isArray(r.replies) ? r.replies as Row[] : []).map(e => String(e?.visitId ?? '')).filter(Boolean)))];
  if (!ids.length) return rows;
  const visits = await sql`SELECT id, patient_id, doctor_id, data, updated_at, addenda, voided_at FROM visits WHERE id = ANY(${ids}::text[])`;
  const byId = new Map(visits.map(v => [String(v.id), v]));
  return rows.map(r => {
    if (!Array.isArray(r.replies) || !r.replies.length) return r;
    const replies = (r.replies as Row[]).flatMap(e => {
      const v = e?.visitId ? byId.get(String(e.visitId)) : undefined;
      // Not on the server yet (saved offline) or not the specialist's own visit: the copy that was sent.
      if (!v || Number(v.doctor_id) !== Number(r.receiving_doctor_id) || String(v.patient_id) !== String(r.receiving_patient_id ?? '')) return [e];
      return v.voided_at ? [] : [replyFromVisit(e, v)];
    });
    return { ...r, replies, reply: replies.length ? replies[replies.length - 1] : null };
  });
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
    // Only for the doctor who referred: to message the other doctor on WhatsApp.
    receivingDoctorPhone: mine ? (r.receiving_doctor_phone ?? '') : undefined,
    // Each doctor sees their own record of the patient, never the other's.
    patientId: mine ? r.patient_id : (r.receiving_patient_id ?? null),
    patientName: r.patient_name, patientAge: r.patient_age, patientGender: r.patient_gender, patientPhone: r.patient_phone,
    reason: r.reason, notes: r.notes, clinicalInfo: r.clinical_info,
    urgency: r.urgency, status: r.status, declinedReason: r.declined_reason,
    createdAt: r.created_at, acceptedAt: r.accepted_at, declinedAt: r.declined_at,
    consent: !!r.consent,
    // The specialist opens what was sent once they accept; before that, only what is there.
    packet: open && packet ? { ...packet, files } : null,
    sentAlong: packet ? { note: !!packet.note, meds: (packet.meds ?? []).length, vitals: !!packet.vitals, labs: (packet.labs ?? []).length, files: files.length, visits: Array.isArray(packet.visitIds) ? packet.visitIds.length : 0 } : null,
    reply: r.reply ?? null, repliedAt: r.replied_at ?? null,
    // Each visit the specialist sent back, oldest first (one per consultation).
    replies: Array.isArray(r.replies) ? r.replies : [],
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
        u_rec.profile_photo_url AS receiving_doctor_photo,
        u_rec.phone AS receiving_doctor_phone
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

    res.json((await withLiveReplies(rows)).map(r => toApi(r, userId)));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── POST /referrals — create a referral ─────────────────────────────────────
/**
 * What a referral carries, checked once: the patient, the reason, and anything
 * sent along (only with the patient's agreement, only from this doctor's own record).
 */
async function prepareReferral(req: Request): Promise<{ error: string; status: number } | { ok: Row }> {
  const referringDoctorId = req.user!.userId;
  const b = (req.body ?? {}) as Row;
  const packet = cleanPacket(b.packet);
  const fileIds = (Array.isArray(b.fileIds) ? b.fileIds as unknown[] : []).map(x => t(x, 120)).filter(Boolean).slice(0, 20);
  const consent = b.consent === true;
  const patientName = t(b.patientName, 200), reason = t(b.reason, 1000);
  if (!patientName || !reason) return { error: 'patientName and reason are required', status: 400 };
  if ((packet || fileIds.length) && !consent) return { error: 'Confirm the patient agreed to share these with the other doctor', status: 400 };
  let files: Row[] = [];
  if (fileIds.length) {
    if (!b.patientId) return { error: 'Documents can be sent only for a registered patient', status: 400 };
    const [own] = await sql`
      SELECT id FROM patients WHERE id = ${String(b.patientId)} AND deleted_at IS NULL
        AND (clinic_id = ${req.user!.clinicId} OR clinic_id IN (SELECT visible_clinics(${referringDoctorId}::int)) OR attending_doctor_id = ${referringDoctorId})`;
    if (!own) return { error: 'Patient not found', status: 404 };
    // Two kinds: the clinic's own documents of this patient, and files the patient shared
    // with this clinic ("pf:<id>") — still shared, and not taken back by the patient.
    const clinicIds = fileIds.filter(id => !id.startsWith('pf:'));
    const fromPatient = fileIds.filter(id => id.startsWith('pf:')).map(id => id.slice(3));
    const clinicFiles = clinicIds.length ? await sql`
      SELECT id, COALESCE(title, file_name) AS title, kind, mime, doc_date FROM visit_files
      WHERE id = ANY(${clinicIds}::text[]) AND patient_id = ${String(b.patientId)} AND deleted_at IS NULL` : [];
    const patientFiles = fromPatient.length ? await sql`
      SELECT DISTINCT f.id, COALESCE(f.title, f.file_name) AS title, f.kind, f.mime, f.doc_date FROM patient_files f
      JOIN patient_file_shares s ON s.file_id = f.id
      WHERE f.id = ANY(${fromPatient}::text[]) AND f.deleted_at IS NULL AND s.revoked_at IS NULL
        AND s.patient_id = ${String(b.patientId)}
        AND (s.doctor_id = ${referringDoctorId} OR s.clinic_id IN (SELECT visible_clinics(${referringDoctorId}::int)))` : [];
    files = [...clinicFiles, ...patientFiles.map(f => ({ ...f, id: `pf:${f.id}`, fromPatient: true }))];
    if (files.length !== fileIds.length) return { error: 'Some of those documents were removed or taken back — open the referral again', status: 400 };
  }
  if (packet?.visitIds) {
    if (!b.patientId) return { error: 'Past visits can be sent only for a registered patient', status: 400 };
    const found = await sql`
      SELECT v.id FROM visits v JOIN patients p ON p.id = v.patient_id
      WHERE v.id = ANY(${packet.visitIds}::text[]) AND v.patient_id = ${String(b.patientId)} AND v.voided_at IS NULL AND p.deleted_at IS NULL
        AND (p.clinic_id = ${req.user!.clinicId} OR p.clinic_id IN (SELECT visible_clinics(${referringDoctorId}::int)) OR p.attending_doctor_id = ${referringDoctorId})`;
    if (found.length !== packet.visitIds.length) return { error: 'Some of those visits are not on this patient\'s record — open the referral again', status: 400 };
  }
  const stored = packet || files.length ? { ...(packet ?? {}), files: files.map(f => ({ id: f.id, title: f.title, kind: f.kind ?? '', mime: f.mime, date: f.doc_date ?? '', ...(f.fromPatient ? { fromPatient: true } : {}) })) } : null;
  return { ok: {
    patientId: b.patientId ? String(b.patientId) : null, patientName,
    patientAge: b.patientAge ? Number(b.patientAge) || null : null, patientGender: t(b.patientGender, 10) || 'M', patientPhone: t(b.patientPhone, 20),
    reason, notes: t(b.notes, 3000), clinicalInfo: t(b.clinicalInfo, 3000),
    urgency: ['routine', 'urgent', 'emergency'].includes(String(b.urgency)) ? String(b.urgency) : 'routine',
    packet: stored, fileIds: files.map(f => String(f.id)), consent,
  } };
}

/** The referral itself, and the receiving doctor told. */
async function insertReferral(referringDoctorId: number, receivingDoctorId: number, d: Row): Promise<number> {
  const [referral] = await sql`
    INSERT INTO referrals (
      referring_doctor_id, receiving_doctor_id,
      patient_id, patient_name, patient_age, patient_gender, patient_phone,
      reason, notes, clinical_info, urgency, packet, file_ids, consent
    ) VALUES (
      ${referringDoctorId}, ${receivingDoctorId},
      ${d.patientId}, ${d.patientName}, ${d.patientAge}, ${d.patientGender}, ${d.patientPhone},
      ${d.reason}, ${d.notes}, ${d.clinicalInfo}, ${d.urgency},
      ${d.packet ? JSON.stringify(d.packet) : null}::jsonb, ${d.fileIds}::text[], ${d.consent}
    )
    RETURNING id`;
  const [refDoc] = await sql`SELECT name FROM users WHERE id = ${referringDoctorId}`;
  await notify(receivingDoctorId, 'referral_received', 'Patient Referral',
    `${refDoc?.name ? drName(refDoc.name as string) : 'A colleague'} has referred a patient to you: ${d.patientName}. Reason: ${String(d.reason).slice(0, 100)}`,
    'referral', String(referral.id));
  return Number(referral.id);
}

router.post('/', async (req: Request, res: Response) => {
  const referringDoctorId = req.user!.userId;
  const b = (req.body ?? {}) as Row;
  try {
    const prep = await prepareReferral(req);
    if ('error' in prep) return res.status(prep.status).json({ error: prep.error });

    // A doctor not on Vyasa yet: the referral waits behind a private link the
    // referring doctor sends on WhatsApp. Whoever opens it as a doctor (after
    // joining or signing in) receives it; until then nothing of the patient is shown.
    if (!b.receivingDoctorId && b.invite && typeof b.invite === 'object') {
      const name = t(b.invite.name, 120);
      if (!name) return res.status(400).json({ error: "Enter the doctor's name" });
      const token = randomBytes(18).toString('base64url');
      await sql`
        INSERT INTO referral_invites (token, referring_doctor_id, clinic_id, doctor_name, doctor_phone, doctor_specialty, data)
        VALUES (${token}, ${referringDoctorId}, ${req.user!.clinicId ?? null}, ${name}, ${t(b.invite.phone, 20)}, ${t(b.invite.specialty, 120)}, ${JSON.stringify(prep.ok)})`;
      const code = await ensureRefCode(referringDoctorId).catch(() => '');
      return res.status(201).json({ ok: true, invite: { token, link: inviteLink(code, token) } });
    }

    const receivingDoctorId = Number(b.receivingDoctorId);
    if (!receivingDoctorId) return res.status(400).json({ error: 'Choose the doctor to refer to' });
    if (receivingDoctorId === referringDoctorId) return res.status(400).json({ error: 'Cannot refer a patient to yourself' });
    const [recDoc] = await sql`
      SELECT id, phone FROM users WHERE id = ${receivingDoctorId} AND approval_status = 'approved' AND role IN ('doctor', 'clinic_admin')`;
    if (!recDoc) return res.status(404).json({ error: 'Receiving doctor not found' });
    const id = await insertReferral(referringDoctorId, receivingDoctorId, prep.ok);
    // The other doctor's number, so the referring doctor can tell them on WhatsApp (chat opens directly).
    res.status(201).json({ ok: true, id, doctorPhone: String(recDoc.phone ?? '') });
  } catch (e: any) {
    console.error('[referrals POST]', e);
    res.status(500).json({ error: e.message });
  }
});

const APP = 'https://app.vyasaa.com';
const inviteLink = (code: string, token: string) => `${APP}/r/${code || 'VYASA'}?referral=${token}`;

/**
 * Doctors to refer to: the doctors of my own hospital first (whether or not
 * they have a public profile), then doctors on Vyasa who list themselves.
 */
router.get('/doctors', async (req: Request, res: Response) => {
  const me = req.user!.userId;
  const q = t(req.query.q, 60).toLowerCase();
  const like = `%${q}%`;
  try {
    const orgId = await resolveOrgId(me).catch(() => null);
    // A hospital's doctors often have only a department (Cardiology…) and no specialty of their own.
    const mine = await sql`
      SELECT DISTINCT u.id, u.name, u.city, u.profile_photo_url,
             COALESCE(NULLIF(u.specialty, ''), NULLIF((SELECT om.department FROM org_members om WHERE om.user_id = u.id AND om.org_id = ${orgId ?? ''} LIMIT 1), ''), u.department, '') AS specialty
      FROM users u
      WHERE u.id <> ${me} AND u.role IN ('doctor', 'clinic_admin') AND u.approval_status = 'approved'
        AND (
          u.id IN (SELECT om.user_id FROM org_members om WHERE om.org_id = ${orgId ?? ''})
          OR u.clinic_id IN (SELECT visible_clinics(${me}::int))
          OR u.id IN (SELECT sc.user_id FROM staff_clinics sc WHERE sc.clinic_id IN (SELECT visible_clinics(${me}::int)))
        )
        AND (${q} = '' OR LOWER(u.name) LIKE ${like} OR LOWER(COALESCE(u.specialty, '')) LIKE ${like} OR LOWER(COALESCE(u.department, '')) LIKE ${like}
             OR u.id IN (SELECT om.user_id FROM org_members om WHERE om.org_id = ${orgId ?? ''} AND LOWER(COALESCE(om.department, '')) LIKE ${like}))
      ORDER BY u.name LIMIT 40`;
    const others = q.length < 2 ? [] : await sql`
      SELECT id, name, specialty, city, profile_photo_url FROM users
      WHERE id <> ${me} AND role IN ('doctor', 'clinic_admin') AND approval_status = 'approved'
        AND public_profile_enabled = true AND profile_slug IS NOT NULL
        AND (LOWER(name) LIKE ${like} OR LOWER(COALESCE(specialty, '')) LIKE ${like})
      ORDER BY is_featured DESC NULLS LAST, name LIMIT 20`;
    const seen = new Set(mine.map(d => Number(d.id)));
    const photo = (u: unknown) => (typeof u === 'string' && !u.startsWith('data:') ? u : null);
    res.json([
      ...mine.map(d => ({ id: Number(d.id), name: d.name, specialty: d.specialty ?? '', city: d.city ?? '', profilePhotoUrl: photo(d.profile_photo_url), where: 'hospital' })),
      ...others.filter(d => !seen.has(Number(d.id))).map(d => ({ id: Number(d.id), name: d.name, specialty: d.specialty ?? '', city: d.city ?? '', profilePhotoUrl: photo(d.profile_photo_url), where: 'vyasa' })),
    ]);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/** Referrals I sent to doctors who have not joined yet (to send the link again, or cancel). */
router.get('/invites', async (req: Request, res: Response) => {
  const me = req.user!.userId;
  const rows = await sql`
    SELECT token, doctor_name, doctor_phone, doctor_specialty, data, created_at FROM referral_invites
    WHERE referring_doctor_id = ${me} AND claimed_at IS NULL AND cancelled_at IS NULL AND created_at > NOW() - INTERVAL '30 days'
    ORDER BY created_at DESC LIMIT 50`;
  const code = rows.length ? await ensureRefCode(me).catch(() => '') : '';
  res.json(rows.map(r => {
    const d = (r.data ?? {}) as Row;
    return {
      token: r.token, doctorName: r.doctor_name, doctorPhone: r.doctor_phone ?? '', doctorSpecialty: r.doctor_specialty ?? '',
      patientName: d.patientName, patientAge: d.patientAge, patientGender: d.patientGender, reason: d.reason, urgency: d.urgency,
      createdAt: r.created_at, link: inviteLink(code, String(r.token)),
    };
  }));
});

router.post('/invites/:token/cancel', async (req: Request, res: Response) => {
  const rows = await sql`
    UPDATE referral_invites SET cancelled_at = NOW()
    WHERE token = ${String(req.params.token)} AND referring_doctor_id = ${req.user!.userId} AND claimed_at IS NULL AND cancelled_at IS NULL
    RETURNING token`;
  if (!rows.length) return res.status(404).json({ error: 'Already opened or cancelled' });
  res.json({ ok: true });
});

/**
 * A doctor opened a referral link: they receive the referral. Works while their
 * own registration is still being checked, so the link is never lost.
 */
router.post('/claim', async (req: Request, res: Response) => {
  const me = req.user!.userId;
  if (!['doctor', 'clinic_admin'].includes(req.user!.role)) return res.status(403).json({ error: 'Referral links are for doctors' });
  const token = t(req.body?.token, 60);
  const [inv] = token ? await sql`SELECT * FROM referral_invites WHERE token = ${token}` : [];
  if (!inv) return res.status(404).json({ error: 'This referral link is not valid' });
  if (inv.claimed_at) {
    if (Number(inv.claimed_by) === me) return res.json({ ok: true, id: Number(inv.referral_id) });
    return res.status(409).json({ error: 'This referral was already opened by another doctor' });
  }
  if (inv.cancelled_at) return res.status(410).json({ error: 'The referring doctor cancelled this referral' });
  if (new Date(inv.created_at).getTime() < Date.now() - 30 * 86400_000) return res.status(410).json({ error: 'This referral link has expired — ask the doctor to send it again' });
  if (Number(inv.referring_doctor_id) === me) return res.status(400).json({ error: 'This is your own referral' });
  // Taken once: the first doctor to open it.
  const [taken] = await sql`UPDATE referral_invites SET claimed_by = ${me}, claimed_at = NOW() WHERE token = ${token} AND claimed_at IS NULL RETURNING token`;
  if (!taken) return res.status(409).json({ error: 'This referral was already opened by another doctor' });
  const id = await insertReferral(Number(inv.referring_doctor_id), me, inv.data as Row);
  await sql`UPDATE referral_invites SET referral_id = ${id} WHERE token = ${token}`;
  const [u] = await sql`SELECT name FROM users WHERE id = ${me}`;
  await notify(Number(inv.referring_doctor_id), 'referral_received', 'Your referral was opened',
    `${drName(String(u?.name ?? 'The doctor'))} opened your referral for ${String((inv.data as Row)?.patientName ?? 'the patient')}.`, 'referral', String(id));
  res.json({ ok: true, id });
});

/** For the page a referral link opens, before signing in: who sent it — nothing about the patient. */
export const referralInvitePublic = Router();
referralInvitePublic.get('/:token', async (req: Request, res: Response) => {
  const [r] = await sql`
    SELECT i.doctor_name, i.claimed_at, i.cancelled_at, i.created_at, i.data->>'urgency' AS urgency,
           u.name, u.specialty, u.city
    FROM referral_invites i JOIN users u ON u.id = i.referring_doctor_id
    WHERE i.token = ${String(req.params.token).slice(0, 60)}`;
  if (!r) return res.status(404).json({ error: 'This referral link is not valid' });
  const expired = new Date(r.created_at).getTime() < Date.now() - 30 * 86400_000;
  res.json({
    from: { name: drName(String(r.name ?? '')), specialty: r.specialty ?? '', city: r.city ?? '' },
    to: r.doctor_name, urgency: r.urgency ?? 'routine',
    state: r.cancelled_at ? 'cancelled' : r.claimed_at ? 'opened' : expired ? 'expired' : 'waiting',
  });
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
  res.json((await withLiveReplies(rows)).map(r => toApi(r, userId)));
});

// ─── What the other doctor did for this patient, through referrals ─────────
/**
 * Shared care, read-only, each doctor on their own record:
 * - the referring doctor: every visit the specialist sent back, as it stands now (not withdrawn);
 * - the specialist: the past visits the referring doctor chose to send along (with the patient's agreement).
 * With each visit, the medicines and tests ordered in it (their status and results as they are now)
 * and the vitals recorded in it. Never a private note. Same hospital (one record): nothing to add.
 */
type Side = 'specialist' | 'referrer';

/** The visits, with what the patient-app prescription needs (clinic, doctor, patient as on that record). */
async function careVisitsByIds(ids: string[], patientId: string, doctorId: number) {
  if (!ids.length) return [];
  return sql`
    SELECT v.id, v.patient_id, v.clinic_id, v.date, v.doctor_name, v.doctor_id, v.data, v.created_at, v.updated_at, v.addenda,
           jsonb_array_length(COALESCE(v.history, '[]'::jsonb)) AS edits, NULL::text AS profile_id,
           c.name AS clinic_name, c.address AS clinic_address, c.phone AS clinic_phone, o.name AS org_name,
           u.degrees, u.reg_number, u.specialty,
           p.name AS p_name, p.age AS p_age, p.gender AS p_gender, p.mrn AS p_mrn, p.allergies AS p_allergies
    FROM visits v
    LEFT JOIN patients p ON p.id = v.patient_id
    LEFT JOIN clinics c ON c.id = COALESCE(NULLIF(v.data->>'atClinicId', ''), v.clinic_id)
    LEFT JOIN organizations o ON o.owner_id = c.owner_id
    LEFT JOIN users u ON u.id = v.doctor_id
    WHERE v.id = ANY(${ids}::text[]) AND v.patient_id = ${patientId} AND v.doctor_id = ${doctorId} AND v.voided_at IS NULL
    ORDER BY v.date DESC, v.created_at DESC`;
}

/** The visits the referring doctor chose to send along, as they are now (not withdrawn). */
async function careVisitsChosen(ids: string[], patientId: string) {
  if (!ids.length) return [];
  return sql`
    SELECT v.id, v.patient_id, v.clinic_id, v.date, v.doctor_name, v.doctor_id, v.data, v.created_at, v.updated_at, v.addenda,
           jsonb_array_length(COALESCE(v.history, '[]'::jsonb)) AS edits, NULL::text AS profile_id,
           c.name AS clinic_name, c.address AS clinic_address, c.phone AS clinic_phone, o.name AS org_name,
           u.degrees, u.reg_number, u.specialty,
           p.name AS p_name, p.age AS p_age, p.gender AS p_gender, p.mrn AS p_mrn, p.allergies AS p_allergies
    FROM visits v
    LEFT JOIN patients p ON p.id = v.patient_id
    LEFT JOIN clinics c ON c.id = COALESCE(NULLIF(v.data->>'atClinicId', ''), v.clinic_id)
    LEFT JOIN organizations o ON o.owner_id = c.owner_id
    LEFT JOIN users u ON u.id = v.doctor_id
    WHERE v.id = ANY(${ids}::text[]) AND v.patient_id = ${patientId} AND v.voided_at IS NULL
    ORDER BY v.date DESC, v.created_at DESC`;
}

/** A visit as the app's history reads it — never the private note. */
function careVisitApi(v: Row) {
  const { privateNote, ...data } = ((v.data as Row) ?? {}) as Row;
  void privateNote;
  return {
    ...data, id: v.id, patientId: v.patient_id, date: v.date, doctorName: v.doctor_name, doctorId: v.doctor_id,
    createdAt: v.created_at ?? undefined, updatedAt: v.updated_at ?? undefined,
    addenda: Array.isArray(v.addenda) ? v.addenda : [],
  };
}

/** The referral's other side, for this doctor and this record of theirs. */
async function careLinks(userId: number, pid: string) {
  const sent = await sql`
    SELECT r.*, u.name AS other_name, u.specialty AS other_specialty FROM referrals r JOIN users u ON u.id = r.receiving_doctor_id
    WHERE r.referring_doctor_id = ${userId} AND r.patient_id = ${pid} AND r.status = 'accepted'
      AND r.receiving_patient_id IS NOT NULL AND r.receiving_patient_id <> r.patient_id`;
  const got = await sql`
    SELECT r.*, u.name AS other_name, u.specialty AS other_specialty FROM referrals r JOIN users u ON u.id = r.referring_doctor_id
    WHERE r.receiving_doctor_id = ${userId} AND r.receiving_patient_id = ${pid} AND r.status = 'accepted'
      AND r.patient_id IS NOT NULL AND r.patient_id <> r.receiving_patient_id
      AND jsonb_array_length(COALESCE(r.packet->'visitIds', '[]'::jsonb)) > 0`;
  return { sent, got };
}

async function careFor(userId: number, pid: string) {
  const { sent, got } = await careLinks(userId, pid);
  const visits: Row[] = [], rx: Row[] = [], labs: Row[] = [];
  const add = async (r: Row, side: Side, rows: Row[], otherRecord: string) => {
    const replies = Array.isArray(r.replies) ? r.replies as Row[] : [];
    const from = { referralId: Number(r.id), side, doctorName: String(r.other_name ?? ''), specialty: String(r.other_specialty ?? ''), reason: String(r.reason ?? '') };
    for (const v of rows) {
      const back = side === 'specialist' ? replies.find(e => String(e?.visitId ?? '') === String(v.id)) : undefined;
      visits.push({ ...careVisitApi(v), fromReferral: { ...from, followUpBy: back?.followUpBy ?? null }, record: recordVisit(v) });
    }
    const ids = rows.map(v => String(v.id));
    if (!ids.length) return;
    for (const m of await sql`SELECT * FROM prescriptions WHERE patient_id = ${otherRecord} AND visit_id = ANY(${ids}::text[]) ORDER BY prescribed_at DESC`) {
      rx.push({ ...m, from_referral: from });
    }
    for (const l of await sql`
      SELECT id, patient_id, test_name, panel, ordered_by, ordered_at, status, urgency, result, unit, ref_range,
        critical, result_time, params, notes, lab_name, report_date, released_at, report_no, sample_id, collected_at, sent_at, visit_id,
        (report_data_url IS NOT NULL AND report_data_url <> '') AS has_report
      FROM lab_orders WHERE patient_id = ${otherRecord} AND visit_id = ANY(${ids}::text[]) ORDER BY ordered_at DESC`) {
      labs.push({ ...labToApi(l), fromReferral: from });
    }
  };
  for (const r of sent) {
    const ids = (Array.isArray(r.replies) ? r.replies as Row[] : []).map(e => String(e?.visitId ?? '')).filter(Boolean);
    await add(r, 'specialist', await careVisitsByIds(ids, String(r.receiving_patient_id), Number(r.receiving_doctor_id)), String(r.receiving_patient_id));
  }
  for (const r of got) {
    const chosen = ((r.packet as Row | null)?.visitIds ?? []) as string[];
    await add(r, 'referrer', await careVisitsChosen(chosen.map(String), String(r.patient_id)), String(r.patient_id));
  }
  // A visit reached through two referrals shows once.
  const seen = new Set<string>();
  const once = visits.filter(v => (seen.has(String(v.id)) ? false : (seen.add(String(v.id)), true)));
  const issuers = await issuersFor(once.map(v => Number(v.doctorId)));
  return { visits: once, rx, labs, issuers };
}

router.get('/care/:patientId', async (req: Request, res: Response) => {
  res.json(await careFor(req.user!.userId, String(req.params.patientId)));
});

/** A lab report from the other doctor's side, only if it is part of what this doctor can see. */
router.get('/care/:patientId/labs/:labId/report', async (req: Request, res: Response) => {
  const care = await careFor(req.user!.userId, String(req.params.patientId));
  const lab = care.labs.find(l => String(l.id) === String(req.params.labId));
  if (!lab) return res.status(404).json({ error: 'This report is not shared with you' });
  const [row] = await sql`SELECT report_data_url FROM lab_orders WHERE id = ${String(lab.id)}`;
  if (!row?.report_data_url) return res.status(404).json({ error: 'No report uploaded' });
  res.json({ reportDataUrl: row.report_data_url });
});

// ─── Open a document sent with a referral ───────────────────────────────────
router.get('/:id/files/:fileId/link', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  if (!storageReady()) return res.status(503).json({ error: 'File storage is not set up yet' });
  const [r] = await sql`SELECT * FROM referrals WHERE id = ${Number(req.params.id)}`;
  const fileId = String(req.params.fileId);
  const allowed = r && (Number(r.referring_doctor_id) === userId || (Number(r.receiving_doctor_id) === userId && r.status === 'accepted'));
  if (!allowed || !(r.file_ids ?? []).includes(fileId)) return res.status(404).json({ error: 'This document is not shared with you' });
  if (fileId.startsWith('pf:')) {
    // A file the patient shared: it goes on only while the patient keeps it shared.
    const [pf] = await sql`
      SELECT f.* FROM patient_files f JOIN patient_file_shares s ON s.file_id = f.id
      WHERE f.id = ${fileId.slice(3)} AND f.deleted_at IS NULL AND s.revoked_at IS NULL AND s.patient_id = ${r.patient_id} LIMIT 1`;
    if (!pf) return res.status(404).json({ error: 'The patient has taken this file back' });
    return res.json({ url: await fileLink(String(pf.r2_key), String(pf.file_name || pf.title || 'report'), String(pf.mime)) });
  }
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
  // One entry per consultation: saving the same visit again replaces its entry; a new visit adds one.
  const entry = { ...reply, at: new Date().toISOString() };
  await sql`
    UPDATE referrals SET reply = ${JSON.stringify(reply)}::jsonb, replied_at = NOW(), updated_at = NOW(),
      replies = COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(replies) e
                          WHERE ${reply.visitId}::text = '' OR COALESCE(e->>'visitId', '') <> ${reply.visitId}::text), '[]'::jsonb)
                || jsonb_build_array(${JSON.stringify(entry)}::jsonb)
    WHERE id = ${r.id}`;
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
        u_rec.profile_photo_url AS receiving_doctor_photo, u_rec.phone AS receiving_doctor_phone
      FROM referrals r
      JOIN users u_ref ON u_ref.id = r.referring_doctor_id
      JOIN users u_rec ON u_rec.id = r.receiving_doctor_id
      WHERE r.id = ${referralId}
        AND (r.referring_doctor_id = ${userId} OR r.receiving_doctor_id = ${userId})
    `;
    if (!rows.length) return res.status(404).json({ error: 'Referral not found' });
    res.json(toApi((await withLiveReplies(rows))[0], userId));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── PATCH /referrals/:id — accept or decline ────────────────────────────────
/**
 * The specialist's record of the referred patient.
 * - Same hospital (the specialist can already see the referring record): that same record, so the
 *   patient keeps one MRN in the hospital and both doctors' notes sit together.
 * - The patient has the Vyasa app (the referring record is linked to them): the specialist's
 *   hospital's existing record of them, or a new one made from their profile, linked to the app,
 *   so the specialist's visit and prescription show in the patient's app.
 * - Otherwise a new record at the specialist's clinic, as before.
 */
async function receivingRecord(referral: Row, userId: number, clinicId: string, userName: string): Promise<string> {
  const [src] = await sql`SELECT id, clinic_id FROM patients WHERE id = ${String(referral.patient_id ?? '')} AND deleted_at IS NULL`;
  if (src) {
    const [same] = await sql`
      SELECT 1 AS x WHERE ${String(src.clinic_id)}::text = ${clinicId}::text
         OR ${String(src.clinic_id)}::text IN (SELECT visible_clinics(${userId}::int))`;
    if (same) return String(src.id);
    const [link] = await sql`
      SELECT account_id, profile_id FROM patient_links
      WHERE patient_id = ${String(src.id)} AND profile_id IS NOT NULL ORDER BY created_at ASC LIMIT 1`;
    if (link) {
      return (await orgRecordFor(String(link.profile_id), clinicId)) ?? await createRecordFromProfile({
        accountId: Number(link.account_id), profileId: String(link.profile_id), clinicId, doctorId: userId,
        fallback: { name: referral.patient_name, age: referral.patient_age, gender: referral.patient_gender, phone: referral.patient_phone },
      });
    }
  }
  const newId = `pt-${randomUUID()}`;
  await ensurePatient({
    id: newId, name: String(referral.patient_name ?? ''), age: referral.patient_age ?? undefined,
    gender: String(referral.patient_gender ?? 'M'), phone: String(referral.patient_phone ?? ''),
  }, clinicId, userId, userName);
  return newId;
}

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
      const newId = await receivingRecord(referral, userId, req.user!.clinicId, req.user!.name);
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
