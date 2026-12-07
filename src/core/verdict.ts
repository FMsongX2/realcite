// Existence verdict for one reference: gather candidates from public indexes, pick the best match,
// and compare fields. Deterministic given the same API responses.

import { matchSemanticScholar, searchCrossref, workByArxiv, workByDoi, type Work } from './lookup.ts';
import { LookupError, type Net } from './net.ts';
import type { RefEntry } from './parse.ts';
import { contentWords, familyKey, titleSimilarity } from './text.ts';
import { compareVenue, isPreprintVenue } from './venue.ts';

export type ExistenceStatus = 'verified' | 'mismatch' | 'not_in_index' | 'likely_fabricated' | 'unchecked';

export interface Issue {
  field: 'title' | 'authors' | 'year' | 'doi' | 'venue';
  message: string;
}

export interface ExistenceResult {
  status: ExistenceStatus;
  match?: Work;
  titleScore: number;
  issues: Issue[];
  reason: string;
}

/** Thresholds tuned on the HALLMARK dev split (see EVALUATION.md). */
export const THRESHOLDS = {
  titleSame: 0.9,
  titleNear: 0.72,
  doiTitleAgree: 0.6,
};

const NON_INDEXED_CUES =
  /\b(?:press|publisher|publishing|edition|isbn|retrieved from|available at|accessed|blog|website|report|white paper|thesis|dissertation|wiley|springer-verlag|routledge|o'reilly)\b|\b(?:ed|eds)\.(?=\W|$)|https?:\/\/(?!doi\.org)/i;

/** Fraction of candidate title words present in the raw reference (used when no title could be parsed). */
function containment(raw: string, title: string): number {
  const R = new Set(contentWords(raw));
  const T = contentWords(title);
  if (!T.length) return 0;
  return T.filter((w) => R.has(w)).length / T.length;
}

function titleScore(entry: RefEntry, w: Work): number {
  return entry.title ? titleSimilarity(entry.title, w.title) : containment(entry.raw, w.title);
}

/** Family names match when equal or when one contains the other (compound and particle names). */
function sameFamily(a: string, b: string): boolean {
  return a === b || (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a)));
}

function authorIssues(entry: RefEntry, w: Work, versions: Work[]): Issue[] {
  if (!entry.authors.length || !w.authors.length) return [];
  const real = w.authors.map(familyKey).filter(Boolean);
  // Index records differ (and are sometimes truncated); an author on any version of the paper counts.
  const known = versions.flatMap((v) => v.authors.map(familyKey)).filter(Boolean);
  const given = entry.authors.map(familyKey).filter((a) => a && !/^(etal|others)$/.test(a));
  if (!given.length) return [];
  // Versions that disagree on author count signal an incomplete record: then do not blame authors beyond the longest list.
  const lengths = new Set(versions.map((v) => v.authors.length).filter((n) => n > 0));
  const longest = Math.max(...lengths, real.length);
  const missing = entry.authors.filter(
    (_, i) => given[i] && (lengths.size < 2 || i < longest) && !known.some((r) => sameFamily(given[i], r)),
  );
  if (!real.slice(0, 2).some((r) => sameFamily(given[0], r)))
    return [{ field: 'authors', message: `First author is ${w.authors[0]}, not ${entry.authors[0]}` }];
  if (missing.length)
    return [{ field: 'authors', message: `Not an author of this paper: ${missing.join(', ')}` }];
  if (!entry.etAl && real.length > Math.max(given.length, entry.authorCount) && real.length <= 20)
    return [{ field: 'authors', message: `Author list is incomplete: the paper has ${real.length} authors, ${given.length} cited` }];
  return [];
}

function isPreprint(w: Work): boolean {
  return (!!w.venue && isPreprintVenue(w.venue)) || !!w.doi?.startsWith('10.48550/') || w.type === 'posted-content' || w.type === 'preprint';
}

/**
 * Field comparison against the chosen record. `versions` are all indexed records with the same title;
 * `doiConfirmed` means the cited DOI itself resolves to this title (an alternate but valid DOI).
 */
function fieldIssues(entry: RefEntry, w: Work, versions: Work[] = [w], doiConfirmed = false): Issue[] {
  const issues = authorIssues(entry, w, versions);
  const cited = entry.year;
  const yearOk =
    !cited ||
    versions.some((v) => !v.year || Math.abs(cited - v.year) <= 1) ||
    // Only a preprint was found: the journal or proceedings version usually appears later.
    (versions.every(isPreprint) &&
      !isPreprintVenue(entry.venue ?? 'arxiv') &&
      versions.some((v) => v.year !== undefined && v.year < cited && cited - v.year <= 4));
  if (!yearOk) issues.push({ field: 'year', message: `Published ${w.year}, cited as ${cited}` });
  if (cited && cited > new Date().getFullYear())
    issues.push({ field: 'year', message: `Cited year ${cited} is in the future` });
  if (entry.doi && w.doi && entry.doi !== w.doi && !doiConfirmed && !w.doi.startsWith('10.48550/'))
    issues.push({ field: 'doi', message: `DOI should be ${w.doi}` });
  return issues;
}

/**
 * Venue check against every indexed version of the same title. A paper can exist as a preprint and as a
 * proceedings paper; the citation is fine if any version matches the cited venue.
 */
async function venueIssue(net: Net, entry: RefEntry, versions: Work[]): Promise<Issue | null> {
  if (!entry.venue || isPreprintVenue(entry.venue)) return null;
  const agree = (ws: Work[]) => ws.map((w) => compareVenue(entry.venue, w.venue));
  let verdicts = agree(versions);
  if (verdicts.includes('same')) return null;
  if (entry.title) {
    // Venue confirmation is best effort: if Semantic Scholar is unavailable, do not flag the venue.
    const s2 = await matchSemanticScholar(net, entry.title).catch(() => undefined);
    if (s2 === undefined) return null;
    if (s2 && titleSimilarity(entry.title, s2.title) >= THRESHOLDS.titleSame) {
      versions = [...versions, s2];
      verdicts = agree(versions);
      if (verdicts.includes('same')) return null;
    }
  }
  const known = versions.filter((w, i) => verdicts[i] === 'different' && w.venue);
  if (!known.length) return null;
  const published = known.filter((w) => !isPreprintVenue(w.venue!));
  if (!published.length)
    return { field: 'venue', message: `Only found as a preprint, not as published in ${entry.venue}` };
  return { field: 'venue', message: `Published in ${published[0].venue}, not ${entry.venue}` };
}

/** Check whether a reference exists and whether its metadata matches the indexed record. */
export async function checkExistence(net: Net, entry: RefEntry): Promise<ExistenceResult> {
  const candidates: Work[] = [];
  const failed: string[] = [];
  // A failed lookup is "not checked", never "absent": collect what answered and remember what did not.
  const attempt = async <T>(source: string, f: () => Promise<T>): Promise<T | null> => {
    try {
      return await f();
    } catch (err) {
      if (!(err instanceof LookupError)) throw err;
      failed.push(source);
      return null;
    }
  };
  let doiRecord: Work | null = null;
  if (entry.doi) {
    const doi = entry.doi;
    doiRecord = await attempt('DOI registry', () => workByDoi(net, doi));
    if (doiRecord) candidates.push(doiRecord);
  }
  if (entry.arxiv) {
    const id = entry.arxiv;
    const ax = await attempt('arXiv record', () => workByArxiv(net, id));
    if (ax) candidates.push(ax);
  }
  candidates.push(...((await attempt('Crossref', () => searchCrossref(net, entry))) ?? []));
  let scored = candidates.map((w) => ({ w, s: titleScore(entry, w) })).sort((a, b) => b.s - a.s);
  if ((!scored.length || scored[0].s < THRESHOLDS.titleSame) && entry.title) {
    const title = entry.title;
    const s2 = await attempt('Semantic Scholar', () => matchSemanticScholar(net, title));
    if (s2) scored = [...scored, { w: s2, s: titleScore(entry, s2) }].sort((a, b) => b.s - a.s);
  }
  const best = scored[0];

  // A DOI that resolves to an unrelated work is the strongest fabrication signal.
  // The raw text is also checked, so a mis-parsed title cannot turn a correct DOI into a "different work".
  const doiPointsElsewhere =
    !!entry.doi &&
    !!doiRecord &&
    !!entry.title &&
    titleSimilarity(entry.title, doiRecord.title) < THRESHOLDS.doiTitleAgree &&
    containment(entry.raw, doiRecord.title) < 0.8;
  const doiDead = !!entry.doi && !doiRecord && !failed.includes('DOI registry');

  if (best && best.s >= THRESHOLDS.titleSame) {
    const versions = scored.filter((x) => x.s >= THRESHOLDS.titleSame).map((x) => x.w);
    // Prefer the version whose authors and year agree with the citation, so field checks are fair.
    const doiConfirmed = !!(
      entry.doi &&
      doiRecord &&
      (titleSimilarity(entry.title ?? '', doiRecord.title) >= THRESHOLDS.titleSame || containment(entry.raw, doiRecord.title) >= 0.8)
    );
    const match =
      versions.map((w) => ({ w, n: fieldIssues(entry, w, versions, doiConfirmed).length })).sort((a, b) => a.n - b.n)[0]?.w ??
      best.w;
    const issues = fieldIssues(entry, match, versions, doiConfirmed);
    const venue = await venueIssue(net, entry, versions);
    if (venue) issues.push(venue);
    if (doiPointsElsewhere)
      issues.push({ field: 'doi', message: `The cited DOI belongs to a different work: "${doiRecord!.title}"` });
    if (doiDead) issues.push({ field: 'doi', message: `The cited DOI ${entry.doi} does not resolve` });
    return {
      status: issues.length ? 'mismatch' : 'verified',
      match,
      titleScore: best.s,
      issues,
      reason: issues.length
        ? 'The paper exists, but the citation details do not match the indexed record.'
        : 'Title, authors and year match an indexed record.',
    };
  }
  if (best && best.s >= THRESHOLDS.titleNear) {
    const issues: Issue[] = [{ field: 'title', message: `Closest real title: "${best.w.title}"` }, ...fieldIssues(entry, best.w)];
    return {
      status: 'mismatch',
      match: best.w,
      titleScore: best.s,
      issues,
      reason: 'A similar but not identical title exists. The citation may be garbled or partly invented.',
    };
  }
  const score = best?.s ?? 0;
  if (doiPointsElsewhere || doiDead) {
    return {
      status: 'likely_fabricated',
      match: doiRecord ?? undefined,
      titleScore: score,
      issues: [
        {
          field: 'doi',
          message: doiDead ? `The DOI ${entry.doi} does not resolve` : `The DOI resolves to "${doiRecord!.title}"`,
        },
      ],
      reason: 'No indexed work has this title, and its DOI is invalid or belongs to another paper.',
    };
  }
  if (failed.length) {
    return {
      status: 'unchecked',
      titleScore: score,
      issues: [],
      reason: `Could not finish the check: ${failed.join(', ')} did not answer. Try again later.`,
    };
  }
  if (NON_INDEXED_CUES.test(entry.raw) || !entry.title) {
    return {
      status: 'not_in_index',
      titleScore: score,
      issues: [],
      reason:
        'Not found in Crossref, OpenAlex or Semantic Scholar. Books, reports, web pages and non-English works are often missing, so check it by hand.',
    };
  }
  return {
    status: 'likely_fabricated',
    titleScore: score,
    issues: best ? [{ field: 'title', message: `Nearest indexed title (${Math.round(score * 100)}% similar): "${best.w.title}"` }] : [],
    reason: 'A journal or conference paper with this title is not in any index we searched.',
  };
}
