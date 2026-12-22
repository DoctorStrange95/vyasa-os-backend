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
