import sql from '../db';

/**
 * What a pharmacy / lab has not filled in yet: its phone, shop address, city,
 * pincode and map location. Until they are in, Vyasa does not verify it and
 * patients don't see it. A clinic's own pharmacy / lab uses the clinic's
 * address, so it is not asked for a map pin.
 */
export function partnerGaps(p: Record<string, any> | undefined | null): string[] {
  if (!p) return ['shop details'];
  const gaps: string[] = [];
  if (String(p.phone ?? '').replace(/\D/g, '').length < 10) gaps.push('phone number');
  if (String(p.address ?? '').trim().length < 5) gaps.push('address');
  if (!String(p.city ?? '').trim()) gaps.push('city');
  if (!/^\d{6}$/.test(String(p.pincode ?? ''))) gaps.push('pincode');
  if (!p.clinic_id && (p.lat == null || p.lng == null)) gaps.push('map location');
  return gaps;
}

/** '' when the pharmacy / lab can be verified, else what it still has to add. */
export async function partnerNotReady(userId: number): Promise<string> {
  const [p] = await sql`SELECT name, phone, address, city, pincode, lat, lng, clinic_id FROM partners WHERE user_id = ${userId}`;
  const gaps = partnerGaps(p);
  if (!gaps.length) return '';
  return `${(p?.name as string) || 'This account'} has not added its ${gaps.join(', ')} yet. It can be verified once it finishes its shop details.`;
}
