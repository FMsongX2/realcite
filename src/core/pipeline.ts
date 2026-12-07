// Orchestrates parse -> existence -> abstract -> support -> repair and reports progress through callbacks.
// One failing reference or sentence never stops the run; it is reported and the rest continues.

import { withAbstract, workByDoi, type Work } from './lookup.ts';
import type { Models } from './models.ts';
import type { Net } from './net.ts';
import { parseDocument, type CitingSentence, type RefEntry } from './parse.ts';
import { findReplacements, type RepairResult } from './repair.ts';
import { checkSupport, type SupportResult } from './support.ts';
import { checkExistence, type ExistenceResult } from './verdict.ts';

export interface RefReport {
  entry: RefEntry;
  existence: ExistenceResult;
}

/**
 * Per cited reference: the support verdict, or why there is none.
 * `missing`: the reference looks fabricated; `unindexed`: not in the indexes (books etc.) or not checked;
 * `error`: the check failed.
 */
export interface SentenceCheck {
  refIndex: number;
  support: SupportResult | null;
  reason?: 'missing' | 'unindexed' | 'error';
}

export interface SentenceReport {
  sentence: CitingSentence;
  checks: SentenceCheck[];
  needsRepair: boolean;
  repair?: RepairResult;
  repairError?: string;
}

export interface Report {
  refs: RefReport[];
  sentences: SentenceReport[];
  bodyProvided: boolean;
  failures: string[];
}

export interface PipelineEvents {
  stage?(name: 'parse' | 'references' | 'support' | 'repair' | 'done', detail?: string): void;
  ref?(r: RefReport, done: number, total: number): void;
  sentence?(s: SentenceReport, done: number, total: number): void;
}

export interface PipelineOptions {
  repair: boolean;
  maxRepairs: number;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Lower is more urgent: fabricated citations first, then wrong-paper and contradicted, then silent abstracts. */
function repairPriority(s: SentenceReport): number {
  if (s.checks.some((c) => c.reason === 'missing')) return 0;
  if (s.checks.some((c) => c.support?.status === 'off_topic' || c.support?.status === 'contradicted')) return 1;
  return 2;
}

export async function runPipeline(
  net: Net,
  models: Models,
  text: string,
  ev: PipelineEvents = {},
  opts: PipelineOptions = { repair: true, maxRepairs: 4 },
  out: Report = { refs: [], sentences: [], bodyProvided: false, failures: [] },
): Promise<Report> {
  ev.stage?.('parse');
  const doc = parseDocument(text);
  out.bodyProvided = doc.body.length > 0;
  ev.stage?.('references', `${doc.refs.length} references`);
  for (const entry of doc.refs) {
    let existence: ExistenceResult;
    try {
      existence = await checkExistence(net, entry);
    } catch (err) {
      existence = { status: 'unchecked', titleScore: 0, issues: [], reason: `Could not check this reference: ${message(err)}` };
      out.failures.push(`reference ${entry.index + 1}: ${message(err)}`);
    }
    const r = { entry, existence };
    out.refs.push(r);
    ev.ref?.(r, out.refs.length, doc.refs.length);
  }

  // Abstracts: search hits from Crossref carry none, so resolve found works by DOI (free on OpenAlex), then fall back.
  const fullWork = new Map<number, Work | null>();
  async function workFor(i: number): Promise<Work | null> {
    if (fullWork.has(i)) return fullWork.get(i)!;
    const e = out.refs[i].existence;
    let w: Work | null = (e.status === 'verified' || e.status === 'mismatch') && e.match ? e.match : null;
    if (w && !w.abstract && w.doi) w = (await workByDoi(net, w.doi).catch(() => null)) ?? w;
    if (w && !w.abstract) w = await withAbstract(net, w);
    fullWork.set(i, w);
    return w;
  }

  ev.stage?.('support', `${doc.sentences.length} citing sentences`);
  for (const sentence of doc.sentences) {
    const checks: SentenceCheck[] = [];
    for (const refIndex of sentence.refIndexes) {
      const status = out.refs[refIndex].existence.status;
      if (status === 'likely_fabricated') {
        checks.push({ refIndex, support: null, reason: 'missing' });
        continue;
      }
      if (status === 'not_in_index' || status === 'unchecked') {
        checks.push({ refIndex, support: null, reason: 'unindexed' });
        continue;
      }
      try {
        const w = await workFor(refIndex);
        checks.push(w ? { refIndex, support: await checkSupport(models, sentence.text, w) } : { refIndex, support: null, reason: 'unindexed' });
      } catch (err) {
        checks.push({ refIndex, support: null, reason: 'error' });
        out.failures.push(`sentence "${sentence.text.slice(0, 40)}…": ${message(err)}`);
      }
    }
    // Repair when a cited source is fabricated or every checkable source fails to back the sentence.
    // Books and sources without an abstract cannot be judged, so they do not count against the sentence.
    const judged = checks.filter((c) => c.support && c.support.status !== 'no_abstract');
    const needsRepair =
      checks.some((c) => c.reason === 'missing') ||
      (judged.length > 0 && !judged.some((c) => c.support!.status === 'supported') && judged.length === checks.length);
    const s: SentenceReport = { sentence, checks, needsRepair };
    out.sentences.push(s);
    ev.sentence?.(s, out.sentences.length, doc.sentences.length);
  }

  if (opts.repair) {
    const todo = out.sentences
      .filter((s) => s.needsRepair)
      .sort((a, b) => repairPriority(a) - repairPriority(b))
      .slice(0, opts.maxRepairs);
    let n = 0;
    for (const s of todo) {
      ev.stage?.('repair', `${++n}/${todo.length}`);
      const exclude = s.checks.map((c) => out.refs[c.refIndex].existence.match?.doi).filter((d): d is string => !!d);
      try {
        s.repair = await findReplacements(net, models, s.sentence.text, exclude);
      } catch (err) {
        s.repairError = message(err);
        out.failures.push(`replacement search: ${message(err)}`);
      }
      ev.sentence?.(s, out.sentences.indexOf(s) + 1, out.sentences.length);
    }
  }
  ev.stage?.('done');
  return out;
}
