import 'dotenv/config';
import 'express-async-errors'; // patches Express 4 so thrown async errors reach the error middleware
import express from 'express';
import http from 'http';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import morgan from 'morgan';
import { Server as SocketIO } from 'socket.io';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';

import sql, { runMigrations } from './db';
import { backfillMissingMrns } from './lib/mrn';
import { onBookingConfirmed } from './lib/bookingConfirm';
import { setRealtime } from './lib/realtime';
import authRouter from './routes/auth';
import patientsRouter from './routes/patients';
import visitsRouter from './routes/visits';
import vitalsRouter from './routes/vitals';
import appointmentsRouter from './routes/appointments';
import clinicsRouter from './routes/clinics';
import chatRouter from './routes/chat';
import adminRouter from './routes/admin';
import crmRouter from './routes/crm';
import crmApprovals from './routes/crmApprovals';
import crmOps, { publicSettings } from './routes/crmOps';
import { invites, invitePublic } from './routes/invites';
import { ensureRefCode } from './lib/referrals';
import pushRouter from './routes/push';
import clinicPartners from './routes/clinicPartners';
import syncRouter from './routes/sync';
import teamRouter from './routes/team';
import crmClinics from './routes/crmClinics';
import readingsRouter from './routes/readings';
import { doctorSide as doctorPartners, partnerSide as partnerLinks, inviteSide as partnerInvite, loginLinkSide } from './routes/doctorPartners';
import { startFollowUpReminders } from './lib/followups';
import { startCareWatch } from './lib/careFlow';
import shareCards from './routes/shareCards';
import { pro, proWebhook } from './routes/proBilling';
import { announcements, adminAnnouncements } from './routes/announcements';
import { campaigns as crmCampaigns, tracking as crmTracking, startCampaignWorker } from './routes/crmCampaigns';
import { portalFiles, doctorFiles } from './routes/patientFiles';
import { healthCardPortal, healthCardPublic, sharedRecordsPublic } from './routes/healthCard';
import { storageReady } from './lib/storage';
import partnerAnalyticsRouter from './routes/partnerAnalytics';
import partnerBillingRouter from './routes/partnerBilling';
import staffRouter from './routes/staff';
import publicRouter from './routes/public';
import orgRouter from './routes/org';
import prescriptionsRouter from './routes/prescriptions';
import labsRouter from './routes/labs';
import labBenchRouter from './routes/labBench';
import dischargeRouter from './routes/discharge';
import referralsRouter, { referralInvitePublic } from './routes/referrals';
import notificationsRouter from './routes/notifications';
import nursingRouter from './routes/nursing';
import billingRouter from './routes/billing';
import portalRouter from './routes/portal';
import callsRouter from './routes/calls';
import partnerStockRouter from './routes/partnerStock';
import careRequestsRouter from './routes/careRequests';
import { requireAuth, requireSuperAdmin, AuthPayload, PORTAL_ROLES, loadBlocked } from './middleware/auth';
import { recordEvent } from './lib/events';
import ipdCareRouter from './routes/ipdCare';
import wardSuppliesRouter from './routes/wardSupplies';
import { moveOldVisitFiles } from './lib/visitFiles';
import { tidyOldMedicines } from './lib/rxCourse';
import { shrinkPhotoDataUrl } from './lib/shrinkPhoto';

const app = express();
const server = http.createServer(app);

// Render terminates TLS at its proxy — trust the first X-Forwarded-For hop so
// rate limiting and IP logging see the real client IP (fixes ERR_ERL_UNEXPECTED_X_FORWARDED_FOR)
app.set('trust proxy', 1);

// ─── CORS ─────────────────────────────────────────────────────────────────────

const ALLOWED_ORIGINS = [
  process.env.CLIENT_ORIGIN ?? 'https://vyasa-health-os.pages.dev',
  'https://app.vyasaa.com',
  'https://vyasaa.com',
  'https://www.vyasaa.com',
  'https://health.vyasaa.com',
  'http://localhost:5173',
  'http://localhost:3000',
];

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || ALLOWED_ORIGINS.some(o => origin.startsWith(o))) {
      cb(null, true);
    } else {
      cb(new Error(`CORS blocked: ${origin}`));
    }
  },
  credentials: true,
}));

// ─── Middleware ───────────────────────────────────────────────────────────────

app.use(helmet({ contentSecurityPolicy: false }));
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(express.json({
  limit: '10mb',
  // Razorpay signs the exact bytes it sends: keep them for the webhook check.
  verify: (req, _res, buf) => { if ((req as express.Request).originalUrl?.startsWith('/pro/webhook')) (req as express.Request & { rawBody?: Buffer }).rawBody = buf; },
}));

// Brute-force protection on credential endpoints (per-IP)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please try again in a few minutes.' },
});
// Opening a patient by Health ID + mobile: its own allowance, so a busy reception desk never
// uses up the clinic's sign-in attempts (and guessing numbers stays slow).
const healthIdLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many Health ID tries. Please wait a few minutes and try again.' },
});
const partnerApplicationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many partnership applications. Please try again later.' },
});
app.use('/auth/login', authLimiter);
app.use('/auth/register', authLimiter);
app.use('/portal/mrn-login', authLimiter);
app.use('/patients/health-id', healthIdLimiter);
app.use('/portal/google-signup', authLimiter);
app.use('/portal/claim-record', authLimiter);
app.use('/portal/link', authLimiter);
app.use('/auth/google', authLimiter);
app.use('/portal/email-code', authLimiter);
// Saving a consult form someone hasn't finished: its own allowance (never eats into sign-in attempts).
app.use('/portal/consult-draft', rateLimit({ windowMs: 15 * 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many tries. Please wait a few minutes.' } }));
app.use('/portal/quick-code', authLimiter);
app.use('/portal/quick-verify', authLimiter);
app.use('/portal/signup', authLimiter);
app.use('/portal/reset-password', authLimiter);

// ─── Socket.io ────────────────────────────────────────────────────────────────

const io = new SocketIO(server, {
  cors: { origin: ALLOWED_ORIGINS, methods: ['GET', 'POST'], credentials: true },
});
setRealtime(io);

io.use((socket, next) => {
  const token = socket.handshake.auth.token as string;
  if (!token) { next(new Error('Missing token')); return; }
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET!) as AuthPayload;
    (socket as unknown as { user: AuthPayload }).user = payload;
    next();
  } catch {
    next(new Error('Invalid token'));
  }
});

io.on('connection', socket => {
  const user = (socket as unknown as { user: AuthPayload }).user;
  const clinicId = user.clinicId;

  // Personal channel: live alerts meant for this user only (e.g. a nearby patient's request)
  socket.join(`user:${user.userId}`);
  // Patients, pharmacies and labs get only their own alerts (order updates):
  // no clinic room, no patient rooms, no chat.
  if (PORTAL_ROLES.includes(user.role)) return;

  // Join clinic room
  socket.join(`clinic:${clinicId}`);

  // Join patient room on request
  socket.on('join_patient', (patientId: string) => {
    socket.join(`patient:${patientId}`);
  });

  socket.on('leave_patient', (patientId: string) => {
    socket.leave(`patient:${patientId}`);
  });

  // Chat message
  socket.on('chat_message', async (data: { patientId: string; message: string; type?: string }) => {
    const id = `msg_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const time = new Date().toISOString();
    const msg = {
      id, patientId: data.patientId, clinicId,
      senderId: user.userId, senderName: user.name, senderRole: user.role,
      message: data.message, type: data.type ?? 'message', time,
    };
    // Persist to DB — never let a DB failure crash the socket or drop silently
    try {
      await sql`
        INSERT INTO chat_messages (id, patient_id, clinic_id, sender_id, sender_name, sender_role, message, type, time)
        VALUES (${id}, ${data.patientId}, ${clinicId}, ${user.userId}, ${user.name}, ${user.role},
                ${data.message}, ${data.type ?? 'message'}, ${time})
      `;
    } catch (err) {
      console.error('[chat_message persist failed]', err);
      socket.emit('chat_error', { id, error: 'Message could not be saved. Please retry.' });
      return;
    }
    // Broadcast to everyone in the patient room
    io.to(`patient:${data.patientId}`).emit('chat_message', msg);
  });

  socket.on('vitals_update', (data: unknown) => {
    socket.to(`clinic:${clinicId}`).emit('vitals_update', data);
  });

  socket.on('patient_status_change', (data: unknown) => {
    socket.to(`clinic:${clinicId}`).emit('patient_status_change', data);
  });

  socket.on('disconnect', () => {
    // cleanup handled by socket.io
  });
});

// ─── Google OAuth ─────────────────────────────────────────────────────────────

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

app.post('/auth/google', async (req, res) => {
  const { idToken, accessToken: googleAccessToken, lat, lng, locationLabel } = req.body as {
    idToken?: string; accessToken?: string;
    lat?: number; lng?: number; locationLabel?: string;
  };

  let googleEmail = '', googleName = 'Doctor', googlePicture = '';

  // Try ID token first (from GoogleLogin component)
  if (idToken) {
    try {
      const ticket = await googleClient.verifyIdToken({ idToken, audience: process.env.GOOGLE_CLIENT_ID });
      const payload = ticket.getPayload()!;
      googleEmail = payload.email!;
      googleName = payload.name ?? 'Doctor';
      googlePicture = payload.picture ?? '';
    } catch { /* fall through to access token */ }
  }

  // Fall back to access token (from useGoogleLogin hook with flow='implicit')
  if (!googleEmail && googleAccessToken) {
    try {
      const r = await fetch(`https://www.googleapis.com/oauth2/v3/userinfo`, {
        headers: { Authorization: `Bearer ${googleAccessToken}` },
      });
      if (r.ok) {
        const info = await r.json() as { email?: string; name?: string; picture?: string };
        googleEmail = info.email ?? '';
        googleName = info.name ?? 'Doctor';
        googlePicture = info.picture ?? '';
      }
    } catch { /* fall through */ }
  }

  if (!googleEmail) {
    res.status(401).json({ error: 'Invalid Google token' });
    return;
  }

  // Check if user exists
  const [existing] = await sql`SELECT * FROM users WHERE email = ${googleEmail}`;

  if (existing) {
    // ✅ Check approval status - only approved clinic_admin users can login via Google
    const approvalStatus = existing.approval_status as string;
    if (approvalStatus === 'suspended') {
      res.status(403).json({ error: 'Your account has been blocked. Please contact support at support@vyasaa.com.' });
      return;
    }

    // User exists — return tokens
    const p: AuthPayload = {
      userId: existing.id as number,
      email: existing.email as string,
      role: existing.role as string,
      clinicId: (existing.clinic_id as string) ?? '',
      name: existing.name as string,
      // A doctor not approved (yet) reaches only their application (see why, fix it, apply again).
      ...(['clinic_admin', 'doctor'].includes(String(existing.role)) && approvalStatus !== 'approved' ? { approvalStatus } : {}),
    };
    const accessToken = jwt.sign(p, process.env.JWT_SECRET!, { expiresIn: '15m' });
    const refreshToken = uuidv4();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    await sql`INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (${existing.id}, ${refreshToken}, ${expiresAt})`;

    // Log this login session
    const ip = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ?? req.socket.remoteAddress ?? null;
    sql`INSERT INTO login_sessions (user_id, user_name, user_email, user_role, ip_address, user_agent, lat, lng, location_label)
        VALUES (${existing.id}, ${existing.name as string}, ${existing.email as string}, ${existing.role as string},
                ${ip}, ${req.headers['user-agent'] ?? null}, ${lat ?? null}, ${lng ?? null}, ${locationLabel ?? null})`.catch(() => {});

    // Auto-save Google profile picture if doctor has none yet
    if (googlePicture) {
      sql`UPDATE users SET profile_photo_url = ${googlePicture}
          WHERE id = ${existing.id} AND (profile_photo_url IS NULL OR profile_photo_url = '')`.catch(() => {});
    }

    res.json({
      accessToken, refreshToken,
      user: { id: existing.id, name: existing.name, email: existing.email, role: existing.role, clinicId: existing.clinic_id, approvalStatus: existing.approval_status, consentGivenAt: (existing.consent_given_at as Date | null) ?? null },
      googlePicture,
      isNewUser: false,
    });
  } else {
    // New user — return partial data so frontend shows registration form.
    // Return googlePicture too so it can be saved at signup (not only on a
    // later login), giving new Google doctors a profile photo immediately.
    res.json({
      isNewUser: true,
      googleEmail,
      googleName,
      googlePicture,
    });
  }
});

// ─── Routes ───────────────────────────────────────────────────────────────────

app.use('/auth', authRouter);
app.use('/patients', patientsRouter);
app.use('/visits', visitsRouter);
app.use('/vitals', vitalsRouter);
app.use('/appointments', appointmentsRouter);
app.use('/clinics', clinicsRouter);
app.use('/chat', chatRouter);
app.use('/admin/crm/campaigns', crmCampaigns);
app.use('/admin/crm/approvals', crmApprovals);
app.use('/admin/crm/ops', crmOps);
app.use('/admin/crm/clinics', crmClinics);
app.use('/admin/crm/announcements', adminAnnouncements);
app.use('/admin/crm', crmRouter);  // before /admin (its own super-admin check)
app.use('/t', crmTracking);       // public: email open / click / unsubscribe
app.use('/admin', adminRouter);
app.use('/staff', staffRouter);
app.use('/public/partner-applications', partnerApplicationLimiter);
app.use('/public/invite', invitePublic);
app.use('/public/referral-invite', referralInvitePublic);
app.use('/public/app-settings', publicSettings);
app.use('/public/card', shareCards);
app.use('/public/health-card', healthCardPublic);       // the card's QR: emergency page
app.use('/public/shared-records', sharedRecordsPublic); // a record link the patient made
app.use('/public/partner-invite', partnerInvite);
app.use('/public/login-link', loginLinkSide);
app.use('/public', publicRouter);
app.use('/invites', invites);
app.use('/push', pushRouter);
app.use('/clinic-partners', clinicPartners);
app.use('/sync', syncRouter);
app.use('/team', teamRouter);
app.use('/doctor-partners', doctorPartners);
app.use('/portal/partner-links', partnerLinks);
app.post('/pro/webhook', proWebhook);
app.use('/pro', pro);
app.use('/announcements', announcements);
app.use('/org', orgRouter);
app.use('/prescriptions', prescriptionsRouter);
app.use('/labs', labsRouter);
app.use('/lab-bench', labBenchRouter);
app.use('/discharge', dischargeRouter);
app.use('/ipd', ipdCareRouter);
app.use('/ward-supplies', wardSuppliesRouter);
app.use('/referrals', referralsRouter);
app.use('/notifications', notificationsRouter);
app.use('/billing', billingRouter);
app.use('/portal/ward-supplies', wardSuppliesRouter); // the hospital's own pharmacy shop, on its own login
app.use('/portal', portalFiles);          // the patient's files (before the portal router)
app.use('/portal', healthCardPortal);     // the patient's health card and record links
app.use('/patient-files', doctorFiles);   // files patients sent, for doctors
app.use('/portal', readingsRouter);      // home readings (BP, sugar…) — before the portal router
app.use('/portal', portalRouter);
app.use('/calls', callsRouter);            // phone / video consults inside Vyasa
// A pharmacy's stock and picking an order from it (after the portal routes).
app.use('/portal', partnerStockRouter);
app.use('/portal', partnerAnalyticsRouter);
app.use('/portal', partnerBillingRouter);

// Pharmacy and lab orders a patient placed from a prescription, for the clinic
// treating that patient (shown on the patient's record).
app.get('/partner-orders', requireAuth, async (req, res) => {
  const { userId } = req.user!;
  const patientId = typeof req.query.patientId === 'string' ? req.query.patientId : '';
  if (!patientId) { res.json([]); return; }
  try {
    // A prescription sent to several pharmacies to compare quotes shows once:
    // the one the patient chose, else the best reply so far.
    const rows = await sql`
      SELECT * FROM (
        SELECT DISTINCT ON (COALESCE(o.group_id, o.id))
               o.id, o.kind, o.status, o.fulfilment, o.items, o.quote_total, o.created_at, o.updated_at, o.completed_at,
               (o.report_data_url IS NOT NULL) AS has_report, p.name AS partner_name, p.phone AS partner_phone
        FROM partner_orders o LEFT JOIN partners p ON p.user_id = o.partner_id
        WHERE o.patient_record_id = ${patientId} AND o.status <> 'not_chosen'
          AND (o.doctor_id = ${userId} OR o.clinic_id IN (SELECT visible_clinics(${userId}::int)))
        ORDER BY COALESCE(o.group_id, o.id),
                 (o.status IN ('confirmed', 'ready', 'out_for_delivery', 'sample_collected', 'completed')) DESC,
                 (o.status = 'quoted') DESC, (o.status = 'sent') DESC, o.created_at
      ) t
      ORDER BY t.created_at DESC LIMIT 50`;
    res.json(rows.map(o => ({
      id: o.id, kind: o.kind, status: o.status, fulfilment: o.fulfilment, itemCount: Array.isArray(o.items) ? o.items.length : 0,
      items: (Array.isArray(o.items) ? o.items : []).map((i: Record<string, unknown>) => String(i.drug ?? i.name ?? '')).filter(Boolean),
      total: o.quote_total == null ? null : Number(o.quote_total), hasReport: !!o.has_report,
      partnerName: o.partner_name ?? '', partnerPhone: o.partner_phone ?? '',
      createdAt: o.created_at, updatedAt: o.updated_at, completedAt: o.completed_at ?? null,
    })));
  } catch (e) {
    console.error('[partner-orders]', e);
    res.status(500).json({ error: 'Could not load orders' });
  }
});
app.use('/care-requests', careRequestsRouter);
app.use('/', nursingRouter);   // /nursing-notes, /mar

app.get('/health', (_req, res) => {
  // fileStorage: whether each R2 setting is present (yes/no only — never the values).
  const has = (k: string) => !!(process.env[k] ?? '').trim();
  res.json({
    status: 'ok', time: new Date().toISOString(),
    fileStorage: {
      ready: storageReady(),
      R2_ACCOUNT_ID: has('R2_ACCOUNT_ID'), R2_ACCESS_KEY_ID: has('R2_ACCESS_KEY_ID'),
      R2_SECRET_ACCESS_KEY: has('R2_SECRET_ACCESS_KEY'), R2_BUCKET: has('R2_BUCKET'),
    },
  });
});

// ─── Public profile settings (authenticated) ──────────────────────────────────

app.patch('/auth/me/public-profile', requireAuth, async (req, res) => {
  const userId = req.user!.userId;
  const {
    bio, languages, accepting_patients, public_profile_enabled,
    gbp_url, years_experience, consultation_fee, profile_photo_url,
    education, services, awards, state, city,
    advance_payment, advance_amount, payment_qr_url, show_reg_number,
    video_meet_link, remote_phone, remote_video, upi_id, tele_fee,
  } = req.body as Record<string, unknown>;
  try {
    const ap  = accepting_patients   != null ? Boolean(accepting_patients)   : null;
    const ppe = public_profile_enabled != null ? Boolean(public_profile_enabled) : null;
    const ye  = years_experience      != null ? Math.round(Number(years_experience)) : null;
    const body = req.body as Record<string, unknown>;
    // A fee box sent empty means "no fee"; a box not sent at all means "leave it".
    const feeOf = (v: unknown) => (v == null || v === '' ? null : Math.max(0, Math.round(Number(v) || 0)));
    const hasCf = 'consultation_fee' in body, hasTele = 'tele_fee' in body, hasAdva = 'advance_amount' in body;
    const cf  = feeOf(consultation_fee);
    const adv = advance_payment       != null ? Boolean(advance_payment) : null;
    const adva = feeOf(advance_amount);
    const srn = show_reg_number       != null ? Boolean(show_reg_number) : null;
    const rows = await sql`
      UPDATE users SET
        bio                    = COALESCE(${(bio            ?? null) as string | null}::text,    bio),
        languages              = COALESCE(${(languages      ?? null) as string | null}::text,    languages),
        accepting_patients     = COALESCE(${ap}::boolean,   accepting_patients),
        public_profile_enabled = COALESCE(${ppe}::boolean,  public_profile_enabled),
        gbp_url                = COALESCE(${(gbp_url        ?? null) as string | null}::text,    gbp_url),
        years_experience       = COALESCE(${ye}::integer,   years_experience),
        consultation_fee       = CASE WHEN ${hasCf}::boolean THEN ${cf}::integer ELSE consultation_fee END,
        profile_photo_url      = COALESCE(${typeof profile_photo_url === 'string' ? shrinkPhotoDataUrl(profile_photo_url) : null}::text, profile_photo_url),
        education              = COALESCE(${(education      ?? null) as string | null}::text,    education),
        services               = COALESCE(${(services       ?? null) as string | null}::text,    services),
        awards                 = COALESCE(${(awards         ?? null) as string | null}::text,    awards),
        state                  = COALESCE(${(state          ?? null) as string | null}::text,    state),
        city                   = COALESCE(${(city           ?? null) as string | null}::text,    city),
        advance_payment        = COALESCE(${adv}::boolean,  advance_payment),
        advance_amount         = CASE WHEN ${hasAdva}::boolean THEN ${adva}::integer ELSE advance_amount END,
        payment_qr_url         = COALESCE(${(payment_qr_url ?? null) as string | null}::text,    payment_qr_url),
        show_reg_number        = COALESCE(${srn}::boolean,  show_reg_number),
        video_meet_link        = COALESCE(${(video_meet_link ?? null) as string | null}::text,   video_meet_link),
        remote_phone           = COALESCE(${remote_phone != null ? Boolean(remote_phone) : null}::boolean, remote_phone),
        remote_video           = COALESCE(${remote_video != null ? Boolean(remote_video) : null}::boolean, remote_video),
        upi_id                 = COALESCE(${typeof upi_id === 'string' ? upi_id.trim().slice(0, 80) : null}::text, upi_id),
        tele_fee               = CASE WHEN ${hasTele}::boolean THEN ${feeOf(tele_fee)}::integer ELSE tele_fee END
      WHERE id = ${userId}
      RETURNING profile_slug, accepting_patients, public_profile_enabled, bio,
                gbp_url, languages, years_experience, consultation_fee, profile_photo_url,
                education, services, awards, state, city,
                advance_payment, advance_amount, payment_qr_url, show_reg_number,
                video_meet_link, remote_phone, remote_video, upi_id, tele_fee
    `;
    res.json(rows[0] ?? {});
  } catch (e: any) {
    console.error('[public-profile PATCH]', e);
    res.status(500).json({ error: e.message ?? 'Database error' });
  }
});

app.get('/auth/me/public-profile', requireAuth, async (req, res) => {
  const userId = req.user!.userId;
  try {
    const rows = await sql`
      SELECT profile_slug, accepting_patients, public_profile_enabled, bio,
             gbp_url, languages, years_experience, consultation_fee, profile_photo_url,
             education, services, awards, state, city,
             advance_payment, advance_amount, payment_qr_url, show_reg_number,
             video_meet_link, remote_phone, remote_video, upi_id, tele_fee
      FROM users WHERE id = ${userId}
    `;
    // The doctor's invite code goes into the QR on their printed prescriptions.
    const refCode = rows[0] ? await ensureRefCode(userId).catch(() => '') : '';
    res.json(rows[0] ? { ...rows[0], ref_code: refCode } : null);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Change password ──────────────────────────────────────────────────────────
app.patch('/auth/me/change-password', requireAuth, async (req, res) => {
  const userId = req.user!.userId;
  const { currentPassword, newPassword } = req.body as { currentPassword?: string; newPassword?: string };
  if (!currentPassword || !newPassword || newPassword.length < 6) {
    return res.status(400).json({ error: 'Current password and new password (min 6 chars) required' });
  }
  try {
    const rows = await sql`SELECT password_hash FROM users WHERE id = ${userId}`;
    if (!rows[0]) return res.status(404).json({ error: 'User not found' });
    const match = await bcrypt.compare(currentPassword, rows[0].password_hash as string);
    if (!match) return res.status(401).json({ error: 'Current password is incorrect' });
    const newHash = await bcrypt.hash(newPassword, 10);
    await sql`UPDATE users SET password_hash = ${newHash}, password_set = true WHERE id = ${userId}`;
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Booking requests (authenticated) ────────────────────────────────────────
app.get('/booking-requests', requireAuth, async (req, res) => {
  const userId = req.user!.userId;
  const clinicId = req.user!.clinicId || '';
  const { status } = req.query;
  try {
    // Tenant-scoped: the doctor sees their own bookings; their staff (nurse/
    // receptionist/etc.) see the SAME clinic's bookings. Matches by personal id,
    // shared clinic_id, or — for staff — their hiring doctor's id (invited_by_user_id).
    // Still isolated per clinic: a doctor never sees another clinic's bookings.
    const rows = status
      ? await sql`
          SELECT br.*, c.name AS clinic_name, pp.allergies AS profile_allergies, pp.blood_group AS profile_blood_group,
                 ap.status AS visit_status, ap.patient_id AS visit_patient_id,
                 (SELECT COUNT(*)::int FROM patient_file_shares fs JOIN patient_files pf ON pf.id = fs.file_id
                  WHERE fs.booking_id = br.id AND fs.revoked_at IS NULL AND pf.deleted_at IS NULL) AS file_count
          FROM booking_requests br
          LEFT JOIN clinics c ON c.id = br.clinic_id
          LEFT JOIN patient_profiles pp ON pp.id = br.profile_id
          -- What happened to the visit itself (in the OPD), so a booking that was
          -- consulted isn't shown as merely 'confirmed' with a Cancel button.
          LEFT JOIN LATERAL (
            SELECT a.status, a.patient_id FROM appointments a
            WHERE a.id = br.appointment_id OR a.id LIKE ('BOOK-' || br.id || '-%') OR a.id = ('BOOK-' || br.id)
            ORDER BY a.created_at DESC LIMIT 1
          ) ap ON TRUE
          WHERE br.status = ${status as string}
            AND (
              br.doctor_id = ${userId}
              OR (${clinicId} <> '' AND br.clinic_id = ${clinicId})
              OR br.clinic_id IN (SELECT visible_clinics(${userId}::int))
              OR br.doctor_id IN (SELECT invited_by_user_id FROM users WHERE id = ${userId} AND invited_by_user_id IS NOT NULL)
            )
          ORDER BY br.created_at DESC`
      : await sql`
          SELECT br.*, c.name AS clinic_name, pp.allergies AS profile_allergies, pp.blood_group AS profile_blood_group,
                 ap.status AS visit_status, ap.patient_id AS visit_patient_id,
                 (SELECT COUNT(*)::int FROM patient_file_shares fs JOIN patient_files pf ON pf.id = fs.file_id
                  WHERE fs.booking_id = br.id AND fs.revoked_at IS NULL AND pf.deleted_at IS NULL) AS file_count
          FROM booking_requests br
          LEFT JOIN clinics c ON c.id = br.clinic_id
          LEFT JOIN patient_profiles pp ON pp.id = br.profile_id
          -- What happened to the visit itself (in the OPD), so a booking that was
          -- consulted isn't shown as merely 'confirmed' with a Cancel button.
          LEFT JOIN LATERAL (
            SELECT a.status, a.patient_id FROM appointments a
            WHERE a.id = br.appointment_id OR a.id LIKE ('BOOK-' || br.id || '-%') OR a.id = ('BOOK-' || br.id)
            ORDER BY a.created_at DESC LIMIT 1
          ) ap ON TRUE
          WHERE (
              br.doctor_id = ${userId}
              OR (${clinicId} <> '' AND br.clinic_id = ${clinicId})
              OR br.clinic_id IN (SELECT visible_clinics(${userId}::int))
              OR br.doctor_id IN (SELECT invited_by_user_id FROM users WHERE id = ${userId} AND invited_by_user_id IS NOT NULL)
            )
          ORDER BY br.created_at DESC LIMIT 200`;
    res.json(rows);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.patch('/booking-requests/:id', requireAuth, async (req, res) => {
  const userId = req.user!.userId;
  const clinicId = req.user!.clinicId || '';
  const { status, notes } = req.body;
  if (!['confirmed', 'cancelled', 'pending'].includes(status)) {
    res.status(400).json({ error: 'Invalid status' }); return;
  }
  try {
    if (status === 'cancelled') {
      const [done] = await sql`
        SELECT a.status FROM booking_requests br
        JOIN appointments a ON a.id = br.appointment_id OR a.id LIKE ('BOOK-' || br.id || '-%')
        WHERE br.id = ${Number(req.params.id)} AND a.status IN ('in-consult', 'completed')
        LIMIT 1`;
      if (done) { res.status(409).json({ error: 'This patient has already been seen — the visit cannot be cancelled.' }); return; }
    }
    // Same tenant scope as GET: the doctor OR their same-clinic staff can action a booking.
    const rows = await sql`
      UPDATE booking_requests
      SET status = ${status}::text,
          notes = COALESCE(${notes ?? null}::text, notes),
          confirmed_at = CASE WHEN ${status}::text = 'confirmed' THEN NOW() ELSE NULL END,
          confirmed_by = CASE WHEN ${status}::text = 'confirmed' THEN ${userId}::integer ELSE NULL END
      WHERE id = ${Number(req.params.id)}
        AND (
          doctor_id = ${userId}
          OR (${clinicId} <> '' AND clinic_id = ${clinicId})
          OR clinic_id IN (SELECT visible_clinics(${userId}::int))
          OR doctor_id IN (SELECT invited_by_user_id FROM users WHERE id = ${userId} AND invited_by_user_id IS NOT NULL)
        )
      RETURNING *
    `;
    if (!rows.length) { res.status(404).json({ error: 'Not found' }); return; }
    const booking = rows[0];

    // Confirmed: OPD appointment, patient record (app bookings) and the patient's confirmation.
    if (status === 'confirmed') await onBookingConfirmed(booking, userId);

    // A booking from a patient account that the clinic declines: in the patient's bell too.
    if (status === 'cancelled' && booking.account_id) {
      const [doc] = await sql`SELECT name FROM users WHERE id = ${booking.doctor_id}`;
      const { addNotification } = await import('./lib/notify');
      const kind = booking.consultation_type === 'phone' ? 'phone consult' : booking.consultation_type === 'video' ? 'video consult' : 'booking';
      await addNotification(Number(booking.account_id), { type: 'booking_cancelled',
        title: `${(doc?.name as string) || 'The doctor'} cancelled your ${kind}`,
        message: `${booking.patient_name as string} · ${booking.preferred_date as string} at ${booking.preferred_time as string}${booking.notes ? ` · “${String(booking.notes).slice(0, 120)}”` : ''}. You can book another time.`,
        entityType: 'booking', entityId: String(booking.id), link: '/patient' });
    }
    // A booking from a patient account that the clinic declines: tell the patient.
    if (status === 'cancelled' && booking.account_id && booking.patient_email) {
      try {
        const [doc] = await sql`SELECT name FROM users WHERE id = ${booking.doctor_id}`;
        const { bookingDeclinedPatientEmail, sendMail } = await import('./lib/mailer');
        const mail = bookingDeclinedPatientEmail({ patientName: booking.patient_name as string, doctorName: (doc?.name as string) ?? 'The doctor',
          date: booking.preferred_date as string, time: booking.preferred_time as string, note: (booking.notes as string) || '' });
        sendMail(booking.patient_email as string, mail.subject, mail.html);
      } catch (e) { console.error('[decline notify]', e); }
      if (booking.appointment_id) await sql`UPDATE appointments SET status = 'cancelled' WHERE id = ${booking.appointment_id}`.catch(() => {});
    }

    res.json(booking);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Admin: Approvals & Rejections — requireSuperAdmin guards all ────────────

app.post('/admin/users/:id/approve', requireSuperAdmin, async (req, res) => {
  const userId = Number(req.params.id);

  try {
    const [who] = await sql`SELECT role FROM users WHERE id = ${userId}`;
    if (who && ['pharmacy', 'lab'].includes(who.role as string)) {
      const { partnerNotReady } = await import('./lib/partnerReady');
      const gap = await partnerNotReady(userId);
      if (gap) { res.status(400).json({ error: gap }); return; }
    }
    const { approvalEmailWithTime, sendMail } = await import('./lib/mailer');
    const now = new Date();

    // Update user status with timestamp
    const [user] = await sql`
      UPDATE users SET approval_status = 'approved', approved_at = ${now} WHERE id = ${userId}
      RETURNING id, name, email
    `;

    if (user && user.email) {
      const email = approvalEmailWithTime(user.name as string, now);
      sendMail(user.email as string, email.subject, email.html);
    }

    res.json({ success: true, message: 'Doctor approved and email sent' });
  } catch (error: any) {
    console.error('Approval error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/admin/users/:id/reject', requireSuperAdmin, async (req, res) => {
  const userId = Number(req.params.id);
  const { reason } = req.body;

  if (!reason) {
    return res.status(400).json({ error: 'Rejection reason is required' });
  }

  try {
    const { rejectionEmail, sendMail } = await import('./lib/mailer');
    const now = new Date();

    // Update user status with timestamp
    const [user] = await sql`
      UPDATE users SET approval_status = 'rejected', rejection_reason = ${reason}, rejected_at = ${now}
      WHERE id = ${userId}
      RETURNING id, name, email
    `;

    if (user && user.email) {
      const email = rejectionEmail(user.name as string, reason, now);
      sendMail(user.email as string, email.subject, email.html);
    }

    res.json({ success: true, message: 'Doctor rejected and email sent' });
  } catch (error: any) {
    console.error('Rejection error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/admin/users/:id/delete', requireSuperAdmin, async (req, res) => {
  const userId = Number(req.params.id);

  try {
    // Delete in correct order to avoid foreign key constraint violations
    // 1. Delete clinics first (they reference users.id)
    await sql`DELETE FROM clinics WHERE owner_id = ${userId}`;

    // 2. Delete associated settings and tokens
    await sql`DELETE FROM pad_settings WHERE user_id = ${userId}`;
    await sql`DELETE FROM refresh_tokens WHERE user_id = ${userId}`;

    // 3. Finally delete the user
    const [deleted] = await sql`
      DELETE FROM users WHERE id = ${userId}
      RETURNING id, name, role
    `;

    if (!deleted) {
      return res.status(404).json({ error: 'Doctor not found' });
    }

    res.json({ success: true, message: 'Doctor profile permanently deleted' });
  } catch (error: any) {
    console.error('Delete error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ─── Public event tracking (no auth — fires before login) ────────────────────

const BOT_UA = /bot|crawl|spider|slurp|facebookexternalhit|headless|lighthouse|pingdom|uptime|preview/i;
const text = (v: unknown, n: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
// City / region / country come from the website's and app's edge helpers (Vercel, Cloudflare).
const edge = (req: any, h: string): string | null => {
  const v = req.headers[h];
  if (typeof v !== 'string' || !v) return null;
  try { return text(decodeURIComponent(v), 60); } catch { return text(v, 60); }
};

async function insertEvent(req: any, e: any) {
  const ua = req.headers['user-agent'] ?? null;
  const site = e.site === 'web' || e.site === 'app' ? e.site : null;
  if (site === 'web' && ua && BOT_UA.test(ua)) return; // search-engine robots aren't visitors
  const visitor = typeof e.visitor_id === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(e.visitor_id) ? e.visitor_id : null;
  const city = edge(req, 'x-vy-city');
  // Sent through an edge helper: the address is the helper's, not the visitor's — not kept.
  const ip = req.headers['x-vy-edge'] ? null : (req.ip ?? null);
  await sql`
    INSERT INTO page_events (event_type, metadata, ip_address, user_agent, user_id, user_name, role, clinic_id, path, session_id,
                             visitor_id, site, source, campaign, city, region, country)
    VALUES (
      ${String(e.event_type).slice(0, 40)}, ${JSON.stringify(e.metadata ?? {})}, ${ip}, ${ua},
      ${e.user_id ?? null}, ${e.user_name ?? null}, ${e.role ?? null}, ${e.clinic_id ?? null}, ${text(e.path, 300)}, ${text(e.session_id, 60)},
      ${visitor}, ${site}, ${text(e.source, 60)}, ${text(e.campaign, 80)}, ${city}, ${edge(req, 'x-vy-region')}, ${edge(req, 'x-vy-country')}
    )
  `;
}

app.post('/api/events', async (req, res) => {
  const e = req.body as { event_type?: string };
  if (!e?.event_type) { res.status(400).json({ error: 'event_type required' }); return; }
  try { await insertEvent(req, e); } catch { /* analytics must never break the app */ }
  res.json({ ok: true });
});

// Batched events — the frontend flushes a queue to cut request volume.
app.post('/api/events/batch', async (req, res) => {
  const { events } = req.body as { events?: any[] };
  if (Array.isArray(events)) {
    for (const e of events.slice(0, 50)) {
      if (!e?.event_type) continue;
      try { await insertEvent(req, e); } catch { /* swallow */ }
    }
  }
  res.json({ ok: true });
});

// ─── User feedback (any logged-in user → super-admin) ────────────────────────
app.post('/feedback', requireAuth, async (req, res) => {
  const u = req.user!;
  const { rating, message, category, screenshot } = req.body as {
    rating?: number; message?: string; category?: string; screenshot?: string;
  };
  if (!message?.trim() && !rating) { res.status(400).json({ error: 'Rating or message required' }); return; }
  try {
    const [row] = await sql`
      INSERT INTO feedback (user_id, user_name, user_role, clinic_id, rating, category, message, screenshot)
      VALUES (${u.userId}, ${u.name ?? null}, ${u.role ?? null}, ${u.clinicId ?? null},
              ${rating ?? null}, ${category ?? null}, ${message?.trim() ?? ''}, ${screenshot || null})
      RETURNING id, created_at
    `;
    res.status(201).json({ ok: true, id: row.id });
  } catch (e: any) {
    console.error('[feedback]', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Email Service ────────────────────────────────────────────────────────────

app.post('/api/send-email', requireAuth, async (req, res) => {
  const { to, subject, body, templateName, bcc } = req.body;

  if (!to || !subject || !body) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  try {
    const brevoKey = process.env.BREVO_API_KEY;

    if (!brevoKey) {
      console.warn('⚠️  BREVO_API_KEY not set - email not sent to', to);
      return res.json({ success: false, message: 'Email service not configured' });
    }

    // Build BCC list from comma-separated string (if provided)
    const bccList = bcc
      ? String(bcc).split(',').map((e: string) => e.trim()).filter(Boolean).map((email: string) => ({ email }))
      : undefined;

    // Restore the original email logo URL used by the previously reliable
    // production template. The SVG asset itself has remained unchanged.
    const emailBody = String(body).replaceAll(
      'https://app.vyasaa.com/email-assets/vyasa-email-logo-v1.jpg',
      'https://app.vyasaa.com/logo.svg',
    );

    // Send via Brevo HTTP API
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': brevoKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        to: [{ email: to }],
        sender: { email: 'support@vyasaa.com', name: 'Vyasa Health' },
        ...(bccList?.length ? { bcc: bccList } : {}),
        subject,
        htmlContent: emailBody.replace(/\n/g, '<br>'),
      }),
    });

    if (!response.ok) {
      const error = await response.json();
      console.error('Brevo API error:', error);
      return res.status(response.status).json({ error: 'Failed to send email' });
    }

    res.json({ success: true, message: 'Email sent successfully' });
  } catch (error) {
    console.error('Email service error:', error);
    res.status(500).json({ error: 'Email service failed' });
  }
});

// ─── Global error handler (catches sync + async route errors) ────────────────

// ─── Drug KB (crowdsourced) ───────────────────────────────────────────────────

app.get('/api/drugs', requireAuth, async (req, res) => {
  const q = (req.query.q as string ?? '').trim();
  if (q.length < 2) { res.json([]); return; }
  const pattern = `%${q}%`;
  const rows = await sql`
    SELECT name, generic_name, brand_names, form, category,
           default_dose, default_frequency, default_duration, default_instructions, common_for
    FROM drugs
    WHERE name ILIKE ${pattern}
       OR generic_name ILIKE ${pattern}
       OR brand_names ILIKE ${pattern}
       OR common_for ILIKE ${pattern}
    ORDER BY
      CASE WHEN LOWER(name) LIKE LOWER(${q + '%'}) THEN 0 ELSE 1 END,
      LENGTH(name)
    LIMIT 10
  `;
  res.json(rows);
});

app.post('/api/drugs', requireAuth, async (req, res) => {
  const { name, genericName, form, category, defaultDose, defaultFrequency, defaultDuration, defaultInstructions, commonFor } = req.body as Record<string, string>;
  if (!name?.trim()) { res.status(400).json({ error: 'name required' }); return; }
  const cleanName = name.trim();
  const existing = await sql`SELECT id FROM drugs WHERE LOWER(name) = LOWER(${cleanName})`;
  if (existing.length > 0) { res.status(200).json({ existed: true }); return; }
  await sql`
    INSERT INTO drugs (name, generic_name, form, category, default_dose, default_frequency, default_duration, default_instructions, common_for, added_by)
    VALUES (${cleanName}, ${genericName ?? ''}, ${form ?? ''}, ${category ?? ''}, ${defaultDose ?? ''}, ${defaultFrequency ?? ''}, ${defaultDuration ?? ''}, ${defaultInstructions ?? ''}, ${commonFor ?? ''}, ${req.user!.userId})
  `;
  res.status(201).json({ saved: true });
});

app.use((err: Error & { status?: number; type?: string }, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // A request the body reader refused (too large, broken JSON) is the sender's
  // problem, not a server fault: say so, so the app does not keep retrying it.
  if (err.type === 'entity.too.large' || err.status === 413) {
    if (!res.headersSent) res.status(413).json({ error: 'This is too large to save. Remove large photos or files and save again.' });
    return;
  }
  if (err.type === 'entity.parse.failed' || (typeof err.status === 'number' && err.status >= 400 && err.status < 500)) {
    if (!res.headersSent) res.status(err.status ?? 400).json({ error: 'The request could not be read. Please try again.' });
    return;
  }
  console.error('[unhandled route error]', err);
  recordEvent('server_error', `${req.method} ${req.path.replace(/\/\d+(?=\/|$)/g, '/:id')}: ${err.message}`.slice(0, 300));
  if (res.headersSent) return;
  // In production, never expose raw error messages (may leak DB schema/internals)
  const message = process.env.NODE_ENV === 'production'
    ? 'An unexpected error occurred. Please try again.'
    : err.message;
  res.status(500).json({ error: message });
});

// ─── Boot ─────────────────────────────────────────────────────────────────────

const PORT = Number(process.env.PORT ?? 3001);

async function start() {
  await runMigrations();
  await loadBlocked();
  startFollowUpReminders();
  startCareWatch();
  void startCampaignWorker().catch(e => console.error('[campaign worker start]', e));
  try {
    const n = await backfillMissingMrns();
    if (n) console.log(`🪪 Gave ${n} patient(s) without an MRN one`);
  } catch (e) { console.error('MRN backfill failed', e); }
  try {
    const { tidyConsultTests } = await import('./lib/consultTests');
    const t = await tidyConsultTests();
    if (t) console.log(`🧪 Removed ${t} test(s) taken out of their consultation`);
  } catch (e) { console.error('Consultation tests tidy failed', e); }

  // Ensure superadmin exists — credentials MUST come from env vars, never hardcoded
  const saEmail = process.env.SUPERADMIN_EMAIL;
  const saPass  = process.env.SUPERADMIN_PASSWORD;
  if (saEmail && saPass) {
    const [sa] = await sql`SELECT id FROM users WHERE role = 'superadmin' LIMIT 1`;
    if (!sa) {
      const hash = await bcrypt.hash(saPass, 12);
      await sql`
        INSERT INTO users (name, email, password_hash, role, approval_status)
        VALUES ('Vyasa Admin', ${saEmail}, ${hash}, 'superadmin', 'approved')
        ON CONFLICT DO NOTHING
      `;
      console.log(`🔑 Superadmin bootstrapped: ${saEmail}`);
    }
  } else {
    console.warn('⚠️  SUPERADMIN_EMAIL / SUPERADMIN_PASSWORD not set — superadmin not bootstrapped');
  }

  server.listen(PORT, () => {
    console.log(`🚀 Vyasa backend running on port ${PORT}`);
    // Pictures older consultations kept inside the database move to file storage (in the background).
    setTimeout(() => { moveOldVisitFiles().catch(e => console.error('[visit files]', e)); }, 15_000);
    setTimeout(() => { tidyOldMedicines().catch(e => console.error('[medicines]', e)); }, 20_000);
  });
}

start().catch(err => {
  console.error('Failed to start:', err);
  process.exit(1);
});
