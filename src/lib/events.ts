import sql from '../db';

// ─── Failures the super admin should see ─────────────────────────────────────
// Things that went wrong without anyone noticing (an email Brevo refused, an
// upload that failed, a server error). Shown in CRM → Health. Never throws.
export type EventKind = 'email_failed' | 'server_error' | 'upload_failed' | 'payment_failed' | 'campaign_failed' | 'job_failed' | 'push_failed' | 'call_failed';

const recent = new Map<string, number>(); // same message within a minute counts once
export function recordEvent(kind: EventKind, message: string, detail?: Record<string, unknown>): void {
  const key = `${kind}:${message}`.slice(0, 300);
  const now = Date.now();
  if ((recent.get(key) ?? 0) > now - 60_000) return;
  recent.set(key, now);
  if (recent.size > 500) recent.clear();
  sql`INSERT INTO system_events (kind, message, detail) VALUES (${kind}, ${message.slice(0, 500)}, ${detail ? JSON.stringify(detail) : null}::jsonb)`
    .catch(e => console.error('[events] could not record', e));
}
