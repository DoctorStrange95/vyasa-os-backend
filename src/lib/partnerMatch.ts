import sql from '../db';

export interface NearbyPartner {
  userId: number; name: string; phone: string; address: string; city: string; pincode: string;
  hours: string; homeService: boolean; radiusKm: number | null; km: number | null;
  tests: { id?: string; name: string; price: number; tat?: string }[];
  /** Vyasa has checked the licence (else: shown as Unverified). */
  verified: boolean;
  /** Nobody was near: this is one of the nearest elsewhere on Vyasa. */
  far: boolean;
}

/**
 * Verified pharmacies or labs near the patient: by map distance when both
 * sides have a pin (within the partner's service radius, at least 25 km for
 * pickup), otherwise the same city or the same pincode area. Nearest first.
 */
export async function findNearbyPartners(q: {
  kind: 'pharmacy' | 'lab'; lat: number | null; lng: number | null; city: string; pincode: string;
}): Promise<NearbyPartner[]> {
  const city = q.city.trim().toLowerCase();
  const pin = /^\d{6}$/.test(q.pincode) ? q.pincode : '';
  const rows = await sql`
    SELECT p.*, m.km, (u.approval_status = 'approved') AS verified
    FROM partners p
    JOIN users u ON u.id = p.user_id
    CROSS JOIN LATERAL (
      SELECT CASE WHEN ${q.lat}::float8 IS NOT NULL AND ${q.lng}::float8 IS NOT NULL AND p.lat IS NOT NULL AND p.lng IS NOT NULL
        THEN 6371 * acos(LEAST(1, GREATEST(-1,
               cos(radians(${q.lat}::float8)) * cos(radians(p.lat)) * cos(radians(p.lng) - radians(${q.lng}::float8))
             + sin(radians(${q.lat}::float8)) * sin(radians(p.lat)))))
      END AS km
    ) m
    -- Waiting for licence check still works (shown as Unverified, after the verified ones); rejected / blocked never.
    WHERE p.kind = ${q.kind} AND u.role = ${q.kind} AND u.approval_status IN ('approved', 'pending')
      AND (p.clinic_id IS NULL OR p.patient_orders IS NOT FALSE)
      AND p.public_hidden IS NOT TRUE -- hidden by the super admin (a test shop, say)
      -- Only those with their shop details in: phone, address and pincode.
      AND LENGTH(regexp_replace(COALESCE(p.phone, ''), '[^0-9]', '', 'g')) >= 10 AND LENGTH(TRIM(COALESCE(p.address, ''))) >= 5 AND COALESCE(p.pincode, '') ~ '^[0-9]{6}$'
      AND (
        (m.km IS NOT NULL AND m.km <= GREATEST(COALESCE(p.radius_km, 0)::float8, 25))
        OR (m.km IS NULL AND (
              (${city} <> '' AND LOWER(TRIM(COALESCE(p.city, ''))) = ${city})
           OR (${pin} <> '' AND COALESCE(p.pincode, '') <> '' AND LEFT(p.pincode, 3) = LEFT(${pin}, 3))
        ))
      )
    ORDER BY (u.approval_status = 'approved') DESC, m.km ASC NULLS LAST, p.name
    LIMIT 30`;
  // Still a small network: rather than "nobody near you", offer the nearest ones elsewhere (clearly marked).
  const far = rows.length === 0;
  if (far) {
    rows.push(...await sql`
      SELECT p.*, m.km, (u.approval_status = 'approved') AS verified
      FROM partners p
      JOIN users u ON u.id = p.user_id
      CROSS JOIN LATERAL (
        SELECT CASE WHEN ${q.lat}::float8 IS NOT NULL AND ${q.lng}::float8 IS NOT NULL AND p.lat IS NOT NULL AND p.lng IS NOT NULL
          THEN 6371 * acos(LEAST(1, GREATEST(-1,
                 cos(radians(${q.lat}::float8)) * cos(radians(p.lat)) * cos(radians(p.lng) - radians(${q.lng}::float8))
               + sin(radians(${q.lat}::float8)) * sin(radians(p.lat)))))
        END AS km
      ) m
      WHERE p.kind = ${q.kind} AND u.role = ${q.kind} AND u.approval_status IN ('approved', 'pending')
      AND (p.clinic_id IS NULL OR p.patient_orders IS NOT FALSE)
      AND p.public_hidden IS NOT TRUE
        AND LENGTH(regexp_replace(COALESCE(p.phone, ''), '[^0-9]', '', 'g')) >= 10 AND LENGTH(TRIM(COALESCE(p.address, ''))) >= 5 AND COALESCE(p.pincode, '') ~ '^[0-9]{6}$'
      ORDER BY m.km ASC NULLS LAST, (u.approval_status = 'approved') DESC, p.name
      LIMIT 10`);
  }
  return rows.map(r => ({
    userId: Number(r.user_id), name: r.name ?? '', phone: r.phone ?? '', address: r.address ?? '', city: r.city ?? '',
    pincode: r.pincode ?? '', hours: r.hours ?? '', homeService: !!r.home_service,
    radiusKm: r.radius_km == null ? null : Number(r.radius_km), km: r.km == null ? null : Number(r.km),
    tests: Array.isArray(r.tests) ? r.tests : [], verified: !!r.verified, far,
  }));
}

/** The doctor writes investigations as free text ("CBC, LFT; TSH"). One test per item. */
export function splitTests(investigation: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of String(investigation || '').split(/[,;\n•]+|\s+\+\s+/)) {
    const t = raw.replace(/^\s*[-*\d.)]+\s+/, '').trim().slice(0, 80);
    const k = t.toLowerCase();
    if (t.length >= 2 && !seen.has(k)) { seen.add(k); out.push(t); }
    if (out.length >= 30) break;
  }
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
/** "Complete Blood Count (CBC)" → ["completebloodcountcbc", "completebloodcount", "cbc"] */
function keys(name: string): string[] {
  const out = [norm(name), norm(name.replace(/\(.*?\)/g, ''))];
  for (const m of name.matchAll(/\(([^)]+)\)/g)) out.push(norm(m[1]));
  return [...new Set(out.filter(k => k.length >= 2))];
}

/** Which of the requested tests this lab lists, with its price. */
export function matchTests(requested: string[], labTests: { name: string; price: number }[]) {
  return requested.map(req => {
    const rk = keys(req);
    const hit = labTests.find(t => {
      const tk = keys(t.name);
      return tk.some(a => rk.some(b => a === b || (a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a)))));
    });
    return { requested: req, name: hit?.name ?? null, price: hit ? Number(hit.price) || 0 : null };
  });
}
