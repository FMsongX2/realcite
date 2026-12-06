// Text normalization and string similarity helpers shared by the parser and matcher.

const STOP: Record<string, true> = Object.fromEntries(
  'a an the of and or in on for to with by from at as is are via into its'.split(' ').map((w) => [w, true]),
);

/** Lowercase, strip diacritics, LaTeX commands/braces and punctuation, collapse whitespace. */
export function normalize(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\\[a-zA-Z]+\s*/g, ' ')
    .replace(/[{}]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function contentWords(s: string): string[] {
  return normalize(s)
    .split(' ')
    .filter((w) => w && !STOP[w]);
}

/** Levenshtein distance between two strings. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  let cur: number[] = new Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

/** Character-level similarity in [0,1] on normalized strings. */
export function charSimilarity(a: string, b: string): number {
  const x = normalize(a);
  const y = normalize(b);
  if (!x.length && !y.length) return 1;
  return 1 - levenshtein(x, y) / Math.max(x.length, y.length);
}

/** Token-set F1 between content words of two strings. */
export function tokenF1(a: string, b: string): number {
  const A = new Set(contentWords(a));
  const B = new Set(contentWords(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  const p = inter / A.size;
  const r = inter / B.size;
  return p + r === 0 ? 0 : (2 * p * r) / (p + r);
}

/**
 * Title similarity: the better of character and token agreement, so reorderings and typos both score high.
 * The main title (before a colon) is also compared, discounted slightly, to tolerate dropped subtitles.
 */
export function titleSimilarity(a: string, b: string): number {
  const full = Math.max(charSimilarity(a, b), tokenF1(a, b));
  const ma = a.split(/[:?]\s/)[0];
  const mb = b.split(/[:?]\s/)[0];
  const head = Math.max(charSimilarity(ma, mb), tokenF1(ma, mb));
  return Math.max(full, head * 0.97);
}

/** Lowercased ASCII family name used for author comparison. */
export function familyKey(name: string): string {
  return normalize(name).replace(/\s+/g, '');
}
