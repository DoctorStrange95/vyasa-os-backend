import sql from '../db';

// ─── A doctor's clinics, as patients should see them ─────────────────────────
// Used in the ready-made "book me" message and on the share card: name,
// address, opening hours, the clinic's own phone and a directions link.
// Clinics hidden from patients are never included.

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
type Day = { day: number; open: boolean; sessions?: { start: string; end: string }[] };

/** "Mon–Sat 10:00–13:00, 17:00–20:00 · Sun 10:00–12:00" */
export function hoursText(schedule: unknown): string {
  const week = (Array.isArray(schedule) ? schedule : []) as Day[];
  const open = week.filter(d => d?.open).sort((a, b) => ((a.day + 6) % 7) - ((b.day + 6) % 7));
  const times = (d: Day) => (d.sessions ?? []).filter(x => x?.start && x?.end).map(x => `${x.start}–${x.end}`).join(', ');
  const groups: { from: number; to: number; t: string }[] = [];
  for (const d of open) {
    const t = times(d); const last = groups[groups.length - 1];
    if (last && last.t === t && (last.to + 1) % 7 === d.day) last.to = d.day; else groups.push({ from: d.day, to: d.day, t });
  }
  return groups.map(g => `${DAYS[g.from]}${g.to !== g.from ? `–${DAYS[g.to]}` : ''}${g.t ? ` ${g.t}` : ''}`).join(' · ');
}

/** Google Maps directions to the clinic: to its map pin if set, else to its address. */
export function directionsUrl(c: { lat?: unknown; lng?: unknown; name?: unknown; address?: unknown; city?: unknown; state?: unknown; pincode?: unknown }): string {
  const lat = Number(c.lat); const lng = Number(c.lng);
  if (c.lat != null && c.lng != null && Number.isFinite(lat) && Number.isFinite(lng)) {
    return `https://www.google.com/maps/dir/?api=1&destination=${lat.toFixed(6)},${lng.toFixed(6)}`;
  }
  const q = [c.name, c.address, c.city, c.state, c.pincode].map(v => String(v ?? '').trim()).filter(Boolean).join(', ');
  return q ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}` : '';
}

export interface PublicClinic { name: string; address: string; area: string; phone: string; hours: string; directions: string }

/** Up to `limit` of the doctor's clinics that patients can see, oldest (main) first. */
export async function publicClinics(userId: number, limit = 3): Promise<PublicClinic[]> {
  const rows = await sql`
    SELECT name, address, city, state, pincode, phone, schedule, lat, lng
    FROM clinics WHERE id IN (SELECT doctor_clinics(${userId}::int)) AND public_enabled IS NOT FALSE
    ORDER BY created_at ASC LIMIT ${limit}`;
  return rows.map(c => ({
    name: String(c.name ?? '').trim(),
    address: [c.address, c.city, c.pincode].map(v => String(v ?? '').trim()).filter(Boolean).join(', '),
    area: String(c.city || c.state || '').trim(),
    phone: String(c.phone ?? '').trim(),
    hours: hoursText(c.schedule),
    directions: directionsUrl(c),
  }));
}
