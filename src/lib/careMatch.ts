import sql from '../db';

export interface NearbyDoctor {
  doctor_id: number; name: string; email: string | null; clinic_id: string; clinic_name: string; km: number | null;
}

/**
 * Doctors a patient's in-person request goes to: approved, public, taking
 * patients, of the speciality asked for, with a clinic nearby. "Nearby" is
 * the distance between map pins when both the patient and the clinic have
 * one; otherwise the same city, or the same pincode area (first 3 digits).
 * Each doctor appears once, with their nearest matching clinic.
 */
export async function findNearbyDoctors(q: {
  specialty: string; lat: number | null; lng: number | null; radiusKm: number; city: string; pincode: string; maxFee: number | null;
}): Promise<NearbyDoctor[]> {
  const spec = q.specialty.trim().toLowerCase();
  const city = q.city.trim().toLowerCase();
  const pin = /^\d{6}$/.test(q.pincode) ? q.pincode : '';
  const rows = await sql`
    SELECT * FROM (
      SELECT DISTINCT ON (u.id) u.id AS doctor_id, u.name, u.email, c.id AS clinic_id, c.name AS clinic_name, m.km
      FROM users u
      -- The doctor's clinics, looked up once per (already filtered) doctor —
      -- not once per doctor × clinic, which made a request take many seconds.
      CROSS JOIN LATERAL doctor_clinics(u.id) AS dc(clinic_id)
      JOIN clinics c ON c.id = dc.clinic_id
      LEFT JOIN organizations o ON o.owner_id = c.owner_id
      CROSS JOIN LATERAL (
        SELECT CASE WHEN ${q.lat}::float8 IS NOT NULL AND ${q.lng}::float8 IS NOT NULL AND c.lat IS NOT NULL AND c.lng IS NOT NULL
          THEN 6371 * acos(LEAST(1, GREATEST(-1,
                 cos(radians(${q.lat}::float8)) * cos(radians(c.lat)) * cos(radians(c.lng) - radians(${q.lng}::float8))
               + sin(radians(${q.lat}::float8)) * sin(radians(c.lat)))))
        END AS km
      ) m
      WHERE u.role IN ('doctor', 'clinic_admin')
        AND u.approval_status = 'approved'
        AND u.public_profile_enabled = true
        AND u.accepting_patients IS NOT FALSE
        AND u.show_in_directory IS NOT FALSE
        AND COALESCE(c.public_enabled, true)
        AND (${spec} = '' OR LOWER(COALESCE(u.specialty, '')) LIKE ${'%' + spec + '%'})
        AND (${q.maxFee}::int IS NULL OR COALESCE(c.fee, 0) <= ${q.maxFee}::int)
        AND (
          (m.km IS NOT NULL AND m.km <= ${q.radiusKm}::float8)
          OR (m.km IS NULL AND (
                (${city} <> '' AND LOWER(TRIM(COALESCE(NULLIF(c.city, ''), NULLIF(o.city, ''), u.city, ''))) = ${city})
             OR (${pin} <> '' AND COALESCE(c.pincode, '') <> '' AND LEFT(c.pincode, 3) = LEFT(${pin}, 3))
          ))
        )
      ORDER BY u.id, m.km ASC NULLS LAST
    ) d
    ORDER BY d.km ASC NULLS LAST, d.doctor_id
    LIMIT 30`;
  return rows.map(r => ({
    doctor_id: Number(r.doctor_id), name: r.name as string, email: (r.email as string | null) ?? null,
    clinic_id: r.clinic_id as string, clinic_name: r.clinic_name as string, km: r.km == null ? null : Number(r.km),
  }));
}

/** When a request stops being open: the end of the chosen part of the day, in India time. */
export function requestExpiry(date: string, window: string): Date {
  const end = window === 'morning' ? '12:00' : window === 'afternoon' ? '17:00' : '21:00';
  return new Date(`${date}T${end}:00+05:30`);
}
