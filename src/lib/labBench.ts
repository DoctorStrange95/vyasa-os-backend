import sql from '../db';
import { myClinics } from './partnerStaff';

// ─── A lab's own workspace ("bench") ─────────────────────────────────────────
// Every lab on Vyasa (an independent lab, a clinic's own lab, or a hospital lab
// tech working without a separate lab account) has:
//   • report settings: the header printed on its reports (name, logo, address,
//     NABL no., pathologist and signature) and the margins of its own pad;
//   • formats: the tests it runs, each with its parameters, units and normal
//     ranges, saved once and filled in for every later order of that test;
//   • its own report and sample numbers.
// The values a lab enters stay in the lab until it approves them; only then are
// they copied into the patient's record (see the release routes).

export interface LabRow { name: string; value: string; unit: string; ref: string; flag?: '' | 'H' | 'L' }
export interface FormatParam { name: string; unit: string; ref: string }
export interface Format { name: string; params: FormatParam[] }
export interface BenchSettings {
  name: string; tagline: string; address: string; phone: string; email: string; nabl: string; licence: string;
  logoUrl: string; pathologist: string; qualification: string; regNo: string; signatureUrl: string; technician: string;
  footer: string; padTopMm: number; padBottomMm: number; format: 'vyasa' | 'pad';
}
export interface Bench { key: string; kind: 'partner' | 'clinic'; partnerId: number | null; clinicId: string; defaults: Partial<BenchSettings>; }

const s = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const IMG_RE = /^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/;
const img = (v: unknown, max: number) => (typeof v === 'string' && IMG_RE.test(v) && v.length <= max ? v : '');
const mm = (v: unknown, d: number) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 0 && n <= 120 ? n : d; };

/** Clean report settings from the client; blank fields fall back to the lab's profile when printing. */
export function cleanSettings(raw: unknown): BenchSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    name: s(r.name, 120), tagline: s(r.tagline, 160), address: s(r.address, 300), phone: s(r.phone, 60), email: s(r.email, 120),
    nabl: s(r.nabl, 60), licence: s(r.licence, 60), logoUrl: img(r.logoUrl, 400_000),
    pathologist: s(r.pathologist, 120), qualification: s(r.qualification, 120), regNo: s(r.regNo, 60),
    signatureUrl: img(r.signatureUrl, 300_000), technician: s(r.technician, 120), footer: s(r.footer, 300),
    padTopMm: mm(r.padTopMm, 45), padBottomMm: mm(r.padBottomMm, 25), format: r.format === 'pad' ? 'pad' : 'vyasa',
  };
}

/** Rows of values from the client: at most 60, each field trimmed. */
export function cleanRows(raw: unknown): LabRow[] {
  return (Array.isArray(raw) ? raw : []).slice(0, 60).map((v: Record<string, unknown>) => ({
    name: s(v?.name, 80), value: s(v?.value, 40), unit: s(v?.unit, 30), ref: s(v?.ref, 60),
    flag: (v?.flag === 'H' || v?.flag === 'L' ? v.flag : '') as LabRow['flag'],
  })).filter(v => v.name);
}

/** "Hb 9.2 g/dL; TLC 11000 /µL" — the one-line result older screens show. */
export function summary(rows: LabRow[]): string {
  return rows.filter(r => r.value).map(r => `${r.name} ${r.value}${r.unit ? ' ' + r.unit : ''}${r.flag ? ' ' + r.flag : ''}`).join('; ').slice(0, 1000);
}

export const formatKey = (testName: string) => testName.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 120);

/** Which lab this person works in. A clinic with its own lab account shares that lab's settings. */
export async function benchFor(user: { userId: number; role: string; clinicId: string }): Promise<Bench> {
  if (user.role === 'lab') {
    const [p] = await sql`SELECT user_id, name, phone, address, city, state, pincode, nabl_no, licence_no, clinic_id FROM partners WHERE user_id = ${user.userId}`;
    return { key: `partner:${user.userId}`, kind: 'partner', partnerId: user.userId, clinicId: String(p?.clinic_id ?? ''), defaults: partnerDefaults(p) };
  }
  const clinics = await myClinics(user.userId);
  const ids = clinics.length ? clinics : [user.clinicId];
  const [p] = await sql`
    SELECT user_id, name, phone, address, city, state, pincode, nabl_no, licence_no, clinic_id FROM partners
    WHERE kind = 'lab' AND clinic_id = ANY(${ids}::text[])
    ORDER BY (clinic_id = ${user.clinicId}) DESC, created_at ASC LIMIT 1`;
  if (p) return { key: `partner:${p.user_id}`, kind: 'partner', partnerId: Number(p.user_id), clinicId: String(p.clinic_id), defaults: partnerDefaults(p) };
  const clinicId = ids.includes(user.clinicId) ? user.clinicId : ids[0];
  const [c] = await sql`
    SELECT c.name, c.address, c.city, c.phone, o.logo_url, o.name AS org_name
    FROM clinics c LEFT JOIN organizations o ON o.owner_id = c.owner_id
    WHERE c.id = ${clinicId} LIMIT 1`;
  return {
    key: `clinic:${clinicId}`, kind: 'clinic', partnerId: null, clinicId,
    defaults: {
      name: c ? `${String(c.org_name || c.name)} Laboratory` : 'Laboratory',
      address: c ? [c.address, c.city].filter(Boolean).join(', ') : '', phone: String(c?.phone ?? ''), logoUrl: String(c?.logo_url ?? ''),
    },
  };
}

function partnerDefaults(p: Record<string, any> | undefined): Partial<BenchSettings> {
  if (!p) return {};
  return {
    name: String(p.name ?? ''), phone: String(p.phone ?? ''), nabl: String(p.nabl_no ?? ''), licence: String(p.licence_no ?? ''),
    address: [p.address, p.city, p.state, p.pincode].filter(Boolean).join(', '),
  };
}

/** The bench's stored settings and formats (created empty on first use). */
export async function loadBench(key: string): Promise<{ settings: BenchSettings; formats: Record<string, Format> }> {
  const [r] = await sql`SELECT settings, formats FROM lab_benches WHERE key = ${key}`;
  return { settings: cleanSettings(r?.settings), formats: (r?.formats && typeof r.formats === 'object' ? r.formats : {}) as Record<string, Format> };
}

/** What a printed report's header says: the lab's saved settings, falling back to its profile. */
export function headerOf(b: Bench, settings: BenchSettings): BenchSettings {
  const d = b.defaults;
  return {
    ...settings,
    name: settings.name || d.name || 'Laboratory', address: settings.address || d.address || '', phone: settings.phone || d.phone || '',
    nabl: settings.nabl || d.nabl || '', licence: settings.licence || d.licence || '', logoUrl: settings.logoUrl || d.logoUrl || '',
  };
}

export async function saveSettings(key: string, settings: BenchSettings) {
  await sql`
    INSERT INTO lab_benches (key, settings) VALUES (${key}, ${JSON.stringify(settings)}::jsonb)
    ON CONFLICT (key) DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW()`;
}

/** Save (or, with no parameters, forget) the lab's format for one test. */
export async function saveFormat(key: string, testName: string, params: FormatParam[]) {
  const k = formatKey(testName);
  if (!k) return;
  const clean = params.slice(0, 60).map(p => ({ name: s(p.name, 80), unit: s(p.unit, 30), ref: s(p.ref, 60) })).filter(p => p.name);
  await sql`INSERT INTO lab_benches (key) VALUES (${key}) ON CONFLICT (key) DO NOTHING`;
  if (clean.length) {
    const entry = JSON.stringify({ [k]: { name: s(testName, 120), params: clean } });
    await sql`UPDATE lab_benches SET formats = formats || ${entry}::jsonb, updated_at = NOW() WHERE key = ${key}`;
  } else {
    await sql`UPDATE lab_benches SET formats = formats - ${k}, updated_at = NOW() WHERE key = ${key}`;
  }
}

const ym = () => { const d = new Date(); return `${String(d.getFullYear() % 100).padStart(2, '0')}${String(d.getMonth() + 1).padStart(2, '0')}`; };

/** The next report number of this lab, e.g. R2612-0007. */
export async function nextReportNo(key: string): Promise<string> {
  await sql`INSERT INTO lab_benches (key) VALUES (${key}) ON CONFLICT (key) DO NOTHING`;
  const [r] = await sql`UPDATE lab_benches SET report_seq = report_seq + 1 WHERE key = ${key} RETURNING report_seq`;
  return `R${ym()}-${String(r.report_seq).padStart(4, '0')}`;
}

/** The next sample (accession) number of this lab, e.g. S2612-0012. */
export async function nextSampleNo(key: string): Promise<string> {
  await sql`INSERT INTO lab_benches (key) VALUES (${key}) ON CONFLICT (key) DO NOTHING`;
  const [r] = await sql`UPDATE lab_benches SET sample_seq = sample_seq + 1 WHERE key = ${key} RETURNING sample_seq`;
  return `S${ym()}-${String(r.sample_seq).padStart(4, '0')}`;
}
