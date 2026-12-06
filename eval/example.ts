// Runs the full pipeline on the bundled example and saves the report the "Try the example" button shows.
// Usage: node eval/example.ts
import fs from 'node:fs';
import { EXAMPLE_TEXT } from '../src/example.ts';
import { loadModels } from '../src/core/hf-models.ts';
import { Net } from '../src/core/net.ts';
import { runPipeline } from '../src/core/pipeline.ts';
import { fileStore } from './node-store.ts';

const store = fileStore(new URL('./.cache.json', import.meta.url).pathname);
const net = new Net(store);
const models = await loadModels({ device: 'cpu' });
const report = await runPipeline(net, models, EXAMPLE_TEXT, {
  stage: (n, d) => console.error(n, d ?? ''),
});
store.flush();
fs.writeFileSync(new URL('../src/example-report.json', import.meta.url), JSON.stringify(report, null, 1));
for (const r of report.refs) console.log(r.existence.status.padEnd(18), r.entry.title, '|', r.existence.issues.map((i) => i.message).join('; '));
for (const s of report.sentences)
  console.log(
    '\n>', s.sentence.text, '\n ', s.checks.map((c) => c.support?.status ?? 'missing').join(','),
    s.repair ? `\n  repair: ${s.repair.verified.map((v) => `${v.work.title} (${v.support.score.toFixed(2)})`).join(' | ') || 'none'}` : '',
  );
