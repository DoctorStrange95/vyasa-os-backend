import { Router, Request, Response } from 'express';
import { createHash } from 'crypto';
import sql from '../db';
import { cleanCode } from '../lib/referrals';
import { loadPhoto, renderCard } from '../lib/shareCard';
import { publicClinics } from '../lib/clinicInfo';

// ─── Share-card pictures (public) ────────────────────────────────────────────
// /public/card/invite/:code.jpg  — under a shared invite link
// /public/card/doctor/:slug.jpg  — under a shared booking page
// (.png addresses from the first version still work and get the same JPEG)
// Only details the person already shows publicly; patients never get a photo.
const router = Router();
const DOCTOR_ROLES = ['doctor', 'clinic_admin'];
const hash = (...v: unknown[]) => createHash('md5').update(v.map(x => String(x ?? '')).join('|')).digest('hex').slice(0, 12);
const drName = (n: string) => (/^\s*dr\b/i.test(n) ? n.replace(/^\s*dr\.?\s*/i, 'Dr ') : `Dr ${n}`);

function send(res: Response, png: Buffer) {
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.send(png);
}

router.get('/invite/:file', async (req: Request, res: Response) => {
  const code = cleanCode(String(req.params.file).replace(/\.(png|jpe?g)$/i, ''));
  try {
    const [u] = code.length >= 4 ? await sql`
      SELECT u.name, u.role, u.degrees, u.specialty, u.city, u.profile_photo_url, u.public_profile_enabled, u.approval_status,
             p.name AS business, p.city AS business_city
      FROM users u LEFT JOIN partners p ON p.user_id = u.id
      WHERE u.ref_code = ${code} AND u.approval_status NOT IN ('rejected', 'suspended')` : [];
    if (!u) { res.status(404).end(); return; }
    const role = String(u.role);
    const doctor = DOCTOR_ROLES.includes(role);
    const name = String(u.name ?? '');
    const showPhoto = doctor && u.approval_status === 'approved' && u.public_profile_enabled !== false;
    const card = role === 'patient'
      ? { kind: 'invite' as const, name: name.trim().split(/\s+/)[0] || 'A friend', features: 'See doctors · Family health records · Medicines' }
      : role === 'pharmacy' || role === 'lab'
        ? { kind: 'invite' as const, name: String(u.business || name), detail: [role === 'lab' ? 'Diagnostic lab' : 'Pharmacy', u.business_city || u.city].filter(Boolean).join(' · '), features: 'Prescriptions · Quotes · Home delivery' }
        : { kind: 'invite' as const, name: doctor ? drName(name) : name, degrees: doctor ? String(u.degrees ?? '') : '', detail: [doctor ? u.specialty : '', u.city].filter(Boolean).join(' · '), features: 'Prescriptions · Records · Online bookings' };
    const key = `ij:${code}:${hash(card.name, (card as { degrees?: string }).degrees, card.detail, showPhoto ? hash(u.profile_photo_url) : '')}`;
    const photo = showPhoto ? await loadPhoto(u.profile_photo_url) : null;
    send(res, renderCard(key, { ...card, photo }));
  } catch (e) { console.error('[card invite]', e); res.status(500).end(); }
});

router.get('/doctor/:file', async (req: Request, res: Response) => {
  const slug = String(req.params.file).replace(/\.(png|jpe?g)$/i, '').slice(0, 120);
  try {
    const [u] = await sql`
      SELECT u.id, u.name, u.degrees, u.specialty, u.city, u.profile_photo_url,
             (SELECT c.city FROM clinics c WHERE c.id IN (SELECT doctor_clinics(u.id)) AND COALESCE(c.city, '') <> '' ORDER BY c.created_at ASC LIMIT 1) AS clinic_city
      FROM users u
      WHERE u.profile_slug = ${slug} AND u.public_profile_enabled = true AND u.approval_status = 'approved'`;
    if (!u) { res.status(404).end(); return; }
    const [clinic] = await publicClinics(Number(u.id), 1).catch(() => []);
    const card = {
      kind: 'booking' as const, name: drName(String(u.name ?? '')), degrees: String(u.degrees ?? ''),
      detail: [u.specialty, u.clinic_city || u.city].filter(Boolean).join(' · '), features: 'Online booking · Phone & video consults',
      place: clinic ? [clinic.name, clinic.address.split(',')[0]].filter((v, i, a) => v && a.indexOf(v) === i).join(', ') : '',
    };
    const key = `dj:${slug}:${hash(card.name, card.degrees, card.detail, card.place, hash(u.profile_photo_url))}`;
    send(res, renderCard(key, { ...card, photo: await loadPhoto(u.profile_photo_url) }));
  } catch (e) { console.error('[card doctor]', e); res.status(500).end(); }
});

export default router;
