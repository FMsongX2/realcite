// Offline parser accuracy: render real references (HALLMARK valid entries) in the citation styles students paste,
// parse each style as one pasted list, and compare the recovered fields with the source record.
// Usage: node eval/parse-formats.ts [n=200]   (no network)
import fs from 'node:fs';
import { parseReferences } from '../src/core/parse.ts';
import { familyKey, titleSimilarity } from '../src/core/text.ts';

interface Row { label: string; bibtex_key: string; fields: Record<string, string> }
const n = Number(process.argv[2] ?? 200);
const rows = fs
  .readFileSync(new URL('./data/hallmark-test_public.jsonl', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as Row)
  .filter((r) => r.label === 'VALID' && r.fields.title && r.fields.author && r.fields.year)
  .slice(0, n);

interface Person { first: string; last: string }
const clean = (s: string) => s.replace(/[{}\\]/g, '').replace(/\s+/g, ' ').trim();
function people(author: string): Person[] {
  return author
    .split(/\s+and\s+/)
    .map(clean)
    .filter((a) => a && !/^others$/i.test(a))
    .map((a) => {
      if (a.includes(',')) {
        const [last, first = ''] = a.split(',').map((x) => x.trim());
        return { first, last };
      }
      const parts = a.split(' ');
      return { last: parts.pop() ?? '', first: parts.join(' ') };
    });
}
const initials = (first: string, sep: string) =>
  first
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((p) => `${p[0].toUpperCase()}${sep}`)
    .join(sep === '.' ? ' ' : '');

interface Rec { title: string; year: number; venue: string; authors: Person[] }
const recs: Rec[] = rows.map((r) => ({
  title: clean(r.fields.title).replace(/\.$/, ''),
  year: Number(r.fields.year),
  venue: clean(r.fields.booktitle ?? r.fields.journal ?? 'Proceedings'),
  authors: people(r.fields.author),
}));

const STYLES: Record<string, (r: Rec, i: number) => string> = {
  APA: (r) => {
    const a = r.authors.slice(0, 20).map((p) => `${p.last}, ${initials(p.first, '.')}`);
    const names = a.length > 1 ? `${a.slice(0, -1).join(', ')}, & ${a[a.length - 1]}` : a[0];
    return `${names} (${r.year}). ${r.title}. ${r.venue}.`;
  },
  'APA (chatbot Markdown)': (r, i) => {
    const a = r.authors.slice(0, 20).map((p) => `${p.last}, ${initials(p.first, '.')}`);
    const names = a.length > 1 ? `${a.slice(0, -1).join(', ')}, & ${a[a.length - 1]}` : a[0];
    return `${i + 1}. ${names} (${r.year}). ${r.title}. *${r.venue}*.`;
  },
  MLA: (r) => {
    const [f, ...rest] = r.authors;
    const lead = `${f.last}, ${f.first}`;
    const names = rest.length === 0 ? lead : rest.length === 1 ? `${lead}, and ${rest[0].first} ${rest[0].last}` : `${lead}, et al`;
    return `${names}. "${r.title}." ${r.venue}, ${r.year}.`;
  },
  IEEE: (r, i) => {
    const a = r.authors.map((p) => `${initials(p.first, '.')} ${p.last}`.trim());
    const names = a.length > 2 ? `${a.slice(0, -1).join(', ')}, and ${a[a.length - 1]}` : a.join(' and ');
    return `[${i + 1}] ${names}, "${r.title}," in ${r.venue}, ${r.year}.`;
  },
  Vancouver: (r, i) => {
    const a = r.authors.slice(0, 6).map((p) => `${p.last} ${initials(p.first, '')}`);
    return `${i + 1}. ${a.join(', ')}${r.authors.length > 6 ? ', et al' : ''}. ${r.title}. ${r.venue}. ${r.year}.`;
  },
};

const results: Record<string, unknown> = {};
for (const [style, render] of Object.entries(STYLES)) {
  const text = recs.map((r, i) => render(r, i)).join('\n');
  const parsed = parseReferences(text);
  // Pair each source record with the parsed entry whose title matches best, so one merge does not shift the rest.
  let title = 0;
  let year = 0;
  let first = 0;
  for (const r of recs) {
    let best = parsed[0];
    let bestSim = -1;
    for (const p of parsed) {
      const sim = p.title ? titleSimilarity(p.title, r.title) : 0;
      if (sim > bestSim) [best, bestSim] = [p, sim];
    }
    if (!best || bestSim < 0.95) continue;
    title++;
    if (best.year === r.year) year++;
    if (best.authors[0] && familyKey(best.authors[0]) === familyKey(r.authors[0].last)) first++;
  }
  results[style] = {
    entries: recs.length,
    parsedEntries: parsed.length,
    titleCorrect: title / recs.length,
    yearCorrect: year / recs.length, // among entries whose title was recovered
    firstAuthorCorrect: first / recs.length,
  };
}
console.log(JSON.stringify(results, null, 1));
fs.writeFileSync(new URL('./results/parse-formats.json', import.meta.url), JSON.stringify({ n: recs.length, results }, null, 1));
