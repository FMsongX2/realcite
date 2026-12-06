// Orchestrates parse -> existence -> abstract -> support -> repair and reports progress through callbacks.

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

export interface SentenceReport {
  sentence: CitingSentence;
  checks: { refIndex: number; support: SupportResult | null }[]; // null: reference not found, nothing to compare
  needsRepair: boolean;
  repair?: RepairResult;
}

export interface Report {
  refs: RefReport[];
  sentences: SentenceReport[];
  bodyProvided: boolean;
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

export async function runPipeline(
  net: Net,
  models: Models,
  text: string,
  ev: PipelineEvents = {},
  opts: PipelineOptions = { repair: true, maxRepairs: 4 },
): Promise<Report> {
  ev.stage?.('parse');
  const doc = parseDocument(text);
  ev.stage?.('references', `${doc.refs.length} references`);
  const refs: RefReport[] = [];
  for (const entry of doc.refs) {
    const r = { entry, existence: await checkExistence(net, entry) };
    refs.push(r);
    ev.ref?.(r, refs.length, doc.refs.length);
  }

  // Abstracts: search hits from Crossref carry none, so resolve verified/mismatched works by DOI (free on OpenAlex).
  const fullWork = new Map<number, Work | null>();
  async function workFor(i: number): Promise<Work | null> {
    if (fullWork.has(i)) return fullWork.get(i)!;
    const m = refs[i].existence.match;
    const ok = refs[i].existence.status === 'verified' || refs[i].existence.status === 'mismatch';
    let w: Work | null = ok && m ? m : null;
    if (w && !w.abstract && w.doi) w = (await workByDoi(net, w.doi)) ?? w;
    if (w && !w.abstract) w = await withAbstract(net, w);
    fullWork.set(i, w);
    return w;
  }

  ev.stage?.('support', `${doc.sentences.length} citing sentences`);
  const sentences: SentenceReport[] = [];
  for (const sentence of doc.sentences) {
    const checks: SentenceReport['checks'] = [];
    for (const refIndex of sentence.refIndexes) {
      const w = await workFor(refIndex);
      checks.push({ refIndex, support: w ? await checkSupport(models, sentence.text, w) : null });
    }
    const anySupported = checks.some((c) => c.support?.status === 'supported');
    const needsRepair = !anySupported;
    const s: SentenceReport = { sentence, checks, needsRepair };
    sentences.push(s);
    ev.sentence?.(s, sentences.length, doc.sentences.length);
  }

  if (opts.repair) {
    const todo = sentences.filter((s) => s.needsRepair).slice(0, opts.maxRepairs);
    let n = 0;
    for (const s of todo) {
      ev.stage?.('repair', `${++n}/${todo.length}`);
      const exclude = s.checks.map((c) => refs[c.refIndex].existence.match?.doi).filter((d): d is string => !!d);
      s.repair = await findReplacements(net, models, s.sentence.text, exclude);
      ev.sentence?.(s, sentences.indexOf(s) + 1, sentences.length);
    }
  }
  ev.stage?.('done');
  return { refs, sentences, bodyProvided: doc.body.length > 0 };
}
