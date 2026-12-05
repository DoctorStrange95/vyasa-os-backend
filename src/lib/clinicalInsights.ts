// Aggregate, de-identified view of what Vyasa doctors diagnose and prescribe.
// Only counts leave this module — never a patient name, id or note.

export interface InsightRow {
  created_at: string;
  doctor_id: number | null;
  diagnosis: string | null;
  icd: string | null;
  drugs: { drug?: string }[] | null;
  age: number | null;
  gender: string | null;
  state: string | null;
}

// Common shorthand → one name, so "URTI", "U.R.T.I." and "upper respiratory tract infection" count together.
const DX_ALIASES: [RegExp, string][] = [
  [/^(urti|u\.?r\.?t\.?i\.?|upper resp(iratory)? (tract )?infection|common cold|coryza|acute nasopharyngitis)$/, 'Upper respiratory tract infection'],
  [/^(lrti|lower resp(iratory)? (tract )?infection)$/, 'Lower respiratory tract infection'],
  [/^(age|a\.?g\.?e\.?|acute gastro ?enteritis|gastroenteritis|acute diarrh(o)?ea|diarrh(o)?ea)$/, 'Acute gastroenteritis'],
  [/^(htn|hypertension|essential hypertension|high bp|systemic hypertension)$/, 'Hypertension'],
  [/^(dm|t2dm|dm ?2|dm type ?2|type 2 dm|type 2 diabetes( mellitus)?|diabetes( mellitus)?|t2 dm)$/, 'Type 2 diabetes'],
  [/^(uti|u\.?t\.?i\.?|urinary tract infection)$/, 'Urinary tract infection'],
  [/^(apd|acid peptic disease|gerd|gord|gastritis|dyspepsia|acidity|hyperacidity)$/, 'Acid peptic disease / GERD'],
  [/^(viral fever|vf|fever|pyrexia|acute febrile illness|afi)$/, 'Fever / viral fever'],
  [/^(ra|rheumatoid arthritis)$/, 'Rheumatoid arthritis'],
  [/^(oa|osteoarthritis|oa knee|knee oa|osteoarthritis knee)$/, 'Osteoarthritis'],
  [/^(lbp|low back ?ache|low back pain|lumbago|backache)$/, 'Low back pain'],
  [/^(hypothyroid(ism)?|hypothyroid state)$/, 'Hypothyroidism'],
  [/^(ida|iron deficiency an(a)?emia|an(a)?emia)$/, 'Anaemia'],
  [/^(ctd|copd)$/, 'COPD'],
  [/^(bronchial asthma|asthma|ba)$/, 'Asthma'],
  [/^(ar|allergic rhinitis)$/, 'Allergic rhinitis'],
  [/^(dengue( fever)?|df)$/, 'Dengue'],
  [/^(typhoid( fever)?|enteric fever)$/, 'Typhoid / enteric fever'],
];

const ANTIBIOTICS = /amoxi|amoxy|augmentin|clavul|azithro|clarithro|erythro|cef|cipro|oflox|levoflox|norflox|moxiflox|doxy|minocyc|metronid|ornidaz|tinidaz|nitrofur|cotrimox|co-trimox|sulfameth|linezol|clindamy|ampicil|cloxacil|piperacil|meropen|gentami|amikac|vancomy|rifaxim|faropen|fosfomy/i;

const titleCase = (s: string) => s.replace(/\b([a-z])/g, c => c.toUpperCase());

/** One field may hold several diagnoses: "HTN, T2DM; URTI". */
export function splitDiagnoses(raw: string): string[] {
  return raw.split(/[,;\n+]|\s\/\s|\bwith\b/i).map(s => s.trim()).filter(s => s.length > 1);
}

export function normalizeDiagnosis(raw: string): string {
  const key = raw.toLowerCase().replace(/[()]/g, ' ').replace(/\s*\?\s*/g, ' ').replace(/[.\s]+$/g, '').replace(/\s+/g, ' ').trim();
  const bare = key.replace(/^(k\/c\/o|known case of|c\/o|h\/o|provisional|probable|suspected|\?)\s*/i, '').trim();
  for (const [re, name] of DX_ALIASES) if (re.test(bare)) return name;
  return titleCase(bare);
}

/** "Tab. Azithromycin 500mg" → "Azithromycin". */
export function normalizeDrug(raw: string): string {
  const s = raw
    .replace(/^\s*(tab|tablet|cap|capsule|syp|syr|syrup|susp|suspension|inj|injection|oint|ointment|cream|gel|drops?|lotion|sachet|inh|inhaler|resp|rotacap|neb|spray)\b\.?\s*/i, '')
    .replace(/\b\d+(\.\d+)?\s*(mg|mcg|µg|g|gm|ml|iu|%|mg\/ml|mg\/5ml)\b.*$/i, '')
    .replace(/\s+\d+(\.\d+)?\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Keep short all-capital names (ORS, PCM, MVI) as written.
  return s.split(' ').map(w => (/^[A-Z0-9-]{2,5}$/.test(w) ? w : titleCase(w.toLowerCase()))).join(' ');
}

export const isAntibiotic = (drug: string) => ANTIBIOTICS.test(drug);

function ageBand(age: number | null): string {
  if (age == null || Number.isNaN(age)) return 'Unknown';
  if (age <= 12) return '0–12';
  if (age <= 18) return '13–18';
  if (age <= 40) return '19–40';
  if (age <= 60) return '41–60';
  return '60+';
}

type Count = Map<string, number>;
const inc = (m: Count, k: string, by = 1) => m.set(k, (m.get(k) ?? 0) + by);
const top = (m: Count, n: number) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);

export function buildInsights(rows: InsightRow[], days: number) {
  const dxCount: Count = new Map();
  const drugCount: Count = new Map();
  const dxDrugs = new Map<string, Count>();
  const drugDx = new Map<string, Count>();
  const dxAntibiotic = new Map<string, { cases: number; withAbx: number }>();
  const ageDx = new Map<string, Count>();
  const stateCount = new Map<string, { visits: number; dx: Count }>();
  const genderCount: Count = new Map();
  const doctors = new Set<number>();
  const bucketOf = (iso: string) => {
    const d = new Date(iso);
    if (days <= 120) { // weekly buckets (week starting Monday)
      const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
      m.setUTCDate(m.getUTCDate() - ((m.getUTCDay() + 6) % 7));
      return m.toISOString().slice(0, 10);
    }
    return iso.slice(0, 7);
  };
  const trend = new Map<string, Count>(); // dx → bucket → n
  const buckets = new Set<string>();

  let withDx = 0, withRx = 0, totalDrugs = 0, rxWithAbx = 0, poly = 0;

  for (const r of rows) {
    if (r.doctor_id != null) doctors.add(r.doctor_id);
    const dxs = Array.from(new Set(splitDiagnoses(r.diagnosis ?? '').map(normalizeDiagnosis))).filter(Boolean);
    const drugs = Array.from(new Set((Array.isArray(r.drugs) ? r.drugs : [])
      .map(d => (typeof d?.drug === 'string' ? normalizeDrug(d.drug) : '')).filter(Boolean)));
    const bucket = bucketOf(r.created_at);
    buckets.add(bucket);
    inc(genderCount, r.gender === 'F' ? 'Female' : r.gender === 'M' ? 'Male' : 'Other / unknown');

    const st = (r.state ?? '').trim() || 'Not set';
    if (!stateCount.has(st)) stateCount.set(st, { visits: 0, dx: new Map() });
    const sc = stateCount.get(st)!;
    sc.visits++;

    const abx = drugs.some(isAntibiotic);
    if (dxs.length) withDx++;
    if (drugs.length) {
      withRx++;
      totalDrugs += drugs.length;
      if (abx) rxWithAbx++;
      if (drugs.length >= 5) poly++;
    }
    for (const dx of dxs) {
      inc(dxCount, dx);
      inc(sc.dx, dx);
      const band = ageBand(r.age);
      if (!ageDx.has(band)) ageDx.set(band, new Map());
      inc(ageDx.get(band)!, dx);
      if (!trend.has(dx)) trend.set(dx, new Map());
      inc(trend.get(dx)!, bucket);
      if (!dxDrugs.has(dx)) dxDrugs.set(dx, new Map());
      for (const d of drugs) inc(dxDrugs.get(dx)!, d);
      const a = dxAntibiotic.get(dx) ?? { cases: 0, withAbx: 0 };
      a.cases++; if (abx) a.withAbx++;
      dxAntibiotic.set(dx, a);
    }
    for (const d of drugs) {
      inc(drugCount, d);
      if (!drugDx.has(d)) drugDx.set(d, new Map());
      for (const dx of dxs) inc(drugDx.get(d)!, dx);
    }
  }

  const consultations = rows.length;
  const pct = (n: number, of: number) => (of ? Math.round((n / of) * 1000) / 10 : 0);
  const topDx = top(dxCount, 25);
  // The first bucket is only partly inside the period (it starts mid-week or
  // mid-month), so it would look like a dip from zero — leave it out.
  const sortedBuckets = [...buckets].sort().slice(buckets.size > 2 ? 1 : 0);

  return {
    days,
    totals: {
      consultations,
      doctors: doctors.size,
      withDiagnosisPct: pct(withDx, consultations),
      withPrescriptionPct: pct(withRx, consultations),
      avgMedicines: withRx ? Math.round((totalDrugs / withRx) * 10) / 10 : 0,
      antibioticPct: pct(rxWithAbx, withRx),
      polypharmacyPct: pct(poly, withRx),
    },
    topDiagnoses: topDx.map(([name, count]) => ({
      name, count, pct: pct(count, withDx),
      topDrugs: top(dxDrugs.get(name) ?? new Map(), 4).map(([d, c]) => ({ name: d, pct: pct(c, count) })),
    })),
    topDrugs: top(drugCount, 25).map(([name, count]) => ({
      name, count, pct: pct(count, withRx), antibiotic: isAntibiotic(name),
      forDiagnoses: top(drugDx.get(name) ?? new Map(), 3).map(([d]) => d),
    })),
    trend: {
      buckets: sortedBuckets,
      unit: days <= 120 ? 'week' : 'month',
      series: topDx.slice(0, 6).map(([name]) => ({ name, values: sortedBuckets.map(b => trend.get(name)?.get(b) ?? 0) })),
    },
    byAge: ['0–12', '13–18', '19–40', '41–60', '60+'].map(band => {
      const m = ageDx.get(band) ?? new Map();
      const n = [...m.values()].reduce((a, b) => a + b, 0);
      return { band, diagnoses: n, top: top(m, 3).map(([name, c]) => ({ name, pct: pct(c, n) })) };
    }),
    byGender: [...genderCount.entries()].map(([name, count]) => ({ name, count, pct: pct(count, consultations) })),
    byState: [...stateCount.entries()].sort((a, b) => b[1].visits - a[1].visits).slice(0, 15)
      .map(([state, v]) => ({ state, consultations: v.visits, topDiagnosis: top(v.dx, 1)[0]?.[0] ?? '—' })),
    // Antibiotic use per diagnosis (min 5 cases) — highest first. High rates in
    // mostly-viral conditions are the stewardship signal.
    antibioticByDiagnosis: [...dxAntibiotic.entries()].filter(([, a]) => a.cases >= 5)
      .map(([name, a]) => ({ name, cases: a.cases, pct: pct(a.withAbx, a.cases) }))
      .sort((a, b) => b.pct - a.pct).slice(0, 12),
  };
}
