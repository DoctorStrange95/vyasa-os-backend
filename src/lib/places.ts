// ─── Cities and specialties for public pages ────────────────────────────────
// Doctors and shops type their city and specialty themselves, so the same place
// or kind of doctor arrives under many spellings ("Bangalore" / "Bengaluru",
// "General physician" / "Family Medicine / General Practice"). The public pages
// on www.vyasaa.com ("Doctors in Burdwan", "General Physicians in Mumbai") group
// them here, in one place, so every page and link agrees.

export interface Place { slug: string; name: string }
export interface Category extends Place { plural: string; about: string }

const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const titleCase = (s: string) => s.toLowerCase().replace(/\b([a-z])/g, m => m.toUpperCase());

/** Other spellings and old names → the name people search for. */
const CITY_ALIASES: Record<string, string> = {
  bangalore: 'Bengaluru', bengaluru: 'Bengaluru',
  'new delhi': 'Delhi', delhi: 'Delhi', 'delhi ncr': 'Delhi',
  burdwan: 'Burdwan', bardhaman: 'Burdwan', 'purba bardhaman': 'Burdwan', 'barddhaman': 'Burdwan',
  'mumbai suburban': 'Mumbai', bombay: 'Mumbai', 'navi mumbai': 'Navi Mumbai',
  kalaburgi: 'Kalaburagi', gulbarga: 'Kalaburagi', kalaburagi: 'Kalaburagi',
  gurgaon: 'Gurugram', calcutta: 'Kolkata', madras: 'Chennai', mysore: 'Mysuru',
  trivandrum: 'Thiruvananthapuram', vizag: 'Visakhapatnam', poona: 'Pune', baroda: 'Vadodara',
  allahabad: 'Prayagraj', 'bijapur': 'Vijayapura', hubli: 'Hubballi', belgaum: 'Belagavi',
};

/** Typed into "city" but not a city. */
const NOT_CITIES = new Set([
  'india', 'andhra pradesh', 'arunachal pradesh', 'assam', 'bihar', 'chhattisgarh', 'goa', 'gujarat', 'haryana',
  'himachal pradesh', 'jharkhand', 'karnataka', 'kerala', 'madhya pradesh', 'maharashtra', 'manipur', 'meghalaya',
  'mizoram', 'nagaland', 'odisha', 'punjab', 'rajasthan', 'sikkim', 'tamil nadu', 'telangana', 'tripura',
  'uttar pradesh', 'uttarpradesh', 'up', 'uttarakhand', 'west bengal', 'wb', 'na', 'n/a', '-',
]);

/** The city as the public pages name it, or null when it is blank or not a city. */
export function cityOf(raw: unknown): Place | null {
  let s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  // "Mant, Mathura" → the town people search for is the last part.
  if (s.includes(',')) s = s.split(',').map(x => x.trim()).filter(Boolean).pop() ?? '';
  const key = s.toLowerCase();
  if (!key || NOT_CITIES.has(key) || key.length < 3) return null;
  const name = CITY_ALIASES[key] ?? titleCase(s);
  return { slug: slugify(name), name };
}

// Order matters: the first match wins (cancer care before gynaecology, etc.).
const GROUPS: { test: RegExp; slug: string; name: string; plural: string; about: string }[] = [
  { test: /onco|cancer/, slug: 'oncologist', name: 'Cancer Specialist (Oncologist)', plural: 'Cancer Specialists', about: 'Diagnosis and treatment of cancer: surgery, chemotherapy, radiation and follow-up care.' },
  { test: /haemat|hemat|bmt|bone marrow/, slug: 'haematologist', name: 'Haematologist', plural: 'Haematologists', about: 'Blood disorders such as anaemia, bleeding and clotting problems, and blood cancers.' },
  { test: /geriat/, slug: 'geriatrician', name: 'Geriatrician', plural: 'Geriatricians', about: 'Care for older adults: many medicines at once, memory, falls, and long-term illness.' },
  { test: /pa?ediatric|child|neonat/, slug: 'paediatrician', name: 'Paediatrician (Child Specialist)', plural: 'Paediatricians', about: 'Health of babies, children and teenagers: fever, growth, vaccines and childhood illness.' },
  { test: /gyna|gyne|obstet/, slug: 'gynaecologist', name: 'Gynaecologist', plural: 'Gynaecologists', about: 'Women’s health: periods, pregnancy, fertility and menopause.' },
  { test: /derma|skin|cosmetolog|trichol/, slug: 'dermatologist', name: 'Dermatologist (Skin Specialist)', plural: 'Dermatologists', about: 'Skin, hair and nail problems: rashes, acne, allergies, infections and hair fall.' },
  { test: /dent|oral|maxillo|implant|orthodon|endodon|periodon|prosthod/, slug: 'dentist', name: 'Dentist', plural: 'Dentists', about: 'Teeth and gums: pain, cavities, cleaning, braces, implants and oral surgery.' },
  { test: /\bent\b|otorhino|otolaryng/, slug: 'ent-specialist', name: 'ENT Specialist', plural: 'ENT Specialists', about: 'Ear, nose and throat: ear pain, hearing, sinus, tonsils and voice problems.' },
  { test: /ophthal|\beye\b|optometr/, slug: 'eye-specialist', name: 'Eye Specialist (Ophthalmologist)', plural: 'Eye Specialists', about: 'Eye problems: vision, cataract, glaucoma, red or painful eyes.' },
  { test: /neurosurg/, slug: 'neurosurgeon', name: 'Neurosurgeon', plural: 'Neurosurgeons', about: 'Surgery of the brain, spine and nerves.' },
  { test: /ortho|spine|joint|sports med/, slug: 'orthopaedic', name: 'Orthopaedic & Spine Specialist', plural: 'Orthopaedic & Spine Specialists', about: 'Bones, joints and spine: back and neck pain, fractures, arthritis and sports injuries.' },
  { test: /neurolog/, slug: 'neurologist', name: 'Neurologist', plural: 'Neurologists', about: 'Brain and nerves: headache, fits, stroke, numbness and memory problems.' },
  { test: /cardio|heart/, slug: 'cardiologist', name: 'Cardiologist (Heart Specialist)', plural: 'Cardiologists', about: 'Heart and blood pressure: chest pain, palpitations, heart failure and check-ups.' },
  { test: /pulmo|chest|respir|tb\b/, slug: 'pulmonologist', name: 'Pulmonologist (Chest Specialist)', plural: 'Pulmonologists', about: 'Lungs and breathing: asthma, COPD, cough that will not go, and TB.' },
  { test: /rheumat/, slug: 'rheumatologist', name: 'Rheumatologist', plural: 'Rheumatologists', about: 'Joint pain and swelling from arthritis, lupus and other immune conditions.' },
  { test: /endocrin|diabet|thyroid/, slug: 'endocrinologist', name: 'Endocrinologist (Diabetes & Thyroid)', plural: 'Endocrinologists', about: 'Diabetes, thyroid and hormone problems.' },
  { test: /gastro|liver|hepat/, slug: 'gastroenterologist', name: 'Gastroenterologist', plural: 'Gastroenterologists', about: 'Stomach, liver and digestion: acidity, pain, jaundice and bowel problems.' },
  { test: /nephro|kidney/, slug: 'nephrologist', name: 'Nephrologist (Kidney Specialist)', plural: 'Nephrologists', about: 'Kidney disease, dialysis and high blood pressure from the kidneys.' },
  { test: /urolog/, slug: 'urologist', name: 'Urologist', plural: 'Urologists', about: 'Urinary problems, kidney stones and prostate.' },
  { test: /psychiat|mental|psycholog/, slug: 'psychiatrist', name: 'Psychiatrist', plural: 'Psychiatrists', about: 'Mental health: stress, low mood, anxiety, sleep and addiction.' },
  { test: /physio|rehab/, slug: 'physiotherapist', name: 'Physiotherapist', plural: 'Physiotherapists', about: 'Exercise-based treatment for pain, stiffness, injury and recovery after illness or surgery.' },
  { test: /pain/, slug: 'pain-specialist', name: 'Pain Specialist', plural: 'Pain Specialists', about: 'Long-lasting pain: back, neck, joints, nerves and cancer pain.' },
  { test: /plastic|reconstruct|aesthetic surg/, slug: 'plastic-surgeon', name: 'Plastic Surgeon', plural: 'Plastic Surgeons', about: 'Reconstructive and cosmetic surgery, burns and wound care.' },
  { test: /ayurved/, slug: 'ayurveda', name: 'Ayurveda Doctor', plural: 'Ayurveda Doctors', about: 'Ayurvedic consultation and treatment.' },
  { test: /homoeo|homeo/, slug: 'homeopathy', name: 'Homeopathy Doctor', plural: 'Homeopathy Doctors', about: 'Homeopathic consultation and treatment.' },
  { test: /radiolog|imaging/, slug: 'radiologist', name: 'Radiologist', plural: 'Radiologists', about: 'Scans and imaging: X-ray, ultrasound, CT and MRI, and image-guided procedures.' },
  { test: /emergency|critical|intensiv/, slug: 'emergency-medicine', name: 'Emergency Medicine Doctor', plural: 'Emergency Medicine Doctors', about: 'Urgent and emergency care.' },
  { test: /community med|public health|preventive/, slug: 'public-health', name: 'Community Medicine Doctor', plural: 'Community Medicine Doctors', about: 'Prevention, screening, vaccines and everyday health for families and communities.' },
  { test: /general surg|laparo/, slug: 'general-surgeon', name: 'General Surgeon', plural: 'General Surgeons', about: 'Surgery for hernia, gallstones, appendix, piles and lumps.' },
  { test: /general|family|internal med|physician|\bgp\b|\bmbbs\b/, slug: 'general-physician', name: 'General Physician', plural: 'General Physicians', about: 'Your first doctor for most problems: fever, infections, BP, sugar, aches and check-ups.' },
];

/** The kind of doctor as the public pages group it, or null when blank. */
export function categoryOf(raw: unknown): Category | null {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const key = s.toLowerCase();
  const g = GROUPS.find(x => x.test.test(key));
  if (g) return { slug: g.slug, name: g.name, plural: g.plural, about: g.about };
  const name = s.length > 40 ? s.slice(0, 40).replace(/[,\s]+\S*$/, '') : s;
  return { slug: slugify(name), name: titleCase(name), plural: titleCase(name), about: '' };
}

/**
 * Each shop's town. Shops often type their area into the city box ("Barrage",
 * "Rishikesh AIIMS Road"), which would give a page of its own to a part of a
 * town. In order:
 *  1. a known town at the front of the city box wins ("Rishikesh AIIMS Road" → Rishikesh);
 *  2. shops with the same PIN code are in the same town: the one most of them gave;
 *  3. a town no other listing uses gives way to a known town named in the address.
 * Known towns are the doctors' cities and the shops' own.
 */
export function shopTowns(shops: { city?: unknown; address?: unknown; pincode?: unknown }[], doctorCities: (Place | null)[]): (Place | null)[] {
  const towns = shops.map(s => cityOf(s.city));
  const known = new Map<string, Place>();
  for (const c of [...doctorCities, ...towns]) if (c) known.set(c.slug, c);
  // Every way a known town can be written: its name and its other spellings.
  const spellings: [RegExp, Place][] = [];
  const re = (w: string) => new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`, 'i');
  for (const p of known.values()) spellings.push([re(p.name.toLowerCase()), p]);
  for (const [k, v] of Object.entries(CITY_ALIASES)) { const p = known.get(slugify(v)); if (p && k !== v.toLowerCase()) spellings.push([re(k), p]); }
  const named = (text: unknown, not?: string) => spellings.filter(([r, p]) => p.slug !== not && r.test(String(text ?? ''))).map(([, p]) => p);

  // 1. "Rishikesh AIIMS Road": a shorter known town inside the city box.
  towns.forEach((t, i) => {
    if (!t) return;
    const inside = named(t.name, t.slug).filter(p => p.name.length < t.name.length);
    if (inside.length) towns[i] = inside.sort((a, b) => b.name.length - a.name.length)[0];
  });

  // 2. Same PIN code, same town: the one most of them gave.
  const byPin = new Map<string, number[]>();
  shops.forEach((s, i) => { const pin = String(s.pincode ?? '').trim(); if (/^\d{6}$/.test(pin)) byPin.set(pin, [...(byPin.get(pin) ?? []), i]); });
  for (const idx of byPin.values()) {
    const votes = new Map<string, number>();
    for (const i of idx) if (towns[i]) votes.set(towns[i]!.slug, (votes.get(towns[i]!.slug) ?? 0) + 1);
    const [top, n] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
    const second = [...votes.values()].sort((a, b) => b - a)[1] ?? 0;
    if (top && n! > second) for (const i of idx) if (!towns[i] || towns[i]!.slug !== top) towns[i] = known.get(top)!;
  }

  // 3. A town only this shop uses gives way to a known town its address names.
  const used = new Map<string, number>();
  for (const c of [...doctorCities, ...towns]) if (c) used.set(c.slug, (used.get(c.slug) ?? 0) + 1);
  towns.forEach((t, i) => {
    if (t && (used.get(t.slug) ?? 0) > 1) return;
    const inAddress = named(shops[i].address, t?.slug).filter(p => (used.get(p.slug) ?? 0) > 0);
    if (inAddress.length) {
      const best = inAddress.sort((a, b) => (used.get(b.slug) ?? 0) - (used.get(a.slug) ?? 0))[0];
      if (t) used.set(t.slug, (used.get(t.slug) ?? 1) - 1);
      used.set(best.slug, (used.get(best.slug) ?? 0) + 1);
      towns[i] = best;
    }
  });
  return towns;
}
