// Repair-step evaluation: treat SciFact dev claims that have a supporting abstract as sentences whose
// citation was fabricated, and measure how often the repair step finds a real paper it verifies as support.
// Each suggestion is written out with its evidence sentence for manual review (eval/results/repair-review.md).
// Usage: node eval/repair.ts [n=30] [split=dev]   (needs eval/data/scifact from eval/scifact.ts; ~10 OpenAlex credits per claim)
// dev was used to choose the 0.9 threshold; train claims are a held-out check.
import fs from 'node:fs';
import { loadModels } from '../src/core/hf-models.ts';
import { Net } from '../src/core/net.ts';
import { findReplacements } from '../src/core/repair.ts';
import { fileStore } from './node-store.ts';

const n = Number(process.argv[2] ?? 30);
const split = process.argv[3] ?? 'dev';
const suffix = split === 'dev' ? '' : `-${split}`;
const dir = new URL('./data/scifact/data/', import.meta.url).pathname;
interface Claim { id: number; claim: string; evidence?: Record<string, { label: string }[]> }
const claims = fs
  .readFileSync(`${dir}claims_${split}.jsonl`, 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as Claim)
  .filter((c) => Object.values(c.evidence ?? {}).some((e) => e[0]?.label === 'SUPPORT'))
  .slice(0, n);

const store = fileStore(new URL('./.cache.json', import.meta.url).pathname);
const net = new Net(store);
const models = await loadModels({ device: 'cpu' });
const rows: { claim: string; query: string; verified: { title: string; doi?: string; score: number; evidence?: string }[] }[] = [];
for (const c of claims) {
  const r = await findReplacements(net, models, c.claim);
  rows.push({
    claim: c.claim,
    query: r.query,
    verified: r.verified.map((v) => ({ title: v.work.title, doi: v.work.doi, score: Number(v.support.score.toFixed(3)), evidence: v.support.evidence })),
  });
  console.error(`${rows.length}/${claims.length} ${r.verified.length} verified`);
}
store.flush();
const found = rows.filter((r) => r.verified.length).length;
const summary = { claims: rows.length, withVerifiedReplacement: found, rate: found / rows.length, openalexRemaining: net.status.openalexRemaining };
console.log(JSON.stringify(summary, null, 1));
fs.writeFileSync(new URL(`./results/repair-scifact${suffix}.json`, import.meta.url), JSON.stringify({ summary, rows }, null, 1));
const md = rows
  .filter((r) => r.verified.length)
  .map((r, i) => `### ${i + 1}. ${r.claim}\n\n- Top suggestion: ${r.verified[0].title}${r.verified[0].doi ? ` (https://doi.org/${r.verified[0].doi})` : ''}\n- Entailment: ${r.verified[0].score}\n- Evidence: ${r.verified[0].evidence}\n- Manual check: \n`)
  .join('\n');
fs.writeFileSync(new URL(`./results/repair-review${suffix}.md`, import.meta.url), `# Repair suggestions for manual review\n\n${md}`);
