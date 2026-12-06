// Venue comparison: conference aliases plus abbreviation-aware journal name matching
// ("Nat Rev Neurosci" vs "Nature Reviews Neuroscience").

import { contentWords, normalize } from './text.ts';

/** Conference series keyed by acronym; any listed phrase identifies the series. */
const SERIES: Record<string, string[]> = {
  neurips: ['neurips', 'nips', 'neural information processing systems'],
  iclr: ['iclr', 'learning representations'],
  icml: ['icml', 'international conference on machine learning'],
  cvpr: ['cvpr', 'computer vision and pattern recognition'],
  iccv: ['iccv', 'international conference on computer vision'],
  eccv: ['eccv', 'european conference on computer vision'],
  aaai: ['aaai'],
  ijcai: ['ijcai', 'international joint conference on artificial intelligence'],
  acl: ['acl', 'annual meeting of the association for computational linguistics'],
  emnlp: ['emnlp', 'empirical methods in natural language processing'],
  naacl: ['naacl', 'north american chapter'],
  kdd: ['kdd', 'knowledge discovery and data mining'],
  www: ['www', 'the web conference', 'world wide web conference', 'web conference'],
  uai: ['uai', 'uncertainty in artificial intelligence'],
  aistats: ['aistats', 'artificial intelligence and statistics'],
  colt: ['colt', 'conference on learning theory'],
  corl: ['corl', 'conference on robot learning'],
  tmlr: ['tmlr', 'transactions on machine learning research'],
  jmlr: ['jmlr', 'journal of machine learning research'],
  icra: ['icra', 'international conference on robotics and automation'],
  iros: ['iros', 'intelligent robots and systems'],
  interspeech: ['interspeech'],
  icassp: ['icassp', 'acoustics speech and signal processing'],
  sigir: ['sigir', 'research and development in information retrieval'],
  chi: ['chi conference', 'human factors in computing systems'],
  coling: ['coling', 'computational linguistics coling'],
  miccai: ['miccai', 'medical image computing'],
};

/** Containers that publish several series; they neither confirm nor contradict a series. */
const UMBRELLA = /\b(proceedings of machine learning research|pmlr|lecture notes in computer science|lncs|lecture notes|ieee cvf|openreview|acm digital library|curran associates)\b/;
const PREPRINT = /\b(arxiv|corr|biorxiv|medrxiv|ssrn|research square|preprints?|techrxiv)\b/;

export function isPreprintVenue(v: string): boolean {
  return PREPRINT.test(normalize(v));
}

function seriesOf(v: string): Set<string> {
  const n = ` ${normalize(v)} `;
  const out = new Set<string>();
  for (const [key, phrases] of Object.entries(SERIES)) if (phrases.some((p) => n.includes(` ${p} `))) out.add(key);
  // "acl" also appears inside EMNLP/NAACL proceedings ("Association for Computational Linguistics" as publisher).
  if (out.has('acl') && (out.has('emnlp') || out.has('naacl') || out.has('coling'))) out.delete('acl');
  return out;
}

/** Share of cited venue words that are a prefix of some word in the real venue (handles abbreviations). */
function prefixCoverage(cited: string, real: string): number {
  const C = contentWords(cited).filter((w) => !/^\d+$/.test(w) && !['proceedings', 'proc', 'conference', 'conf', 'journal', 'j', 'international', 'intl', 'annual'].includes(w));
  const R = contentWords(real);
  if (!C.length) return 1;
  return C.filter((c) => R.some((r) => r.startsWith(c) || c.startsWith(r))).length / C.length;
}

export type VenueAgreement = 'same' | 'different' | 'unknown';

export function compareVenue(cited: string | undefined, real: string | undefined): VenueAgreement {
  if (!cited || !real) return 'unknown';
  const nc = normalize(cited);
  const nr = normalize(real);
  if (!nc || !nr || UMBRELLA.test(nr)) return 'unknown';
  if (PREPRINT.test(nc) && PREPRINT.test(nr)) return 'same';
  const sc = seriesOf(cited);
  const sr = seriesOf(real);
  if (sc.size && sr.size) return [...sc].some((k) => sr.has(k)) ? 'same' : 'different';
  return prefixCoverage(cited, real) >= 0.6 ? 'same' : 'different';
}
