// Matching a person by name, where nothing else (a Health ID, an MRN) ties two records together.

/** Same person? "Smt. Sita Devi" = "sita devi"; "Sita" = "Sita Devi". Different first names are different people. */
export function sameName(a: string, b: string): boolean {
  const toks = (x: string) => x.toLowerCase().replace(/\b(mr|mrs|ms|miss|smt|shri|sri|dr|master|baby|late)\b\.?/g, ' ').replace(/[^a-z\u0900-\u0DFF ]+/g, ' ').split(/\s+/).filter(Boolean);
  const x = toks(a), y = toks(b);
  if (!x.length || !y.length || x[0] !== y[0]) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.every(t => long.includes(t));
}

