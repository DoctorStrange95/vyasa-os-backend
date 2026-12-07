import type { Request } from 'express';

/**
 * A doctor's photo for an API response. Photos stored as data: URLs (often
 * MBs) are replaced by a short, versioned link to /public/doctor-photo/:id;
 * queries select `CASE WHEN profile_photo_url LIKE 'data:%' THEN 'data:' ...`
 * plus `photo_v` (see public.ts). `idKey` names the column holding the doctor id.
 */
export function photoUrl(req: Request, r: Record<string, unknown>, idKey = 'id', vKey = 'photo_v', photoKey = 'profile_photo_url'): string {
  const raw = (r[photoKey] as string | null) || '';
  if (raw !== 'data:') return raw;
  return `${req.protocol}://${req.get('host')}/public/doctor-photo/${r[idKey]}?v=${r[vKey] ?? ''}`;
}
