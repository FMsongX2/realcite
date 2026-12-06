// Repair step: for a sentence whose citation is fabricated, wrong or unsupported, search for real papers
// and keep only those whose abstract the NLI model says actually supports the sentence.

import { searchOpenAlex, type Work } from './lookup.ts';
import { cosine, type Models } from './models.ts';
import type { Net } from './net.ts';
import { checkSupport, type SupportResult } from './support.ts';
import { contentWords } from './text.ts';

export interface Replacement {
  work: Work;
  support: SupportResult;
}

export interface RepairResult {
  query: string;
  verified: Replacement[]; // NLI says the abstract supports the sentence
  related: Replacement[]; // topically close but not verified; shown as leads only
}

/** Turn a sentence into a compact keyword query (OpenAlex search is lexical). */
export function claimQuery(claim: string): string {
  const seen = new Set<string>();
  const words = contentWords(claim).filter((w) => w.length > 2 && !/^\d+$/.test(w));
  const out: string[] = [];
  for (const w of words) {
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out.slice(0, 10).join(' ');
}

export async function findReplacements(
  net: Net,
  models: Models,
  claim: string,
  excludeDois: string[] = [],
  maxVerify = 6,
): Promise<RepairResult> {
  const query = claimQuery(claim);
  const works = (await searchOpenAlex(net, query, 20)).filter((w) => w.abstract && !(w.doi && excludeDois.includes(w.doi)));
  if (!works.length) return { query, verified: [], related: [] };
  const vecs = await models.embed([claim, ...works.map((w) => `${w.title}. ${w.abstract}`)]);
  const ranked = works
    .map((w, i) => ({ w, sim: cosine(vecs[0], vecs[i + 1]) }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, maxVerify);
  const checked: Replacement[] = [];
  for (const { w } of ranked) checked.push({ work: w, support: await checkSupport(models, claim, w) });
  const verified = checked
    .filter((c) => c.support.status === 'supported')
    .sort((a, b) => b.support.score - a.support.score);
  const related = checked
    .filter((c) => c.support.status !== 'supported' && c.support.status !== 'contradicted')
    .sort((a, b) => b.support.relevance - a.support.relevance)
    .slice(0, 2);
  return { query, verified, related };
}
