// Builds the tables in EVALUATION.md from the result files in eval/results/. Usage: node eval/report.ts
import fs from 'node:fs';

const R = (f: string) => JSON.parse(fs.readFileSync(new URL(`./results/${f}`, import.meta.url), 'utf8'));
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

/** Wilson score interval, 95%. */
function wilson(k: number, n: number): string {
  if (!n) return 'n/a';
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return `${pct(p)} (${k}/${n}; 95% CI ${pct(Math.max(0, c - h))}–${pct(Math.min(1, c + h))})`;
}

interface HRow { gold: string; type: string; status: string }
function hallmark(file: string) {
  const all = (R(file) as { rows: HRow[] }).rows;
  // Unchecked lookups and crashes are excluded from both rates (see eval/hallmark.ts).
  const rows = all.filter((r) => !['unchecked', 'error', 'parse_error'].includes(r.status));
  const pos = rows.filter((r) => r.gold === 'HALLUCINATED');
  const neg = rows.filter((r) => r.gold === 'VALID');
  const tp = pos.filter((r) => r.status !== 'verified').length;
  const fp = neg.filter((r) => r.status !== 'verified').length;
  const byType: Record<string, { n: number; caught: number }> = {};
  for (const r of pos) {
    byType[r.type] ??= { n: 0, caught: 0 };
    byType[r.type].n++;
    if (r.status !== 'verified') byType[r.type].caught++;
  }
  // Re-weight per-type detection by the type mix of the full HALLMARK test split.
  const split = fs
    .readFileSync(new URL('./data/hallmark-test_public.jsonl', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { label: string; hallucination_type?: string });
  const mix: Record<string, number> = {};
  for (const s of split) if (s.label === 'HALLUCINATED') mix[s.hallucination_type ?? 'unknown'] = (mix[s.hallucination_type ?? 'unknown'] ?? 0) + 1;
  let wsum = 0;
  let wdet = 0;
  for (const [t, c] of Object.entries(mix)) if (byType[t]) {
    wsum += c;
    wdet += c * (byType[t].caught / byType[t].n);
  }
  return { tp, fp, pos: pos.length, neg: neg.length, byType, weighted: wdet / wsum, notChecked: all.length - rows.length };
}

const lines: string[] = [];
const dev = hallmark('hallmark-dev_public.json');
const v1 = hallmark('hallmark-test_public-v1.json');
const v2 = hallmark('hallmark-test_public-unseen-v2.json');
lines.push('### Existence check on HALLMARK\n');
lines.push('| Run | Rules | Entries | Detection (hallucinated flagged) | False positives (valid flagged) | Detection re-weighted to the test-split type mix |');
lines.push('|---|---|---|---|---|---|');
lines.push(`| Development sample (rules tuned here) | final | ${dev.pos} + ${dev.neg} valid | ${wilson(dev.tp, dev.pos)} | ${wilson(dev.fp, dev.neg)} | ${pct(dev.weighted)} |`);
lines.push(`| Test sample A, measured once and frozen | v1 | ${v1.pos} + ${v1.neg} valid | ${wilson(v1.tp, v1.pos)} | ${wilson(v1.fp, v1.neg)} | ${pct(v1.weighted)} |`);
lines.push(`| Test sample B, unseen entries only | v2 (after the v1 failure analysis) | ${v2.pos} + ${v2.neg} valid | ${wilson(v2.tp, v2.pos)} | ${wilson(v2.fp, v2.neg)} | ${pct(v2.weighted)} |`);
const v3 = hallmark('hallmark-test_public-B-v3.json');
lines.push(`| Test sample B again (no longer unseen) | v3 (code-review robustness fixes) | ${v3.pos} + ${v3.neg} valid${v3.notChecked ? `, ${v3.notChecked} not checked` : ''} | ${wilson(v3.tp, v3.pos)} | ${wilson(v3.fp, v3.neg)} | ${pct(v3.weighted)} |`);
lines.push('\n<p>Table 1. Stratified samples: up to 8 (development) or 10 (test) hallucinated entries per type, so raw detection over-represents rare types; the last column re-weights per-type detection by the type frequencies of the full test split.</p>\n');

lines.push('| Hallucination type | Test A (v1) caught | Test B (v2) caught |');
lines.push('|---|---|---|');
for (const t of Object.keys(v1.byType).sort()) {
  const a = v1.byType[t];
  const b = v2.byType[t];
  lines.push(`| ${t} | ${a.caught}/${a.n} | ${b ? `${b.caught}/${b.n}` : '–'} |`);
}
lines.push('\n<p>Table 2. Detection by hallucination type.</p>\n');

for (const [name, file] of [
  ['SciFact dev (model and thresholds chosen here)', 'scifact-dev.json'],
  ['SciFact train, first 300 claims (held out)', 'scifact-train-300.json'],
] as const) {
  if (!fs.existsSync(new URL(`./results/${file}`, import.meta.url))) continue;
  const { summary } = R(file) as { summary: { confusion: Record<string, Record<string, number>>; msPerPair: number } };
  const cm = summary.confusion;
  const preds = ['supported', 'off_topic', 'contradicted', 'not_addressed'];
  const sum = (g: string) => Object.values(cm[g] ?? {}).reduce((a, b) => a + b, 0);
  const predicted = (p: string) => Object.keys(cm).reduce((a, g) => a + (cm[g]?.[p] ?? 0), 0);
  lines.push(`### Support check: ${name}\n`);
  lines.push(`| Gold \\ RealCite | ${preds.join(' | ')} | total |`);
  lines.push(`|---|${preds.map(() => '---').join('|')}|---|`);
  for (const g of ['SUPPORT', 'CONTRADICT', 'NOINFO', 'SWAPPED']) lines.push(`| ${g} | ${preds.map((p) => cm[g]?.[p] ?? 0).join(' | ')} | ${sum(g)} |`);
  const s = cm.SUPPORT?.supported ?? 0;
  const swapOk = sum('SWAPPED') - (cm.SWAPPED?.supported ?? 0);
  lines.push(`\n- "Supported" precision: ${wilson(s, predicted('supported'))}; recall: ${wilson(s, sum('SUPPORT'))}`);
  lines.push(`- Wrong paper (randomly swapped abstract) not accepted as support: ${wilson(swapOk, sum('SWAPPED'))}; flagged as off-topic: ${wilson(cm.SWAPPED?.off_topic ?? 0, sum('SWAPPED'))}`);
  lines.push(`- "Contradicted" precision: ${wilson(cm.CONTRADICT?.contradicted ?? 0, predicted('contradicted'))}`);
  lines.push(`- Node CPU time: ${summary.msPerPair} ms per claim–abstract pair\n`);
}

if (fs.existsSync(new URL('./results/model-compare.json', import.meta.url))) {
  const mc = R('model-compare.json') as { threshold: number; pairs: number; results: Record<string, { confusion: Record<string, Record<string, number>>; supportedPrecision: number }> };
  lines.push('### Model choice (NLI models compared on the same pairs)\n');
  lines.push(`SciFact dev, ${mc.pairs} claim–abstract pairs; best single abstract sentence; "supported" if max entailment ≥ ${mc.threshold} and ≥ max contradiction. Script: \`eval/model-compare.ts\`.\n`);
  lines.push('| Model | Supporting abstracts found | Precision of "supported" | Swapped (unrelated) abstracts labelled "contradiction" |');
  lines.push('|---|---|---|---|');
  for (const [id, r] of Object.entries(mc.results)) {
    const sup = r.confusion.SUPPORT;
    const total = Object.values(sup).reduce((a, b) => a + b, 0);
    lines.push(`| ${id} | ${wilson(sup.supported ?? 0, total)} | ${pct(r.supportedPrecision)} | ${(r.confusion.SWAPPED.contradiction ?? 0)}/300 |`);
  }
  lines.push('\n<p>Table 5. NLI model comparison used to choose the model</p>\n');
}

const pf = R('parse-formats.json') as { n: number; results: Record<string, { parsedEntries: number; titleCorrect: number; yearCorrect: number; firstAuthorCorrect: number }> };
lines.push('### Parser on the formats students paste (offline)\n');
lines.push(`${pf.n} real references (HALLMARK valid entries) rendered in each style and pasted as one list.\n`);
lines.push('| Style | Entries found | Title recovered | Year correct | First author correct |');
lines.push('|---|---|---|---|---|');
for (const [style, r] of Object.entries(pf.results)) lines.push(`| ${style} | ${r.parsedEntries}/${pf.n} | ${pct(r.titleCorrect)} | ${pct(r.yearCorrect)} | ${pct(r.firstAuthorCorrect)} |`);
lines.push('\n<p>Table 3. Parser field accuracy by citation style. Entries are paired with source records by title, so a single merged entry does not shift the rest.</p>\n');

const rep = R('repair-scifact.json') as { summary: { claims: number; withVerifiedReplacement: number } };
const review = fs.readFileSync(new URL('./results/repair-review.md', import.meta.url), 'utf8');
const supports = (review.match(/Manual check: Supports/g) ?? []).length;
const partly = (review.match(/Manual check: Partly/g) ?? []).length;
const nots = (review.match(/Manual check: Does not support/g) ?? []).length;
lines.push('### Repair step\n');
lines.push(`- Claims whose citation is treated as fabricated: ${rep.summary.claims} SciFact dev claims that have a supporting abstract.`);
lines.push(`- A verified replacement was found for ${wilson(rep.summary.withVerifiedReplacement, rep.summary.claims)}.`);
lines.push(`- Manual review of the top suggestion (builder read each evidence sentence): ${supports} support, ${partly} partly, ${nots} do not, i.e. ${wilson(supports, supports + partly + nots)} clearly supportive. Details: [eval/results/repair-review.md](eval/results/repair-review.md).\n`);

if (fs.existsSync(new URL('./results/repair-scifact-train.json', import.meta.url))) {
  const rt = R('repair-scifact-train.json') as { summary: { claims: number; withVerifiedReplacement: number } };
  const rv = fs.readFileSync(new URL('./results/repair-review-train.md', import.meta.url), 'utf8');
  const sp = (rv.match(/Manual check: Supports/g) ?? []).length;
  const pa = (rv.match(/Manual check: Partly/g) ?? []).length;
  const no = (rv.match(/Manual check: Does not support/g) ?? []).length;
  lines.push(`- Held out (first ${rt.summary.claims} SciFact train claims with a supporting abstract, threshold fixed beforehand): verified replacement for ${wilson(rt.summary.withVerifiedReplacement, rt.summary.claims)}; by hand ${sp} support, ${pa} partly, ${no} do not, i.e. ${wilson(sp, sp + pa + no)} clearly supportive. Details: [eval/results/repair-review-train.md](eval/results/repair-review-train.md).\n`);
}

const out = new URL('../EVALUATION.md', import.meta.url);
const doc = fs.readFileSync(out, 'utf8');
const start = '<!-- tables:start -->';
const end = '<!-- tables:end -->';
fs.writeFileSync(out, `${doc.slice(0, doc.indexOf(start) + start.length)}\n\n${lines.join('\n')}\n${doc.slice(doc.indexOf(end))}`);
console.log(lines.join('\n'));
