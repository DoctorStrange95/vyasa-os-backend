import sql from '../db';

// ─── Platform settings (CRM → Settings) ──────────────────────────────────────
// Stored in app_settings; anything not set falls back to the defaults below
// (and, for older settings, to the Render environment variable it replaced).

export interface AppSettings {
  freeUntil: string;                 // prelaunch: everything free until this date (YYYY-MM-DD)
  proPaymentsEnabled: boolean;       // Pro popup asks for payment (off during prelaunch)
  proPrice: number;                  // ₹ charged a month
  proListPrice: number;              // ₹ usual price shown struck through (0 = none)
  campaignDailyCap: number;          // campaign emails a day
  doctorCertificateRequired: boolean;// doctors must upload their registration certificate at sign-up
  proPopupEnabled: boolean;          // show the Pro / prelaunch popup after sign-in at all
  guestConsult: boolean;             // a signed-out visitor fills the consult form first, signs in at the last step
  plans: Plans;                      // price per kind of account (doctor, clinic, pharmacy, lab)
}

/** Who pays: a solo doctor, a clinic or hospital, a pharmacy, a lab. Staff and patients never do. */
export type PlanKind = 'doctor' | 'clinic' | 'pharmacy' | 'lab';
export interface Plan { price: number; list: number; on: boolean }
export type Plans = Record<PlanKind, Plan>;
export const PLAN_KINDS: PlanKind[] = ['doctor', 'clinic', 'pharmacy', 'lab'];
export const PLAN_LABEL: Record<PlanKind, string> = { doctor: 'Doctor', clinic: 'Clinic / hospital', pharmacy: 'Pharmacy', lab: 'Lab' };

export const DEFAULTS = (): AppSettings => ({
  freeUntil: '2026-12-31',
  proPaymentsEnabled: false,
  proPrice: Number(process.env.PRO_PRICE_PAISE) ? Number(process.env.PRO_PRICE_PAISE) / 100 : 499,
  proListPrice: process.env.PRO_LIST_PRICE_PAISE != null ? Number(process.env.PRO_LIST_PRICE_PAISE) / 100 : 999,
  campaignDailyCap: Math.max(1, Number(process.env.CRM_DAILY_EMAIL_CAP) || 250),
  doctorCertificateRequired: true,
  proPopupEnabled: true,
  guestConsult: false,
  plans: {
    doctor: { price: 499, list: 999, on: true },
    clinic: { price: 1999, list: 2999, on: true },
    pharmacy: { price: 499, list: 999, on: true },
    lab: { price: 499, list: 999, on: true },
  },
});

let cache: { at: number; value: AppSettings } | null = null;

export async function getSettings(): Promise<AppSettings> {
  if (cache && Date.now() - cache.at < 30_000) return cache.value;
  const value = DEFAULTS();
  try {
    for (const r of await sql`SELECT key, value FROM app_settings`) {
      if (r.key in value) (value as unknown as Record<string, unknown>)[r.key as string] = r.value;
    }
  } catch (e) { console.error('[settings] read failed, using defaults', e); }
  // Before prices per account type existed, the one Pro price was the doctor's.
  const stored = value.plans as Partial<Plans>;
  const base = DEFAULTS().plans;
  value.plans = Object.fromEntries(PLAN_KINDS.map(k => [k, { ...base[k], ...(stored?.[k] ?? {}) }])) as Plans;
  if (!stored?.doctor) value.plans.doctor = { price: value.proPrice, list: value.proListPrice, on: true };
  cache = { at: Date.now(), value };
  return value;
}

/** Check one change; returns the cleaned value or a message. */
export function cleanSetting(key: string, v: unknown): { value: unknown } | { error: string } {
  switch (key) {
    case 'freeUntil': return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? { value: v } : { error: 'Choose a date' };
    case 'proPaymentsEnabled':
    case 'proPopupEnabled':
    case 'guestConsult':
    case 'doctorCertificateRequired': return typeof v === 'boolean' ? { value: v } : { error: 'Choose on or off' };
    case 'proPrice': { const n = Math.round(Number(v)); return n >= 1 && n <= 100000 ? { value: n } : { error: 'Enter a price between ₹1 and ₹1,00,000' }; }
    case 'proListPrice': { const n = Math.round(Number(v)); return n >= 0 && n <= 100000 ? { value: n } : { error: 'Enter 0 or a price' }; }
    case 'campaignDailyCap': { const n = Math.round(Number(v)); return n >= 1 && n <= 100000 ? { value: n } : { error: 'Enter a number from 1' }; }
    case 'plans': {
      if (!v || typeof v !== 'object') return { error: 'Prices are missing' };
      const out = {} as Plans;
      for (const k of PLAN_KINDS) {
        const p = (v as Record<string, Partial<Plan>>)[k];
        if (!p) return { error: `${PLAN_LABEL[k]} price is missing` };
        const price = Math.round(Number(p.price)); const list = Math.round(Number(p.list ?? 0));
        if (!(price >= 1 && price <= 100000)) return { error: `${PLAN_LABEL[k]}: enter a price between ₹1 and ₹1,00,000` };
        if (!(list >= 0 && list <= 100000)) return { error: `${PLAN_LABEL[k]}: usual price must be 0 or a price` };
        out[k] = { price, list, on: p.on !== false };
      }
      return { value: out };
    }
    default: return { error: 'Unknown setting' };
  }
}

export async function saveSetting(key: string, value: unknown, by: number): Promise<void> {
  await sql`
    INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (${key}, ${JSON.stringify(value)}::jsonb, ${by}, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
  cache = null;
}
