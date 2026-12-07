// Model choice: three browser-ready NLI models on the same SciFact dev claim–abstract pairs.
// Definition (same for every model): score the claim against each single abstract sentence; take the maximum
// entailment and contradiction; "supported" if max entailment >= 0.7 and >= max contradiction, otherwise
// "contradiction" if max contradiction >= 0.7. Gold pairs: cited abstracts (SUPPORT/CONTRADICT/NOINFO) plus one
// randomly swapped abstract per claim. Usage: node eval/model-compare.ts   (needs eval/data/scifact from eval/scifact.ts)
import fs from 'node:fs';
import { AutoModelForSequenceClassification, AutoTokenizer } from '@huggingface/transformers';
import { toNliScore } from '../src/core/models.ts';
import { abstractSentences } from '../src/core/support.ts';

const MODELS = ['Xenova/nli-deberta-v3-xsmall', 'Xenova/nli-deberta-v3-small', 'Xenova/DeBERTa-v3-base-mnli-fever-anli'];
const T = 0.7;
const dir = new URL('./data/scifact/data/', import.meta.url).pathname;
interface Claim { id: number; claim: string; cited_doc_ids: number[]; evidence?: Record<string, { label: string }[]> }
interface Doc { doc_id: number; title: string; abstract: string[] }
const read = <X>(f: string): X[] => fs.readFileSync(dir + f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as X);
const corpus = new Map(read<Doc>('corpus.jsonl').map((d) => [d.doc_id, d]));
const docIds = [...corpus.keys()];
let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pairs: { doc: number; claim: string; gold: string }[] = [];
for (const c of read<Claim>('claims_dev.jsonl')) {
  for (const d of c.cited_doc_ids) pairs.push({ claim: c.claim, doc: d, gold: c.evidence?.[String(d)]?.[0].label ?? 'NOINFO' });
  pairs.push({ claim: c.claim, doc: docIds[Math.floor(rand() * docIds.length)], gold: 'SWAPPED' });
}

const results: Record<string, unknown> = {};
for (const id of MODELS) {
  const tok = await AutoTokenizer.from_pretrained(id);
  const model = await AutoModelForSequenceClassification.from_pretrained(id, { dtype: 'q8' });
  const config: object = model.config;
  const raw = 'id2label' in config && config.id2label && typeof config.id2label === 'object' ? config.id2label : {};
  const id2label: Record<string, string> = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(v)]));
  const cm: Record<string, Record<string, number>> = {};
  for (const p of pairs) {
    const d = corpus.get(p.doc)!;
    let ent = 0;
    let con = 0;
    for (const sentence of abstractSentences(d.abstract.join(' '))) {
      const inputs = tok(sentence, { text_pair: p.claim, truncation: true, max_length: 512 });
      const s = toNliScore((await model(inputs)).logits.data, id2label);
      ent = Math.max(ent, s.entailment);
      con = Math.max(con, s.contradiction);
    }
    const pred = ent >= T && ent >= con ? 'supported' : con >= T ? 'contradiction' : 'neither';
    cm[p.gold] ??= {};
    cm[p.gold][pred] = (cm[p.gold][pred] ?? 0) + 1;
  }
  const predictedSupported = Object.values(cm).reduce((a, r) => a + (r.supported ?? 0), 0);
  const supportTotal = Object.values(cm.SUPPORT).reduce((a, b) => a + b, 0);
  results[id] = {
    confusion: cm,
    supportedFound: `${cm.SUPPORT.supported ?? 0}/${supportTotal}`,
    supportedPrecision: (cm.SUPPORT.supported ?? 0) / predictedSupported,
    swappedCalledContradiction: `${cm.SWAPPED.contradiction ?? 0}/300`,
  };
  console.log(id, JSON.stringify(results[id]));
}
fs.writeFileSync(new URL('./results/model-compare.json', import.meta.url), JSON.stringify({ threshold: T, pairs: pairs.length, results }, null, 1));
