// Does the cited paper's abstract support the citing sentence? NLI over abstract sentences.

import type { Models, NliScore } from './models.ts';
import { cosine } from './models.ts';
import type { Work } from './lookup.ts';

export type SupportStatus = 'supported' | 'off_topic' | 'contradicted' | 'not_addressed' | 'no_abstract';

export interface SupportResult {
  status: SupportStatus;
  evidence?: string; // best abstract sentence (or window)
  score: number; // probability backing the status
  relevance: number; // embedding cosine between claim and abstract
  abstractSource?: string;
}

/**
 * Decision thresholds chosen on SciFact dev with DeBERTa-v3-base-mnli-fever-anli and all-MiniLM-L6-v2 (EVALUATION.md):
 * entailment favours precision of "supported"; contradiction needs topical relevance because the NLI model
 * often reads "not mentioned" as contradiction; a very low relevance means the cited paper is about something else.
 */
export const SUPPORT_THRESHOLDS = {
  entail: 0.7,
  contradict: 0.9,
  contradictRelevance: 0.4,
  offTopic: 0.3,
};

export function abstractSentences(abstract: string): string[] {
  const seg = new Intl.Segmenter('en', { granularity: 'sentence' });
  return Array.from(seg.segment(abstract), (s) => s.segment.trim()).filter((s) => s.length > 20);
}

/** Single sentences plus adjacent pairs, so claims spanning two sentences can still be entailed. */
export function evidenceWindows(abstract: string): string[] {
  const s = abstractSentences(abstract);
  const out = [...s];
  for (let i = 0; i + 1 < s.length; i++) out.push(`${s[i]} ${s[i + 1]}`);
  return out;
}

export async function checkSupport(models: Models, claim: string, work: Work): Promise<SupportResult> {
  const r = await judge(models, claim, work);
  return { ...r, abstractSource: work.abstractSource };
}

async function judge(models: Models, claim: string, work: Work): Promise<SupportResult> {
  if (!work.abstract) return { status: 'no_abstract', score: 0, relevance: 0 };
  const windows = evidenceWindows(work.abstract);
  if (!windows.length) return { status: 'no_abstract', score: 0, relevance: 0 };
  const [scores, vecs] = await Promise.all([
    models.nli(windows.map((premise) => ({ premise, hypothesis: claim }))),
    models.embed([claim, `${work.title}. ${work.abstract}`]),
  ]);
  const relevance = cosine(vecs[0], vecs[1]);
  let bestE = 0;
  let bestC = 0;
  let eIdx = 0;
  let cIdx = 0;
  scores.forEach((s: NliScore, i) => {
    if (s.entailment > bestE) [bestE, eIdx] = [s.entailment, i];
    if (s.contradiction > bestC) [bestC, cIdx] = [s.contradiction, i];
  });
  const t = SUPPORT_THRESHOLDS;
  // Topic check first: a chance sentence-level entailment from an unrelated paper is not support.
  if (relevance < t.offTopic) return { status: 'off_topic', evidence: windows[eIdx], score: 1 - relevance, relevance };
  if (bestE >= t.entail && bestE >= bestC) return { status: 'supported', evidence: windows[eIdx], score: bestE, relevance };
  if (bestC >= t.contradict && relevance >= t.contradictRelevance)
    return { status: 'contradicted', evidence: windows[cIdx], score: bestC, relevance };
  return { status: 'not_addressed', evidence: windows[eIdx], score: 1 - Math.max(bestE, bestC), relevance };
}
