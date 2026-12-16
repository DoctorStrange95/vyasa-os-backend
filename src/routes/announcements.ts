import { Router, Request, Response } from 'express';
import sql from '../db';
import { requireAuth, requireSuperAdmin } from '../middleware/auth';
import { planFor } from './proBilling';

// ─── Popups from Vyasa (CRM → Popups) ────────────────────────────────────────
// The super admin writes a popup — a new feature, an offer, a notice — picks who
// sees it (doctors, clinics, staff, pharmacies, labs, patients) and for how
// long. Everyone can close it. Views, closes and button taps are counted so the
// admin can see how many people it reached.

export type Group = 'doctors' | 'clinics' | 'staff' | 'pharmacies' | 'labs' | 'patients';
export const GROUPS: Group[] = ['doctors', 'clinics', 'staff', 'pharmacies', 'labs', 'patients'];

/** The groups one signed-in account belongs to. */
async function groupsOf(req: Request): Promise<Group[]> {
  const { role, userId, actorLevel } = req.user!;
  if (role === 'patient') return ['patients'];
  if (actorLevel === 'staff') return ['staff'];
  if (role === 'pharmacy') return ['pharmacies'];
  if (role === 'lab') return ['labs'];
  if (role === 'doctor' || role === 'clinic_admin' || role === 'admin') {
    const plan = await planFor(userId, role, actorLevel);
    if (role === 'admin') return ['clinics'];
    return plan === 'clinic' ? ['doctors', 'clinics'] : ['doctors'];
  }
  if (role === 'clinic_manager') return (await planFor(userId, role, actorLevel)) === 'clinic' ? ['clinics'] : ['staff'];
  return ['staff'];
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const day = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v)) ? v.slice(0, 10) : null);
const safeUrl = (v: unknown) => {
  const u = str(v, 500);
  if (!u) return null;
  if (u.startsWith('/')) return u;                 // a screen in the app, e.g. /app/plans
  try { const x = new URL(u); return x.protocol === 'https:' ? x.toString() : null; } catch { return null; }
};

function toApi(r: Record<string, any>) {
  return {
    id: r.id, title: r.title, body: r.body, imageUrl: r.image_url ?? '', ctaLabel: r.cta_label ?? '', ctaUrl: r.cta_url ?? '',
    audience: (r.audience ?? []) as Group[], onlyFree: !!r.only_free, repeat: r.repeat === 'every_visit' ? 'every_visit' : 'once',
    startsOn: r.starts_on ? new Date(r.starts_on).toISOString().slice(0, 10) : null,
    endsOn: r.ends_on ? new Date(r.ends_on).toISOString().slice(0, 10) : null,
    active: !!r.active, createdAt: r.created_at,
  };
}

// ── For everyone signed in ──────────────────────────────────────────────────
export const announcements = Router();
announcements.use(requireAuth);

/** Popups this person should see now (newest first). */
announcements.get('/', async (req: Request, res: Response) => {
  if (req.user!.role === 'superadmin') { res.json([]); return; }
  try {
    const groups = await groupsOf(req);
    const [u] = await sql`SELECT pro_until FROM users WHERE id = ${req.user!.userId}`;
    const onPro = !!u?.pro_until && new Date(u.pro_until).getTime() > Date.now();
    const rows = await sql`
      SELECT a.*, v.closed_at FROM announcements a
      LEFT JOIN announcement_views v ON v.announcement_id = a.id AND v.user_id = ${req.user!.userId}
      WHERE a.active
        AND (a.starts_on IS NULL OR a.starts_on <= CURRENT_DATE)
        AND (a.ends_on IS NULL OR a.ends_on >= CURRENT_DATE)
        AND a.audience ?| ${groups}::text[]
        AND (NOT a.only_free OR ${!onPro})
        AND (a.repeat = 'every_visit' OR v.closed_at IS NULL)
      ORDER BY a.created_at DESC LIMIT 5`;
    res.json(rows.map(toApi));
  } catch (e) { console.error('[announcements mine]', e); res.json([]); }
});

/** Shown, closed or button tapped — counted once per person (the latest time kept). */
announcements.post('/:id/:what', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const what = String(req.params.what);
  if (!Number.isInteger(id) || !['seen', 'close', 'click'].includes(what)) { res.status(400).json({ error: 'Unknown action' }); return; }
  try {
    await sql`
      INSERT INTO announcement_views (announcement_id, user_id, seen_at, closed_at, clicked_at)
      SELECT ${id}, ${req.user!.userId}, NOW(),
        ${what === 'close' || what === 'click' ? new Date().toISOString() : null}::timestamptz,
        ${what === 'click' ? new Date().toISOString() : null}::timestamptz
      WHERE EXISTS (SELECT 1 FROM announcements WHERE id = ${id})
      ON CONFLICT (announcement_id, user_id) DO UPDATE SET
        closed_at = COALESCE(EXCLUDED.closed_at, announcement_views.closed_at),
        clicked_at = COALESCE(EXCLUDED.clicked_at, announcement_views.clicked_at)`;
    res.json({ ok: true });
  } catch (e) { console.error('[announcement view]', e); res.status(500).json({ error: 'Could not save' }); }
});

// ── For the super admin (CRM → Popups) ──────────────────────────────────────
export const adminAnnouncements = Router();
adminAnnouncements.use(requireAuth, requireSuperAdmin);

adminAnnouncements.get('/', async (_req: Request, res: Response) => {
  try {
    const rows = await sql`
      SELECT a.*,
        (SELECT COUNT(*) FROM announcement_views v WHERE v.announcement_id = a.id)::int AS seen,
        (SELECT COUNT(*) FROM announcement_views v WHERE v.announcement_id = a.id AND v.closed_at IS NOT NULL)::int AS closed,
        (SELECT COUNT(*) FROM announcement_views v WHERE v.announcement_id = a.id AND v.clicked_at IS NOT NULL)::int AS clicked
      FROM announcements a ORDER BY a.created_at DESC LIMIT 200`;
    res.json(rows.map(r => ({ ...toApi(r), seen: r.seen, closed: r.closed, clicked: r.clicked })));
  } catch (e) { console.error('[announcements list]', e); res.status(500).json({ error: 'Could not load popups' }); }
});

function clean(b: Record<string, unknown>): { error: string } | { v: Record<string, unknown> } {
  const title = str(b.title, 120);
  const body = str(b.body, 2000);
  if (!title) return { error: 'Add a heading' };
  if (!body) return { error: 'Add the message' };
  const audience = Array.isArray(b.audience) ? (b.audience as unknown[]).filter((g): g is Group => GROUPS.includes(g as Group)) : [];
  if (!audience.length) return { error: 'Choose who sees it' };
  const ctaLabel = str(b.ctaLabel, 40);
  const ctaUrl = safeUrl(b.ctaUrl);
  if (ctaLabel && !ctaUrl) return { error: 'The button needs a link: a screen like /app/plans or an https:// address' };
  const imageUrl = safeUrl(b.imageUrl);
  if (str(b.imageUrl, 500) && !imageUrl) return { error: 'The picture must be an https:// address' };
  const startsOn = day(b.startsOn); const endsOn = day(b.endsOn);
  if (startsOn && endsOn && endsOn < startsOn) return { error: 'The end date is before the start date' };
  return { v: {
    title, body, image_url: imageUrl, cta_label: ctaLabel || null, cta_url: ctaLabel ? ctaUrl : null,
    audience: JSON.stringify([...new Set(audience)]), only_free: b.onlyFree === true,
    repeat: b.repeat === 'every_visit' ? 'every_visit' : 'once', starts_on: startsOn, ends_on: endsOn, active: b.active !== false,
  } };
}

adminAnnouncements.post('/', async (req: Request, res: Response) => {
  const c = clean(req.body ?? {});
  if ('error' in c) { res.status(400).json({ error: c.error }); return; }
  const v = c.v;
  try {
    const [r] = await sql`
      INSERT INTO announcements (title, body, image_url, cta_label, cta_url, audience, only_free, repeat, starts_on, ends_on, active, created_by)
      VALUES (${v.title}, ${v.body}, ${v.image_url}, ${v.cta_label}, ${v.cta_url}, ${v.audience}::jsonb, ${v.only_free}, ${v.repeat},
        ${v.starts_on}::date, ${v.ends_on}::date, ${v.active}, ${req.user!.userId})
      RETURNING *`;
    res.json({ ...toApi(r), seen: 0, closed: 0, clicked: 0 });
  } catch (e) { console.error('[announcement create]', e); res.status(500).json({ error: 'Could not save' }); }
});

adminAnnouncements.put('/:id', async (req: Request, res: Response) => {
  const c = clean(req.body ?? {});
  if ('error' in c) { res.status(400).json({ error: c.error }); return; }
  const v = c.v;
  try {
    const [r] = await sql`
      UPDATE announcements SET title = ${v.title}, body = ${v.body}, image_url = ${v.image_url}, cta_label = ${v.cta_label},
        cta_url = ${v.cta_url}, audience = ${v.audience}::jsonb, only_free = ${v.only_free}, repeat = ${v.repeat},
        starts_on = ${v.starts_on}::date, ends_on = ${v.ends_on}::date, active = ${v.active}
      WHERE id = ${Number(req.params.id)} RETURNING *`;
    if (!r) { res.status(404).json({ error: 'Popup not found' }); return; }
    res.json(toApi(r));
  } catch (e) { console.error('[announcement update]', e); res.status(500).json({ error: 'Could not save' }); }
});

adminAnnouncements.delete('/:id', async (req: Request, res: Response) => {
  try {
    await sql`DELETE FROM announcements WHERE id = ${Number(req.params.id)}`;
    res.json({ ok: true });
  } catch (e) { console.error('[announcement delete]', e); res.status(500).json({ error: 'Could not delete' }); }
});
