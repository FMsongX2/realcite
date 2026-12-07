// Existence-check evaluation on a stratified sample of the HALLMARK benchmark (MIT).
// Usage: node eval/hallmark.ts <hallmark.jsonl> <run-name> [perType=8] [valid=60] [exclude-results.json]
// The optional exclude file lists entries already used by an earlier run, so a re-measurement uses unseen entries only.
import fs from 'node:fs';
import { Net } from '../src/core/net.ts';
import { parseReferences } from '../src/core/parse.ts';
import { checkExistence } from '../src/core/verdict.ts';
import { fileStore } from './node-store.ts';

interface Row {
  bibtex_key: string;
  label: 'VALID' | 'HALLUCINATED';
  hallucination_type?: string | null;
  raw_bibtex?: string;
  fields: Record<string, string>;
}

const [file, split = 'dev_public', perTypeArg = '8', validArg = '60', excludeFile] = process.argv.slice(2);
const used = new Set<string>(
  excludeFile ? (JSON.parse(fs.readFileSync(excludeFile, 'utf8')) as { rows: { key: string }[] }).rows.map((r) => r.key) : [],
);
const rows: Row[] = fs
  .readFileSync(file, 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as Row)
  .filter((r) => !used.has(r.bibtex_key));

// Deterministic stratified sample: first N per hallucination type in a seeded shuffle.
let seed = 20261207;
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const shuffled = rows.map((r) => ({ r, k: rand() })).sort((a, b) => a.k - b.k).map((x) => x.r);
const take: Row[] = [];
const counts: Record<string, number> = {};
for (const r of shuffled) {
  const t = r.label === 'VALID' ? 'VALID' : (r.hallucination_type ?? 'unknown');
  const cap = t === 'VALID' ? Number(validArg) : Number(perTypeArg);
  if ((counts[t] ?? 0) < cap) {
    counts[t] = (counts[t] ?? 0) + 1;
    take.push(r);
  }
}

function toBibtex(r: Row): string {
  if (r.raw_bibtex) return r.raw_bibtex;
  const body = Object.entries(r.fields).map(([k, v]) => `  ${k} = {${v}}`).join(',\n');
  return `@article{${r.bibtex_key},\n${body}\n}`;
}

const store = fileStore(new URL('./.cache.json', import.meta.url).pathname);
const net = new Net(store);
const out: { key: string; gold: string; type: string; status: string; titleScore: number; issues: string[] }[] = [];
let i = 0;
for (const r of take) {
  const entry = parseReferences(toBibtex(r))[0];
  i++;
  if (!entry) {
    out.push({ key: r.bibtex_key, gold: r.label, type: r.hallucination_type ?? 'VALID', status: 'parse_error', titleScore: 0, issues: [] });
    continue;
  }
  try {
    const res = await checkExistence(net, entry);
    out.push({
      key: r.bibtex_key,
      gold: r.label,
      type: r.hallucination_type ?? 'VALID',
      status: res.status,
      titleScore: Number(res.titleScore.toFixed(3)),
      issues: res.issues.map((x) => `${x.field}: ${x.message}`),
    });
  } catch (e) {
    out.push({ key: r.bibtex_key, gold: r.label, type: r.hallucination_type ?? 'VALID', status: 'error', titleScore: 0, issues: [String(e)] });
  }
  if (i % 20 === 0) console.error(`${i}/${take.length}`);
}
store.flush();

// "Could not check" and crashes are neither detections nor false alarms: they leave the denominators and are counted.
const NOT_CHECKED = new Set(['unchecked', 'error', 'parse_error']);
const flagged = (s: string) => s !== 'verified';
const checked = out.filter((o) => !NOT_CHECKED.has(o.status));
const pos = checked.filter((o) => o.gold === 'HALLUCINATED');
const neg = checked.filter((o) => o.gold === 'VALID');
const tp = pos.filter((o) => flagged(o.status)).length;
const fp = neg.filter((o) => flagged(o.status)).length;
const byType: Record<string, Record<string, number>> = {};
for (const o of out) {
  byType[o.type] ??= {};
  byType[o.type][o.status] = (byType[o.type][o.status] ?? 0) + 1;
}
const summary = {
  split,
  n: out.length,
  notChecked: out.length - checked.length,
  hallucinated: pos.length,
  valid: neg.length,
  detectionRate: tp / pos.length,
  falsePositiveRate: fp / neg.length,
  precision: tp / Math.max(1, tp + fp),
  f1: (2 * tp) / Math.max(1, 2 * tp + fp + (pos.length - tp)),
  byType,
};
console.log(JSON.stringify(summary, null, 1));
fs.writeFileSync(new URL(`./results/hallmark-${split}.json`, import.meta.url), JSON.stringify({ summary, rows: out }, null, 1));
