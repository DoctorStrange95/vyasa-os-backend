import nodemailer from 'nodemailer';
import { recordEvent } from './events';

// Email transport, in order of preference:
//   1. BREVO_API_KEY — Brevo HTTP API over port 443. REQUIRED on Render free
//      tier, which blocks ALL outbound SMTP ports (25/465/587).
//   2. SMTP_HOST/PORT/USER/PASS — classic SMTP (works on hosts without the block)
// SMTP_FROM is used by both, e.g. 'Vyasa Health <support@vyasaa.com>'.
// If neither is configured, emails are skipped with a console warning.

const BREVO_KEY = process.env.BREVO_API_KEY;
const smtpConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);

const transporter = !BREVO_KEY && smtpConfigured
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT ?? 587),
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      // Fail fast instead of hanging silently when the SMTP host is unreachable
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
    })
  : null;

if (BREVO_KEY) {
  console.log('✉️  Mailer ready: Brevo HTTP API (port 443)');
} else if (transporter) {
  transporter.verify()
    .then(() => console.log(`✉️  SMTP ready (${process.env.SMTP_HOST} as ${process.env.SMTP_USER})`))
    .catch(err => console.error(`✉️  SMTP VERIFY FAILED (${process.env.SMTP_HOST}): ${err.message}`));
} else {
  console.warn('✉️  No BREVO_API_KEY or SMTP_* env vars — transactional emails are disabled.');
}

const FROM = process.env.SMTP_FROM ?? 'Vyasa Health <no-reply@vyasaa.com>';

function parseFrom(): { name?: string; email: string } {
  const m = FROM.match(/^(.*)<(.+)>\s*$/);
  return m ? { name: m[1].trim().replace(/^"|"$/g, ''), email: m[2].trim() } : { email: FROM.trim() };
}

async function sendViaBrevoApi(to: string, subject: string, html: string, cc: string[] = [], headers: Record<string, string> = {}, replyTo = ''): Promise<void> {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': BREVO_KEY!, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: parseFrom(),
      to: [{ email: to }],
      ...(cc.length ? { cc: cc.map(email => ({ email })) } : {}),
      subject,
      htmlContent: html,
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(replyTo ? { replyTo: { email: replyTo } } : {}),
    }),
  });
  if (!res.ok) throw new Error(`Brevo API ${res.status}: ${await res.text()}`);
}
const TEAL = '#0d9488';
const NAVY = '#0f2040';

/** An optional picture across the top of an email, under the Vyasa header. */
export interface EmailBanner { url: string; alt?: string; link?: string }
const bannerRow = (b?: EmailBanner) => {
  if (!b?.url || !/^https?:\/\//.test(b.url)) return '';
  const img = `<img src="${escapeHtml(b.url)}" width="520" alt="${escapeHtml(b.alt ?? '')}" style="display:block;width:100%;max-width:520px;height:auto;border:0" />`;
  return `<tr><td style="padding:0;line-height:0">${b.link ? `<a href="${escapeHtml(b.link)}">${img}</a>` : img}</td></tr>`;
};

function layout(title: string, body: string, banner?: EmailBanner): string {
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 0">
    <tr><td align="center">
      <table width="520" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:14px;overflow:hidden">
        <tr><td style="background:${NAVY};padding:18px 28px">
          <table cellpadding="0" cellspacing="0"><tr>
            <td><img src="https://www.vyasaa.com/logo.png" width="36" height="36" alt="Vyasa" style="display:block;border-radius:8px" /></td>
            <td style="padding-left:12px"><span style="color:#ffffff;font-size:18px;font-weight:bold">Vyasa Integrated Healthcare</span></td>
          </tr></table>
        </td></tr>${bannerRow(banner)}
        <tr><td style="padding:28px">
          <h2 style="margin:0 0 14px;color:#0f172a;font-size:20px">${title}</h2>
          ${body}
        </td></tr>
        <tr><td style="padding:16px 28px;border-top:1px solid #f1f5f9">
          <p style="margin:0;color:#94a3b8;font-size:12px">Vyasa Integrated Healthcare · <a href="https://vyasaa.com" style="color:${TEAL};text-decoration:none">vyasaa.com</a></p>
        </td></tr>
      </table>
    </td></tr>
  </table></body></html>`;
}

// Fire-and-forget — never block or fail a request because of email
export function sendMail(to: string, subject: string, html: string, cc: string[] = []): void {
  if (!BREVO_KEY && !transporter) { console.warn(`✉️  skipped (mailer unconfigured): "${subject}" → ${to}`); return; }
  if (!to) { console.warn(`✉️  skipped (no recipient): "${subject}"`); return; }
  if (/\.invalid$/i.test(to)) return; // clinic pharmacy / lab accounts have no inbox of their own
  console.log(`✉️  sending "${subject}" → ${to}…`);
  const send = BREVO_KEY
    ? sendViaBrevoApi(to, subject, html, cc)
    : transporter!.sendMail({ from: FROM, to, cc, subject, html }).then(() => undefined);
  send
    .then(() => console.log(`✉️  sent "${subject}" → ${to}`))
    .catch(err => {
      console.error(`✉️  FAILED "${subject}" → ${to}:`, err.message);
      recordEvent('email_failed', `Email not sent: "${subject}"`, { to, reason: String(err.message).slice(0, 300) });
    });
}

/**
 * Send one email and wait for the result (throws if it could not be sent).
 * Used where each send is tracked — campaigns. Transactional mail keeps using
 * sendMail (fire-and-forget).
 */
export async function sendMailNow(to: string, subject: string, html: string, headers: Record<string, string> = {}): Promise<void> {
  if (/\.invalid$/i.test(to)) return;
  if (BREVO_KEY) return sendViaBrevoApi(to, subject, html, [], headers);
  if (transporter) { await transporter.sendMail({ from: FROM, to, subject, html, headers }); return; }
  throw new Error('Email is not set up on the server');
}

/** Where people's replies should land (the team inbox, not no-reply). */
const SUPPORT = process.env.SUPPORT_EMAIL || 'support@vyasaa.com';
/** The Vyasa team's inbox, for alerts the team should act on. */
export const TEAM_INBOX = SUPPORT;

/** One email the person is expected to reply to — replies go to the team inbox. Throws if not sent. */
export async function sendReplyableMail(to: string, subject: string, html: string, replyTo: string = SUPPORT): Promise<void> {
  if (BREVO_KEY) return sendViaBrevoApi(to, subject, html, [], {}, replyTo);
  if (transporter) { await transporter.sendMail({ from: FROM, to, subject, html, replyTo }); return; }
  throw new Error('Email is not set up on the server');
}

/** A plain written message from the team, in the Vyasa layout. */
export function teamEmail(title: string, text: string): string {
  const body = text.split(/\n{2,}/).map(par =>
    `<p style="color:#475569;font-size:14px;line-height:1.7;margin:0 0 12px">${escapeHtml(par).replace(/\n/g, '<br/>')}</p>`).join('');
  return layout(escapeHtml(title), body);
}

/** To a doctor waiting for approval: send us your registration certificate. */
export function certificateRequestEmail(doctorName: string): { subject: string; html: string } {
  const name = escapeHtml(doctorName.replace(/^\s*(dr\.?\s+)+/i, '').trim());
  return {
    subject: `Action needed to approve your Vyasa account, Dr. ${name}`,
    html: layout('One step to activate your account', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Dear Dr. ${name},</p>
      <p style="color:#475569;font-size:14px;line-height:1.7">Thank you for registering with Vyasa. Your account is waiting for approval.</p>
      <p style="color:#475569;font-size:14px;line-height:1.7">We could not confirm your medical registration online. Please <strong>upload your medical registration certificate</strong> — sign in at app.vyasaa.com and you'll see the upload button. A photo or PDF is fine. You can also reply to this email with it attached.</p>
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/login" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Upload certificate →</a></p>
      <p style="color:#475569;font-size:14px;line-height:1.7">We usually approve within a few hours of receiving it. This keeps Vyasa a trusted place for genuine, practising doctors — thank you for understanding.</p>
      <p style="color:#475569;font-size:14px;line-height:1.7;margin-top:18px">Warm regards,<br/>Dr Nilanjan Roy (MD, AIIMS)<br/>Founder, Vyasa</p>`),
  };
}

/** To a pharmacy or lab whose application was not approved. */
export function partnerRejectedEmail(name: string, kind: string, reason: string): { subject: string; html: string } {
  const label = kind === 'lab' ? 'lab' : 'pharmacy';
  return {
    subject: `Your ${label} registration on Vyasa — update needed`,
    html: layout('Registration update needed', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Hi ${escapeHtml(name)},</p>
      <p style="color:#475569;font-size:14px;line-height:1.7">Thank you for registering your ${label} with Vyasa. We could not approve it yet.</p>
      <p style="background:#fef2f2;border-left:4px solid #dc2626;padding:14px;border-radius:4px;color:#7f1d1d;font-size:13px;line-height:1.6"><strong>Reason:</strong> ${escapeHtml(reason)}</p>
      <p style="color:#475569;font-size:14px;line-height:1.7">Reply to this email or write to <strong>${SUPPORT}</strong> and we'll help you finish.</p>`),
  };
}

/** To a patient: their follow-up with a doctor is due soon. */
export function followUpReminderEmail(d: { name: string; forWhom: string; doctor: string; due: string; link: string }): { subject: string; html: string } {
  return {
    subject: `Follow-up with ${d.doctor} is due ${d.due}`,
    html: layout('Time for your follow-up', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Hi ${escapeHtml(d.name)},</p>
      <p style="color:#475569;font-size:14px;line-height:1.7">${escapeHtml(d.doctor)} asked ${escapeHtml(d.forWhom)} to come back for a follow-up <b>${escapeHtml(d.due)}</b>.</p>
      <p style="margin:22px 0"><a href="${d.link}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Book follow-up →</a></p>
      <p style="color:#94a3b8;font-size:12px;line-height:1.6">Feeling better, or already booked? You can ignore this.</p>`),
  };
}

/** To someone who filled the consult form but didn't finish: one reminder, no health details in it. */
export function consultDraftReminderEmail(link: string): { subject: string; html: string } {
  return {
    subject: 'Your doctor consultation is one step away',
    html: layout('Your request is saved', `
      <p style="color:#475569;font-size:14px;line-height:1.7">You started a request to consult a doctor on Vyasa, but it wasn't sent to doctors yet.</p>
      <p style="color:#475569;font-size:14px;line-height:1.7">Your details are saved. Tap below, check them, and send — a doctor can call or see you soon after.</p>
      <p style="margin:22px 0"><a href="${link}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Continue my request →</a></p>
      <p style="color:#94a3b8;font-size:12px;line-height:1.6">Already sorted, or didn't ask for this? You can ignore this email — we won't remind you again. The saved details are deleted after 30 days.</p>`),
  };
}

/** A doctor's one-time invitation to a colleague. */
export function colleagueInviteEmail(d: { inviter: string; specialty: string; note: string; link: string }): { subject: string; html: string } {
  const who = escapeHtml(d.inviter);
  return {
    subject: `${d.inviter} invited you to Vyasa`,
    html: layout(`${who} invited you to Vyasa`, `
      <p style="color:#475569;font-size:14px;line-height:1.7">${who}${d.specialty ? ` (${escapeHtml(d.specialty)})` : ''} uses Vyasa for prescriptions, patient records and online bookings — and thinks you'd find it useful too.</p>
      ${d.note ? `<p style="background:#f0fdfa;border-left:4px solid ${TEAL};padding:12px 14px;border-radius:4px;color:#134e4a;font-size:13px;line-height:1.6;white-space:pre-line">${escapeHtml(d.note)}</p>` : ''}
      <p style="color:#475569;font-size:14px;line-height:1.7">It's free for doctors and takes 2 minutes to join.</p>
      <p style="margin:22px 0"><a href="${d.link}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Join Vyasa →</a></p>
      <p style="color:#94a3b8;font-size:12px;line-height:1.6">You got this email because ${who} asked us to invite you. We won't email you again about it.</p>`),
  };
}

/** A campaign email: the message, an optional button, the unsubscribe line and an open pixel. */
export function campaignEmail(d: { title: string; bodyHtml: string; ctaLabel?: string; ctaUrl?: string; unsubscribeUrl: string; pixelUrl: string; image?: EmailBanner }): string {
  const button = d.ctaLabel && d.ctaUrl
    ? `<p style="margin:24px 0"><a href="${d.ctaUrl}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">${escapeHtml(d.ctaLabel)}</a></p>` : '';
  return layout(d.title, `${d.bodyHtml}${button}
    <p style="color:#94a3b8;font-size:11px;line-height:1.6;margin-top:28px">You're receiving this because you have an account on Vyasa.
      <a href="${d.unsubscribeUrl}" style="color:#94a3b8">Unsubscribe from updates</a> — you'll still get messages about your bookings and orders.</p>
    <img src="${d.pixelUrl}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px" />`, d.image);
}

/** An email from the Vyasa team to one person (CRM → person → Email). Replies reach the team inbox. */
export function directEmail(d: { title: string; bodyHtml: string; ctaLabel?: string; ctaUrl?: string; image?: EmailBanner }): string {
  const button = d.ctaLabel && d.ctaUrl
    ? `<p style="margin:24px 0"><a href="${escapeHtml(d.ctaUrl)}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">${escapeHtml(d.ctaLabel)}</a></p>` : '';
  return layout(d.title, `${d.bodyHtml}${button}
    <p style="color:#94a3b8;font-size:11px;line-height:1.6;margin-top:28px">Sent by the Vyasa team. Just reply to this email to reach us.</p>`, d.image);
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]!));
}

export function partnerApplicationNotification(application: {
  partnerType: string;
  organisation: string;
  contactName: string;
  email: string;
  phone: string;
  location: string;
  note: string;
}): { subject: string; html: string } {
  const type = application.partnerType === 'lab' ? 'Laboratory' : 'Pharmacy';
  const field = (label: string, value: string) =>
    `<p style="margin:0 0 10px;color:#475569;font-size:14px"><strong style="color:#0f172a">${label}:</strong> ${escapeHtml(value || '—')}</p>`;

  return {
    subject: `New ${type.toLowerCase()} partnership interest — ${application.organisation}`,
    html: layout(`New ${type} partnership interest`, `
      <p style="color:#475569;font-size:14px;line-height:1.7">A new partnership interest was saved in Vyasa Super Admin.</p>
      ${field('Organisation', application.organisation)}
      ${field('Contact', application.contactName)}
      ${field('Email', application.email)}
      ${field('Phone', application.phone)}
      ${field('Location', application.location)}
      ${field('Notes', application.note)}
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/app/admin" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Review in Super Admin →</a></p>`),
  };
}

// ─── Templates ────────────────────────────────────────────────────────────────

export function approvalEmail(doctorName: string): { subject: string; html: string } {
  return {
    subject: '🎉 Your Vyasa account is verified — welcome aboard!',
    html: layout('Congratulations, ' + drName(doctorName) + '!', `
      <p style="color:#475569;font-size:14px;line-height:1.7">
        Your medical registration has been <strong>verified</strong> and your account is now active.
        You can sign in and start using the full Vyasa Health OS platform — digital prescriptions,
        your public booking page, patient records, and more.
      </p>
      <p style="margin:22px 0">
        <a href="https://app.vyasaa.com/login" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Open Vyasa Health OS →</a>
      </p>
      <p style="color:#94a3b8;font-size:12px;line-height:1.6">
        Tip: complete your public profile (photo, services, schedule) under My Profile → Public Profile
        so patients can find and book you at vyasaa.com.
      </p>`),
  };
}

export function rejectionEmail(doctorName: string, reason: string, rejectedAt?: Date): { subject: string; html: string } {
  const timestamp = rejectedAt ? new Date(rejectedAt).toLocaleString('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }) : '—';

  return {
    subject: 'Your Vyasa registration — updates needed',
    html: layout('Registration update needed', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Hi ${drName(doctorName)},</p>
      <p style="color:#475569;font-size:14px;line-height:1.7">
        Thank you for registering with Vyasa Integrated Healthcare. Your account requires updates before approval.
      </p>
      <p style="background:#fef2f2;border-left:4px solid #dc2626;padding:14px;border-radius:4px;color:#7f1d1d;font-size:13px;line-height:1.6">
        <strong>Reason:</strong> ${reason}<br>
        <strong style="font-size:12px;color:#9f1239">Decision on:</strong> <span style="font-size:12px">${timestamp}</span>
      </p>
      <p style="color:#475569;font-size:14px;line-height:1.7">
        Please update your information and reapply. If you have questions, contact our support team at <strong>support@vyasaa.com</strong>.
      </p>
      <p style="margin:22px 0">
        <a href="https://app.vyasaa.com/login" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Reapply now →</a>
      </p>`),
  };
}

export function approvalEmailWithTime(doctorName: string, approvedAt?: Date): { subject: string; html: string } {
  const timestamp = approvedAt ? new Date(approvedAt).toLocaleString('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }) : '—';

  return {
    subject: '🎉 Your Vyasa account is verified — welcome aboard!',
    html: layout('Congratulations, ' + drName(doctorName) + '!', `
      <p style="color:#475569;font-size:14px;line-height:1.7">
        Your medical registration has been <strong>verified</strong> and your account is now active.
        You can sign in and start using the full Vyasa Health OS platform — digital prescriptions,
        your public booking page, patient records, and more.
      </p>
      <p style="background:#f0fdf4;border-left:4px solid #16a34a;padding:14px;border-radius:4px;color:#166534;font-size:12px;line-height:1.6">
        <strong>Approved on:</strong> ${timestamp}
      </p>
      <p style="margin:22px 0">
        <a href="https://app.vyasaa.com/login" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Open Vyasa Health OS →</a>
      </p>
      <p style="color:#94a3b8;font-size:12px;line-height:1.6">
        Tip: complete your public profile (photo, services, schedule) under My Profile → Public Profile
        so patients can find and book you at vyasaa.com.
      </p>`),
  };
}

export function newUserRegistrationEmail(d: {
  doctorName: string; email: string; phone: string; specialty: string;
  degrees: string; regNumber: string; regState: string; city?: string; state?: string;
}): { subject: string; html: string } {
  return {
    subject: `📝 New doctor registration: ${drName(d.doctorName)}`,
    html: layout('New Registration Pending Review', `
      <p style="color:#475569;font-size:14px;line-height:1.7">
        A new doctor has registered and is awaiting verification. Please review their details below.
      </p>
      <table cellpadding="8" style="font-size:13px;color:#0f172a;width:100%;border-collapse:collapse">
        <tr style="background:#f1f5f9"><td style="padding:10px;font-weight:bold;color:#64748b">Name</td><td style="padding:10px">${d.doctorName}</td></tr>
        <tr><td style="padding:10px;font-weight:bold;color:#64748b">Email</td><td style="padding:10px">${d.email}</td></tr>
        <tr style="background:#f1f5f9"><td style="padding:10px;font-weight:bold;color:#64748b">Phone</td><td style="padding:10px">${d.phone}</td></tr>
        <tr><td style="padding:10px;font-weight:bold;color:#64748b">Specialty</td><td style="padding:10px">${d.specialty}</td></tr>
        <tr style="background:#f1f5f9"><td style="padding:10px;font-weight:bold;color:#64748b">Degrees</td><td style="padding:10px">${d.degrees}</td></tr>
        <tr><td style="padding:10px;font-weight:bold;color:#64748b">MCI / License</td><td style="padding:10px"><strong>${d.regNumber}</strong></td></tr>
        <tr style="background:#f1f5f9"><td style="padding:10px;font-weight:bold;color:#64748b">State (Registration)</td><td style="padding:10px">${d.regState}</td></tr>
        ${d.city ? `<tr><td style="padding:10px;font-weight:bold;color:#64748b">City</td><td style="padding:10px">${d.city}</td></tr>` : ''}
        ${d.state ? `<tr style="background:#f1f5f9"><td style="padding:10px;font-weight:bold;color:#64748b">State (Practice)</td><td style="padding:10px">${d.state}</td></tr>` : ''}
      </table>
      <p style="margin:22px 0">
        <a href="https://app.vyasaa.com/app/admin" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Review Registration →</a>
      </p>
      <p style="color:#94a3b8;font-size:12px;line-height:1.6;margin-top:18px">
        Verify medical credentials and approve or request corrections.
      </p>`),
  };
}

/** A doctor's name with "Dr." written once, however it was stored ("Dr. Asha", "Dr Asha" or "Asha"). */
export function drName(name: string | null | undefined): string {
  return `Dr. ${String(name ?? '').replace(/^\s*(dr\.?\s+)+/i, '').trim()}`;
}

export function newBookingDoctorEmail(d: {
  doctorName: string; patientName: string; patientPhone: string;
  date: string; time: string; clinicName?: string; reason?: string; consultType?: 'offline' | 'phone' | 'video';
}): { subject: string; html: string } {
  const kind = d.consultType === 'phone' ? 'Phone consult' : d.consultType === 'video' ? 'Video consult' : '';
  return {
    subject: `🩺 New ${kind ? kind.toLowerCase() : 'booking'} request — ${d.patientName}, ${d.date} ${d.time}`,
    html: layout('New appointment request', `
      <p style="color:#475569;font-size:14px;line-height:1.7">${drName(d.doctorName)}, a patient just requested ${kind ? `a <strong>${kind.toLowerCase()}</strong>` : 'an appointment'}:</p>
      <table cellpadding="6" style="font-size:14px;color:#0f172a">
        <tr><td style="color:#94a3b8">Patient</td><td><strong>${d.patientName}</strong></td></tr>
        <tr><td style="color:#94a3b8">Phone</td><td>+91 ${d.patientPhone}</td></tr>
        <tr><td style="color:#94a3b8">When</td><td><strong>${d.date} at ${d.time}</strong></td></tr>
        ${kind ? `<tr><td style="color:#94a3b8">Type</td><td><strong>${kind}</strong>${d.consultType === 'phone' ? ' — please call the patient at this time' : ''}</td></tr>` : ''}
        ${d.clinicName ? `<tr><td style="color:#94a3b8">Clinic</td><td>${d.clinicName}</td></tr>` : ''}
        ${d.reason ? `<tr><td style="color:#94a3b8">Reason</td><td>${d.reason}</td></tr>` : ''}
      </table>
      <p style="margin:22px 0 0">
        <a href="https://app.vyasaa.com/app/bookings" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Confirm or manage →</a>
      </p>`),
  };
}

export function bookingConfirmedPatientEmail(d: {
  patientName: string; doctorName: string; date: string; time: string;
  clinicName?: string; clinicAddress?: string; clinicPhone?: string; fee?: number | null;
  mode?: string; meetLink?: string; payFirst?: number | null;
}): { subject: string; html: string } {
  // Names are stored with "Dr." already — don't print "Dr. Dr.".
  const doctor = `Dr. ${d.doctorName.replace(/^dr\.?\s*/i, '')}`;
  const kind = d.mode === 'video' ? 'video consultation' : d.mode === 'phone' ? 'phone consultation' : 'appointment';
  const remote = d.mode === 'video' || d.mode === 'phone';
  return {
    subject: `✅ ${kind[0].toUpperCase()}${kind.slice(1)} confirmed — ${doctor}, ${d.date} ${d.time}`,
    html: layout(`Your ${kind} is confirmed`, `
      <p style="color:#475569;font-size:14px;line-height:1.7">Hi ${escapeHtml(d.patientName)}, ${escapeHtml(doctor)} has confirmed your ${kind}.</p>
      ${d.payFirst ? `<p style="background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:12px 14px;color:#92400e;font-size:14px;line-height:1.7"><b>Please pay ₹${d.payFirst} to confirm.</b> Open the Vyasa app → Payment due, pay to the doctor's UPI ID, then tap “I've paid”.${d.mode === 'video' ? ' The video link opens once the doctor confirms your payment.' : ''}</p>` : ''}
      ${d.mode === 'video' && d.meetLink && !d.payFirst ? `<p style="margin:18px 0"><a href="${escapeHtml(d.meetLink)}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Join the video call →</a></p>
      <p style="color:#94a3b8;font-size:12px">Open this link at the time below, on your phone or computer. No app or account needed.</p>` : ''}
      ${d.mode === 'phone' ? `<p style="color:#0f172a;font-size:14px;line-height:1.7"><b>The doctor will call you</b> on your registered mobile number at the time below. Keep your phone with you.</p>` : ''}
      <table cellpadding="6" style="font-size:14px;color:#0f172a">
        <tr><td style="color:#94a3b8">Date & time</td><td><strong>${d.date} at ${d.time}</strong></td></tr>
        ${d.clinicName ? `<tr><td style="color:#94a3b8">Clinic</td><td>${d.clinicName}</td></tr>` : ''}
        ${d.clinicAddress ? `<tr><td style="color:#94a3b8">Address</td><td>${d.clinicAddress}</td></tr>` : ''}
        ${d.clinicPhone ? `<tr><td style="color:#94a3b8">Contact</td><td>${d.clinicPhone}</td></tr>` : ''}
        ${d.fee ? `<tr><td style="color:#94a3b8">Consultation fee</td><td>₹${d.fee}</td></tr>` : ''}
      </table>
      <p style="color:#94a3b8;font-size:12px;line-height:1.6;margin-top:18px">
        ${remote ? 'If the doctor finds you need to be seen in person, they will tell you.' : 'Please arrive 10 minutes early. If you need to reschedule, call the clinic directly.'}
      </p>`),
  };
}

// ─── Patient / pharmacy / lab accounts ───────────────────────────────────────

/** A one-time code for sign-up or password reset. */
export function emailCodeEmail(code: string, purpose: 'signup' | 'reset' | 'login', via: 'mrn' | 'email' = 'mrn'): { subject: string; html: string } {
  const what = purpose === 'reset' ? 'reset your Vyasa password' : purpose === 'login' ? (via === 'mrn' ? 'sign in to Vyasa with your MRN' : 'sign in to Vyasa') : 'create your Vyasa account';
  return {
    subject: `${code} is your Vyasa code`,
    html: layout('Your Vyasa code', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Use this code to ${what}:</p>
      <p style="font-size:32px;font-weight:800;letter-spacing:8px;color:#0f172a;margin:18px 0">${code}</p>
      <p style="color:#94a3b8;font-size:12px;line-height:1.6">It works for 10 minutes. If you did not ask for it, you can ignore this email — nothing changes without the code.</p>`),
  };
}

/** Sent when the superadmin approves a pharmacy or lab. */
export function partnerApprovedEmail(name: string, kind: string): { subject: string; html: string } {
  const label = kind === 'lab' ? 'lab' : 'pharmacy';
  return {
    subject: `Your ${label} is approved on Vyasa`,
    html: layout(`${escapeHtml(name)} is approved`, `
      <p style="color:#475569;font-size:14px;line-height:1.7">Your ${label} account has been verified and is now active.</p>
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/login" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Sign in to Vyasa →</a></p>`),
  };
}

/** To a doctor whose clinic has no address / opening days: nearby patients can't find or book them. */
export function clinicSetupNudgeEmail(d: { doctorName: string; link: string; missing: string }): { subject: string; html: string } {
  const name = d.doctorName.replace(/^\s*dr\.?\s*/i, '');
  return {
    subject: 'Patients near you are looking for a doctor — add your clinic (1 minute)',
    html: layout('Let nearby patients find you', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Dear Dr. ${escapeHtml(name)},</p>
      <p style="color:#475569;font-size:14px;line-height:1.7">Patients on Vyasa are asking for doctors near them. Your profile is live, but your clinic
        doesn't have <b>${escapeHtml(d.missing)}</b> yet — so these requests can't reach you, and your page shows “Online booking opening soon”.</p>
      <p style="color:#0f172a;font-size:14px;line-height:1.8;margin:16px 0 6px"><b>It takes about a minute:</b></p>
      <ol style="color:#475569;font-size:14px;line-height:1.8;margin:0 0 16px;padding-left:20px">
        <li>Open your clinic in Vyasa (button below).</li>
        <li>Tap <b>Use GPS</b> at the clinic — the address, city and pincode fill in.</li>
        <li>Tick your days and hours, and <b>Save</b>.</li>
      </ol>
      <p style="margin:22px 0"><a href="${d.link}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Set up my clinic →</a></p>
      <p style="color:#64748b;font-size:13px;line-height:1.7">Phone and video consults already work without a clinic — keep Vyasa open to receive those requests.</p>`),
  };
}

/** To a patient on the waitlist: a pharmacy / lab near them is now on Vyasa. */
export function serviceNearYouEmail(d: { patientName: string; kind: 'pharmacy' | 'lab'; partnerName: string; city: string }): { subject: string; html: string } {
  const label = d.kind === 'lab' ? 'lab' : 'pharmacy';
  return {
    subject: `A ${label} near you is now on Vyasa — ${d.partnerName}`,
    html: layout(`${d.kind === 'lab' ? 'Lab tests' : 'Medicines'} near you, on Vyasa`, `
      <p style="color:#475569;font-size:14px;line-height:1.7">Hi ${escapeHtml(d.patientName)}, you asked us to tell you. <b>${escapeHtml(d.partnerName)}</b>${d.city ? ` in ${escapeHtml(d.city)}` : ''}
        has joined Vyasa. You can now send your ${d.kind === 'lab' ? 'tests' : 'prescription'} to them from your health records and get a price back.</p>
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/patient/records" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Open my health records →</a></p>`),
  };
}

/** Tells the superadmin a pharmacy or lab signed up and is waiting for approval. */
export function newPartnerSignupEmail(d: { kind: string; name: string; contactName: string; email: string; phone: string; licence: string; address: string }): { subject: string; html: string } {
  const label = d.kind === 'lab' ? 'Lab' : 'Pharmacy';
  const field = (l: string, v: string) => `<p style="margin:0 0 10px;color:#475569;font-size:14px"><strong style="color:#0f172a">${l}:</strong> ${escapeHtml(v || '—')}</p>`;
  return {
    subject: `New ${label.toLowerCase()} waiting for approval — ${d.name}`,
    html: layout(`New ${label} sign-up`, `
      ${field('Name', d.name)}${field('Contact', d.contactName)}${field('Email', d.email)}${field('Phone', d.phone)}
      ${field(d.kind === 'lab' ? 'Registration / NABL' : 'Drug licence', d.licence)}${field('Address', d.address)}
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/app/admin" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Review in Super Admin →</a></p>`),
  };
}

/** A booking made from the patient's account that the clinic could not take. */
export function bookingDeclinedPatientEmail(d: { patientName: string; doctorName: string; date: string; time: string; note: string }): { subject: string; html: string } {
  return {
    subject: `Your booking with ${d.doctorName} was not confirmed`,
    html: layout('Booking not confirmed', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Dear ${escapeHtml(d.patientName)}, ${escapeHtml(d.doctorName)} could not confirm your visit on
        <b>${escapeHtml(d.date)}</b> at <b>${escapeHtml(d.time)}</b>.</p>
      ${d.note ? `<p style="color:#475569;font-size:14px;line-height:1.7"><b>Note from the clinic:</b> ${escapeHtml(d.note)}</p>` : ''}
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/patient/book" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Book another time →</a></p>`),
  };
}

/** A patient nearby is looking for a doctor of this speciality. */
export function newCareRequestDoctorEmail(d: { doctorName: string; specialty: string; complaint: string; when: string; area: string; age: string; mode?: string; reminder?: boolean }): { subject: string; html: string } {
  // What the patient asked for: a video call, a phone call, or a visit to the clinic.
  const wants = d.mode === 'video' ? 'a video consultation' : d.mode === 'phone' ? 'a phone consultation' : 'to see a doctor in person';
  // A call can come from anywhere in India: "near you" only for a clinic visit.
  const remote = d.mode === 'video' || d.mode === 'phone';
  const spec = d.specialty ? ` (${d.specialty})` : '';
  return {
    subject: remote
      ? (d.reminder ? `Still waiting: a patient wants ${wants}${spec}` : `A patient wants ${wants}${spec}`)
      : d.reminder
        ? `Still waiting: a patient near you needs ${d.specialty ? `a ${d.specialty} doctor` : 'a doctor'}`
        : `A patient near you is looking for ${d.specialty ? `a ${d.specialty} doctor` : 'a doctor'}`,
    html: layout(d.reminder ? 'A patient is still waiting for a doctor' : remote ? 'New request from a patient' : 'New request from a patient nearby', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Dear ${escapeHtml(d.doctorName)}, a patient ${d.area ? `(${escapeHtml(d.area)})` : ''} wants ${wants}.</p>
      <p style="color:#0f172a;font-size:14px;line-height:1.7"><b>Problem:</b> ${escapeHtml(d.complaint)}<br/><b>Patient:</b> ${escapeHtml(d.age)}<br/><b>When:</b> ${escapeHtml(d.when)}</p>
      <p style="color:#475569;font-size:13px;line-height:1.6">The first doctor to accept gets the appointment.</p>
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/app/bookings" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">See the request →</a></p>`),
  };
}

/** To the patient: the request ran out of time with no doctor — search again in one tap. */
export function careRequestExpiredPatientEmail(d: { name: string; complaint: string; link: string }): { subject: string; html: string } {
  return {
    subject: 'No doctor could take your request — search again in one tap',
    html: layout('No doctor could take your request this time', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Hi ${escapeHtml(d.name)}, we asked doctors for your request (<i>${escapeHtml(d.complaint)}</i>) but none could take it in time. We're sorry.</p>
      <p style="color:#475569;font-size:14px;line-height:1.7">You can search again with the same details — nothing to fill in — or talk to a doctor on a phone or video call, or call a clinic near you.</p>
      <p style="margin:22px 0"><a href="${d.link}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Search again →</a></p>
      <p style="color:#94a3b8;font-size:12px;line-height:1.6">If it's an emergency, call 112 or go to the nearest hospital.</p>`),
  };
}

/** To the patient: no clinic doctor has accepted yet — other ways to see a doctor now. */
export function careRequestNoDoctorPatientEmail(d: { name: string; complaint: string; link: string }): { subject: string; html: string } {
  return {
    subject: 'No clinic doctor has accepted yet — talk to a doctor on a call?',
    html: layout('Still looking for a doctor for you', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Hi ${escapeHtml(d.name)}, no clinic doctor nearby has accepted your request yet (<i>${escapeHtml(d.complaint)}</i>). We are still asking.</p>
      <p style="color:#475569;font-size:14px;line-height:1.7">If you don't want to wait, you can:</p>
      <ul style="color:#0f172a;font-size:14px;line-height:1.8">
        <li><b>Talk to a doctor on a phone or video call</b> — doctors in your state first, then across India</li>
        <li><b>Call a clinic near you</b>, or book a time with a doctor yourself</li>
      </ul>
      <p style="margin:22px 0"><a href="${d.link}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">See your options →</a></p>
      <p style="color:#94a3b8;font-size:12px;line-height:1.6">Your request stays open. You'll hear from us the moment a doctor accepts.</p>`),
  };
}

/** To the Vyasa team: a patient has waited and no doctor has even opened the request. */
export function careRequestWaitingTeamEmail(d: { id: number; minutes: number; wants: string; complaint: string; patient: string; area: string; specialty: string; asked: { name: string; phone: string; clinic: string }[] }): { subject: string; html: string } {
  const rows = d.asked.slice(0, 12).map(a => `<li>${escapeHtml(a.name)}${a.clinic ? ` · ${escapeHtml(a.clinic)}` : ''}${a.phone ? ` · <a href="tel:${escapeHtml(a.phone)}">${escapeHtml(a.phone)}</a>` : ''}</li>`).join('');
  return {
    subject: `A patient has waited ${d.minutes} min — no doctor has opened the request (#${d.id})`,
    html: layout('A patient is waiting for a doctor', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Request #${d.id}: ${escapeHtml(d.wants)}${d.area ? ` in ${escapeHtml(d.area)}` : ''}${d.specialty ? ` · ${escapeHtml(d.specialty)}` : ''}.</p>
      <p style="color:#0f172a;font-size:14px;line-height:1.7"><b>Problem:</b> ${escapeHtml(d.complaint)}<br/><b>Patient:</b> ${escapeHtml(d.patient)}</p>
      <p style="color:#475569;font-size:14px;line-height:1.7">${d.asked.length ? `Sent to ${d.asked.length} doctor${d.asked.length === 1 ? '' : 's'}, none has opened it. A call to their clinic may help:` : 'No doctor could be found for it.'}</p>
      ${rows ? `<ul style="color:#0f172a;font-size:14px;line-height:1.8">${rows}</ul>` : ''}
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/crm/live" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Open CRM Live →</a></p>`),
  };
}

/** After a phone / video consult: pay to receive the prescription. */
export function consultPaymentRequestEmail(d: { patientName: string; doctorName: string; amount: number }): { subject: string; html: string } {
  const doctor = `Dr. ${d.doctorName.replace(/^dr\.?\s*/i, '')}`;
  return {
    subject: `Your prescription from ${doctor} is ready — pay ₹${d.amount} to receive it`,
    html: layout('Your prescription is ready', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Hi ${escapeHtml(d.patientName)}, ${escapeHtml(doctor)} has finished your consultation.
        Pay the consultation fee of <b>₹${d.amount}</b> and the prescription appears in your Vyasa account.</p>
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/patient" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Pay and get the prescription →</a></p>`),
  };
}

/** The doctor confirmed the payment: the prescription is in the patient's account. */
export function prescriptionReleasedEmail(d: { patientName: string; doctorName: string }): { subject: string; html: string } {
  const doctor = `Dr. ${d.doctorName.replace(/^dr\.?\s*/i, '')}`;
  return {
    subject: `Payment received — your prescription from ${doctor}`,
    html: layout('Your prescription is in your account', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Hi ${escapeHtml(d.patientName)}, ${escapeHtml(doctor)} has received your payment. Your prescription is now in My records.</p>
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/patient" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Open my records →</a></p>`),
  };
}

/** A patient sent a prescription (pharmacy) or tests (lab) to this business. */
export function newPartnerOrderEmail(d: { partnerName: string; kind: 'pharmacy' | 'lab'; patientName: string; count: number; fulfilment: string; comparing?: number }): { subject: string; html: string } {
  const what = d.count === 0 ? 'a photo of their prescription' : d.kind === 'pharmacy' ? `${d.count} medicine${d.count === 1 ? '' : 's'}` : `${d.count} test${d.count === 1 ? '' : 's'}`;
  return {
    subject: `New ${d.kind === 'pharmacy' ? 'prescription' : 'test booking'} from ${d.patientName} — ${what}`,
    html: layout(d.kind === 'pharmacy' ? 'New prescription order' : 'New test booking', `
      <p style="color:#475569;font-size:14px;line-height:1.7">Hi ${escapeHtml(d.partnerName)}, <b>${escapeHtml(d.patientName)}</b> has sent you ${what}
        (${escapeHtml(d.fulfilment)}). Reply with the total price so they can confirm.</p>
      ${d.comparing && d.comparing > 1 ? `<p style="color:#92400e;background:#fffbeb;border-radius:8px;padding:10px 12px;font-size:13px;line-height:1.6">The patient is comparing quotes from <b>${d.comparing} ${d.kind === 'pharmacy' ? 'pharmacies' : 'labs'}</b> — a quick, complete quote has the best chance.</p>` : ''}
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/partner" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">Open the order →</a></p>`),
  };
}

/** The pharmacy or lab moved the patient's order on. */
export function partnerOrderUpdateEmail(d: { patientName: string; partnerName: string; headline: string; detail: string }): { subject: string; html: string } {
  return {
    subject: `${d.partnerName}: ${d.headline}`,
    html: layout(d.headline, `
      <p style="color:#475569;font-size:14px;line-height:1.7">Hi ${escapeHtml(d.patientName)}, ${escapeHtml(d.detail)}</p>
      <p style="margin:22px 0"><a href="https://app.vyasaa.com/patient" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;font-size:14px">See my orders →</a></p>`),
  };
}

/** A doctor invites their pharmacy / lab to receive prescriptions on Vyasa. */
export function partnerInviteEmail(d: { partnerName: string; kind: 'pharmacy' | 'lab'; doctorName: string; clinicName: string; link: string; existing: boolean }): { subject: string; html: string } {
  const what = d.kind === 'lab' ? 'test orders' : 'prescriptions';
  const subject = `${d.doctorName} wants to send ${what} to ${d.partnerName} on Vyasa`;
  const body = `
    <p style="color:#475569;font-size:14px;line-height:1.7;margin:0 0 12px">${escapeHtml(d.doctorName)}${d.clinicName ? ` (${escapeHtml(d.clinicName)})` : ''} would like to send ${what} for their patients straight to <b>${escapeHtml(d.partnerName)}</b> through Vyasa.</p>
    <p style="color:#475569;font-size:14px;line-height:1.7;margin:0 0 12px">You open each ${d.kind === 'lab' ? 'test order' : 'prescription'} exactly as the doctor wrote it, ${d.kind === 'lab' ? 'mark the sample collected and upload the report' : 'and mark the medicines ready, delivered or dispensed'} — the doctor sees every step.</p>
    <p style="margin:18px 0"><a href="${d.link}" style="background:#0d9488;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:700;font-size:14px">${d.existing ? 'Open Vyasa to accept' : 'Open my dashboard'}</a></p>
    <p style="color:#94a3b8;font-size:12px;line-height:1.6;margin:0">${d.existing ? 'Sign in with your pharmacy / lab account and accept the request on your dashboard.' : `No sign-up needed — the button signs you in (once, within 14 days). Then choose a password, and add your ${d.kind === 'lab' ? 'lab licence / registration' : 'drug licence'} for the Verified badge.`} Free to use.</p>`;
  return { subject, html: layout(escapeHtml(subject), body) };
}
