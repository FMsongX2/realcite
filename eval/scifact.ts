// Citation-support evaluation on SciFact dev through the app's own checkSupport().
// Data is downloaded, not redistributed: https://github.com/allenai/scifact
// Usage: node eval/scifact.ts [split=dev] [maxClaims=all]  (downloads to eval/data/scifact/ on first run)
// dev was used to choose the model and thresholds; the first train claims serve as a held-out check.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { loadModels } from '../src/core/hf-models.ts';
import type { Work } from '../src/core/lookup.ts';
import { checkSupport, type SupportStatus } from '../src/core/support.ts';

const dir = new URL('./data/scifact/', import.meta.url).pathname;
if (!fs.existsSync(`${dir}data/claims_dev.jsonl`)) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('curl', ['-sL', '-o', `${dir}data.tar.gz`, 'https://scifact.s3-us-west-2.amazonaws.com/release/latest/data.tar.gz']);
  execFileSync('tar', ['xzf', `${dir}data.tar.gz`, '-C', dir]);
}

interface Claim { id: number; claim: string; cited_doc_ids: number[]; evidence?: Record<string, { label: string }[]> }
interface Doc { doc_id: number; title: string; abstract: string[] }
const read = <T>(f: string): T[] => fs.readFileSync(`${dir}data/${f}`, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as T);
const corpus = new Map(read<Doc>('corpus.jsonl').map((d) => [d.doc_id, d]));
const [split = 'dev', maxClaims] = process.argv.slice(2);
const claims = read<Claim>(`claims_${split}.jsonl`).slice(0, maxClaims ? Number(maxClaims) : undefined);
const docIds = [...corpus.keys()];

// Gold: SUPPORT / CONTRADICT / NOINFO for cited abstracts, plus one randomly swapped abstract per claim (wrong paper).
let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pairs: { claimId: number; claim: string; doc: number; gold: string }[] = [];
for (const c of claims) {
  for (const d of c.cited_doc_ids) pairs.push({ claimId: c.id, claim: c.claim, doc: d, gold: c.evidence?.[String(d)]?.[0].label ?? 'NOINFO' });
  pairs.push({ claimId: c.id, claim: c.claim, doc: docIds[Math.floor(rand() * docIds.length)], gold: 'SWAPPED' });
}

const models = await loadModels({ device: 'cpu' });
const t0 = Date.now();
// Rows keep SciFact ids and labels only, so the results file does not redistribute SciFact text.
const rows: { claimId: number; doc: number; gold: string; pred: SupportStatus; score: number; relevance: number }[] = [];
for (const p of pairs) {
  const d = corpus.get(p.doc)!;
  const work: Work = { source: 'openalex', title: d.title, authors: [], url: '', abstract: d.abstract.join(' ') };
  const r = await checkSupport(models, p.claim, work);
  rows.push({ claimId: p.claimId, doc: p.doc, gold: p.gold, pred: r.status, score: Number(r.score.toFixed(3)), relevance: Number(r.relevance.toFixed(3)) });
  if (rows.length % 100 === 0) console.error(`${rows.length}/${pairs.length}`);
}
const ms = Date.now() - t0;

const cm: Record<string, Record<string, number>> = {};
for (const r of rows) {
  cm[r.gold] ??= {};
  cm[r.gold][r.pred] = (cm[r.gold][r.pred] ?? 0) + 1;
}
const count = (g: string, p: string) => cm[g]?.[p] ?? 0;
const predicted = (p: string) => Object.keys(cm).reduce((a, g) => a + count(g, p), 0);
const total = (g: string) => Object.values(cm[g] ?? {}).reduce((a, b) => a + b, 0);
const summary = {
  pairs: rows.length,
  confusion: cm,
  supportedPrecision: count('SUPPORT', 'supported') / predicted('supported'),
  supportedRecall: count('SUPPORT', 'supported') / total('SUPPORT'),
  wrongPaperFlagRate: 1 - count('SWAPPED', 'supported') / total('SWAPPED'),
  swappedOffTopicRate: count('SWAPPED', 'off_topic') / total('SWAPPED'),
  trueSupportFlaggedOffTopic: count('SUPPORT', 'off_topic') / total('SUPPORT'),
  contradictedPrecision: count('CONTRADICT', 'contradicted') / Math.max(1, predicted('contradicted')),
  contradictedRecall: count('CONTRADICT', 'contradicted') / total('CONTRADICT'),
  msPerPair: Math.round(ms / rows.length),
};
console.log(JSON.stringify(summary, null, 1));
fs.writeFileSync(new URL(`./results/scifact-${split}${maxClaims ? `-${maxClaims}` : ''}.json`, import.meta.url), JSON.stringify({ summary, rows }, null, 1));
