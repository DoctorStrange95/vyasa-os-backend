import sql from '../db';

// Home readings: BP (systolic / diastolic / pulse), sugar (fasting / after food / random), weight, SpO2.
export const KINDS = ['bp', 'sugar', 'weight', 'spo2'] as const;
export type Kind = typeof KINDS[number];
export const SUGAR_WHEN = ['fasting', 'pp', 'random'] as const;

/** Allowed ranges — anything outside is a typing mistake, not a reading. */
const RANGE: Record<string, [number, number]> = {
  sys: [60, 260], dia: [30, 160], pulse: [30, 220], sugar: [20, 600], weight: [1, 300], spo2: [50, 100],
};
const within = (v: unknown, key: string): number | null => {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const [lo, hi] = RANGE[key];
  return n >= lo && n <= hi ? Math.round(n * 10) / 10 : null;
};

export class ReadingError extends Error {}

/** A reading as typed → the stored values, or a plain-words error. */
export function cleanReading(b: any): { kind: Kind; v1: number; v2: number | null; v3: number | null; sugarWhen: string | null; takenAt: string; note: string } {
  const kind = String(b?.kind ?? '') as Kind;
  if (!KINDS.includes(kind)) throw new ReadingError('Choose what you measured');
  const taken = b?.takenAt ? new Date(String(b.takenAt)) : new Date();
  if (Number.isNaN(taken.getTime()) || taken.getTime() > Date.now() + 10 * 60_000 || taken.getTime() < Date.now() - 5 * 365 * 86_400_000) {
    throw new ReadingError('Check the date and time');
  }
  const note = typeof b?.note === 'string' ? b.note.trim().slice(0, 200) : '';
  if (kind === 'bp') {
    const sys = within(b.systolic, 'sys'), dia = within(b.diastolic, 'dia');
    if (sys == null || dia == null) throw new ReadingError('Enter BP like 130 / 85');
    if (dia >= sys) throw new ReadingError('The top number (systolic) should be bigger than the bottom one');
    const pulse = b.pulse === '' || b.pulse == null ? null : within(b.pulse, 'pulse');
    if (b.pulse !== '' && b.pulse != null && pulse == null) throw new ReadingError('Pulse should be between 30 and 220');
    return { kind, v1: sys, v2: dia, v3: pulse, sugarWhen: null, takenAt: taken.toISOString(), note };
  }
  if (kind === 'sugar') {
    const v = within(b.value, 'sugar');
    if (v == null) throw new ReadingError('Enter sugar in mg/dL, between 20 and 600');
    const when = SUGAR_WHEN.includes(b.sugarWhen) ? String(b.sugarWhen) : 'random';
    return { kind, v1: v, v2: null, v3: null, sugarWhen: when, takenAt: taken.toISOString(), note };
  }
  const v = within(b.value, kind);
  if (v == null) throw new ReadingError(kind === 'weight' ? 'Enter weight in kg' : 'SpO₂ should be between 50 and 100');
  return { kind, v1: v, v2: null, v3: null, sugarWhen: null, takenAt: taken.toISOString(), note };
}

export function readingToApi(r: Record<string, any>) {
  const n = (v: unknown) => (v == null ? null : Number(v));
  const base = { id: String(r.id), profileId: String(r.profile_id), kind: String(r.kind), takenAt: new Date(r.taken_at).toISOString(), note: r.note ?? '' };
  if (r.kind === 'bp') return { ...base, systolic: n(r.v1), diastolic: n(r.v2), pulse: n(r.v3) };
  if (r.kind === 'sugar') return { ...base, value: n(r.v1), sugarWhen: r.sugar_when ?? 'random' };
  return { ...base, value: n(r.v1) };
}

/** A person's readings over the last `days` days, newest first. */
export async function readingsFor(profileIds: string[], days: number) {
  if (!profileIds.length) return [];
  const rows = await sql`
    SELECT * FROM home_readings WHERE profile_id = ANY(${profileIds}) AND taken_at >= NOW() - make_interval(days => ${days})
    ORDER BY taken_at DESC LIMIT 1000`;
  return rows.map(readingToApi);
}
