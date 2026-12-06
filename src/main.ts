import './style.css';
import type { Work } from './core/lookup.ts';
import { browserStore, Net, RateLimitError, type NetStatus } from './core/net.ts';
import { runPipeline, type RefReport, type Report, type SentenceReport } from './core/pipeline.ts';
import type { Replacement } from './core/repair.ts';
import type { SupportResult } from './core/support.ts';
import type { ExistenceStatus } from './core/verdict.ts';
import { EXAMPLE_TEXT } from './example.ts';
import exampleReport from './example-report.json';
import { WorkerModels } from './model-client.ts';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T; // ids are defined in index.html
};

const input = $<HTMLTextAreaElement>('input');
const runBtn = $<HTMLButtonElement>('run');
const exampleBtn = $<HTMLButtonElement>('example');
const repairBox = $<HTMLInputElement>('repair');
const keyInput = $<HTMLInputElement>('oakey');
const statusEl = $('status');
const progressEl = $<HTMLProgressElement>('progress');
const budgetEl = $('budget');
const modelStatusEl = $('modelstatus');
const modelProgressEl = $<HTMLProgressElement>('modelprogress');
const resultsEl = $('results');
const summaryEl = $('summary');
const sentencesEl = $('sentences');
const refsEl = $('refs');
const copyBtn = $<HTMLButtonElement>('copy');
const copiedEl = $('copied');

const KEY_STORAGE = 'realcite:openalex-key';
keyInput.value = localStorage.getItem(KEY_STORAGE) ?? '';
keyInput.addEventListener('change', () => localStorage.setItem(KEY_STORAGE, keyInput.value.trim()));

function showBudget(s: NetStatus) {
  if (s.openalexRemaining === undefined) return;
  const searches = Math.floor(s.openalexRemaining / 10);
  budgetEl.textContent = `OpenAlex budget left today: about ${searches} searches (${s.requests} requests made, ${s.cacheHits} answered from cache).`;
}

const net = new Net(browserStore(), showBudget);
const models = new WorkerModels();
models.onProgress = ({ loaded, total }) => {
  if (!total) return;
  const done = loaded >= total;
  modelProgressEl.hidden = done;
  modelProgressEl.max = total;
  modelProgressEl.value = loaded;
  modelStatusEl.textContent = done
    ? 'Language models ready (cached in your browser for next time).'
    : `Downloading the language models (one time): ${Math.round(loaded / 1e6)} of ${Math.round(total / 1e6)} MB.`;
};

let lastReport: Report | null = null;
// Saved output of eval/example.ts (same pipeline); JSON imports are typed structurally, so assert the shape once here.
const savedExample: Report = exampleReport as unknown as Report;

function setStatus(text: string) {
  statusEl.textContent = text;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

const EXISTENCE: Record<ExistenceStatus, { icon: string; label: string; cls: string }> = {
  verified: { icon: '✓', label: 'Verified', cls: 'ok' },
  mismatch: { icon: '!', label: 'Real paper, wrong details', cls: 'warn' },
  not_in_index: { icon: '?', label: 'Not in the indexes', cls: 'unknown' },
  likely_fabricated: { icon: '✗', label: 'Likely fabricated', cls: 'bad' },
};

const SUPPORT: Record<SupportResult['status'] | 'missing', { icon: string; label: string; cls: string }> = {
  supported: { icon: '✓', label: 'Abstract supports this sentence', cls: 'ok' },
  off_topic: { icon: '✗', label: 'Cited paper is about something else', cls: 'bad' },
  contradicted: { icon: '✗', label: 'Abstract seems to contradict this sentence', cls: 'bad' },
  not_addressed: { icon: '–', label: 'Abstract does not clearly back this (check the full paper)', cls: 'warn' },
  no_abstract: { icon: '?', label: 'No abstract available to check', cls: 'unknown' },
  missing: { icon: '✗', label: 'Cited source could not be found', cls: 'bad' },
};

function badge(meta: { icon: string; label: string; cls: string }): string {
  return `<span class="badge ${meta.cls}"><span aria-hidden="true">${meta.icon}</span> ${esc(meta.label)}</span>`;
}

function apa(w: Work): string {
  const names = w.authors.slice(0, 3).join(', ') + (w.authors.length > 3 ? ', et al.' : '');
  return `${names}${names ? ' ' : ''}(${w.year ?? 'n.d.'}). ${w.title}.${w.venue ? ` ${w.venue}.` : ''}${w.doi ? ` https://doi.org/${w.doi}` : ''}`;
}

function workLine(w: Work): string {
  return `<a href="${esc(w.url)}" target="_blank" rel="noopener">${esc(w.title)}</a> <span class="small">${esc(
    [w.authors.slice(0, 3).join(', ') + (w.authors.length > 3 ? ' et al.' : ''), w.year, w.venue].filter(Boolean).join(' · '),
  )}</span>`;
}

function refLabel(r: RefReport): string {
  return r.entry.label && /^\[?\d+\]?\.?$/.test(r.entry.label) ? r.entry.label.replace(/\.$/, '') : `#${r.entry.index + 1}`;
}

function renderReplacement(rep: Replacement, verified: boolean): string {
  return `<li>${workLine(rep.work)}
    <div class="evidence">${verified ? badge(SUPPORT.supported) + ` <span class="small">${Math.round(rep.support.score * 100)}% entailment</span>` : badge({ icon: '~', label: 'Related, not verified', cls: 'unknown' })}
    ${rep.support.evidence ? `<blockquote>${esc(rep.support.evidence)}</blockquote>` : ''}</div></li>`;
}

function renderSentence(s: SentenceReport, report: Report): string {
  const checks = s.checks
    .map((c) => {
      const r = report.refs[c.refIndex];
      const meta = c.support ? SUPPORT[c.support.status] : SUPPORT.missing;
      return `<li><span class="small">Cites ${esc(refLabel(r))}</span> ${badge(meta)}
        ${c.support?.evidence && c.support.status !== 'no_abstract' ? `<blockquote>${esc(c.support.evidence)}<footer class="small">Closest sentence in the abstract${c.support.abstractSource ? ` (via ${esc(c.support.abstractSource)})` : ''}</footer></blockquote>` : ''}</li>`;
    })
    .join('');
  let repair = '';
  if (s.repair) {
    const { verified, related } = s.repair;
    repair = verified.length
      ? `<div class="repair"><h4>Real papers that support this sentence</h4><ul>${verified.slice(0, 3).map((v) => renderReplacement(v, true)).join('')}</ul></div>`
      : `<div class="repair none"><h4>No verified replacement found</h4><p class="small">Searched OpenAlex for “${esc(s.repair.query)}”. ${related.length ? 'Closest leads (not verified):' : 'Consider rewording the claim or removing it.'}</p>${related.length ? `<ul>${related.map((v) => renderReplacement(v, false)).join('')}</ul>` : ''}</div>`;
  } else if (s.needsRepair) repair = '<p class="small">Turn on “Suggest real replacements” to search for a supporting paper.</p>';
  const note = s.checks.some((c) => c.support?.status === 'not_addressed')
    ? '<p class="small note">Judged from the abstract only. “Does not clearly back” means the abstract is silent, not that the paper disagrees.</p>'
    : '';
  return `<article class="card ${s.needsRepair ? 'flag' : ''}"><p class="claim">${esc(s.sentence.original)}</p><ul class="checks">${checks}</ul>${note}${repair}</article>`;
}

function renderRef(r: RefReport): string {
  const e = r.existence;
  const meta = EXISTENCE[e.status];
  const issues = e.issues.length ? `<ul class="issues">${e.issues.map((i) => `<li>${esc(i.message)}</li>`).join('')}</ul>` : '';
  const match = e.match && e.status !== 'likely_fabricated' ? `<p class="small">Indexed record: ${workLine(e.match)}</p>` : '';
  return `<li class="card ref"><div class="ref-head">${badge(meta)} <span class="small">${esc(refLabel(r))}</span></div>
    <p class="raw">${esc(r.entry.raw)}</p>${issues}${match}<p class="small reason">${esc(e.reason)}</p></li>`;
}

function render(report: Report) {
  lastReport = report;
  resultsEl.hidden = false;
  const counts: Record<ExistenceStatus, number> = { verified: 0, mismatch: 0, not_in_index: 0, likely_fabricated: 0 };
  for (const r of report.refs) counts[r.existence.status]++;
  const unsupported = report.sentences.filter((s) => s.needsRepair).length;
  const fixed = report.sentences.filter((s) => s.repair?.verified.length).length;
  summaryEl.innerHTML = `<ul>
    ${(Object.keys(counts) as ExistenceStatus[]).map((k) => `<li>${badge(EXISTENCE[k])} <strong>${counts[k]}</strong></li>`).join('')}
  </ul>
  <p>${report.bodyProvided ? `${report.sentences.length} citing sentences checked. ${unsupported} not backed by their cited source${report.sentences.some((s) => s.repair) ? `; real supporting papers found for ${fixed}` : ''}.` : 'Paste the text around the references too, and RealCite will check whether each cited source supports its sentence.'}</p>`;
  sentencesEl.innerHTML = report.sentences.length
    ? report.sentences.map((s) => renderSentence(s, report)).join('')
    : '<p class="small">No in-text citations were linked to the reference list.</p>';
  refsEl.innerHTML = report.refs.map(renderRef).join('');
}

function correctedList(report: Report): string {
  return report.refs
    .map((r) => {
      const e = r.existence;
      if ((e.status === 'verified' || e.status === 'mismatch') && e.match) return apa(e.match);
      const fix = report.sentences
        .filter((s) => s.sentence.refIndexes.includes(r.entry.index))
        .flatMap((s) => s.repair?.verified ?? [])[0];
      if (fix) return `${apa(fix.work)} [replaces a reference that could not be found: ${r.entry.raw}]`;
      return `[CHECK BY HAND] ${r.entry.raw}`;
    })
    .join('\n');
}

copyBtn.addEventListener('click', async () => {
  if (!lastReport) return;
  await navigator.clipboard.writeText(correctedList(lastReport));
  copiedEl.textContent = 'Copied.';
  setTimeout(() => (copiedEl.textContent = ''), 3000);
});

exampleBtn.addEventListener('click', () => {
  input.value = EXAMPLE_TEXT;
  render(savedExample);
  setStatus('Showing a saved run of the example. Press “Check citations” to run it live in your browser.');
  resultsEl.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
});

runBtn.addEventListener('click', async () => {
  const text = input.value.trim();
  if (!text) {
    setStatus('Paste some text with a reference list first, or press “Try the example”.');
    input.focus();
    return;
  }
  net.openalexKey = keyInput.value.trim() || undefined;
  runBtn.disabled = true;
  exampleBtn.disabled = true;
  sentencesEl.innerHTML = '';
  refsEl.innerHTML = '';
  summaryEl.innerHTML = '';
  // Start the one-time model download now; reference lookups below do not need it.
  models.load().catch(() => {});
  try {
    const report = await runPipeline(
      net,
      models,
      text,
      {
        stage(name, detail) {
          const msg: Record<string, string> = {
            parse: 'Reading the reference list…',
            references: `Looking up ${detail} in Crossref, OpenAlex and Semantic Scholar…`,
            support: `Checking ${detail} against the cited abstracts…`,
            repair: `Searching for real supporting papers (${detail})…`,
            done: 'Done.',
          };
          setStatus(msg[name]);
          if (name !== 'support' && name !== 'repair') progressEl.hidden = true;
        },
        ref(r, done, total) {
          resultsEl.hidden = false;
          refsEl.insertAdjacentHTML('beforeend', renderRef(r));
          progressEl.hidden = false;
          progressEl.max = total;
          progressEl.value = done;
        },
      },
      { repair: repairBox.checked, maxRepairs: 5 },
    );
    progressEl.hidden = true;
    render(report);
    if (!report.refs.length) setStatus('No references found. Add a “References” heading above the list, or paste only the list.');
    else setStatus(`Done: ${report.refs.length} references and ${report.sentences.length} citing sentences checked.`);
  } catch (err) {
    progressEl.hidden = true;
    setStatus(
      err instanceof RateLimitError
        ? `${err.message}. Results so far are shown. Try again later, add an OpenAlex key in settings, or use the example.`
        : `Something went wrong: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    runBtn.disabled = false;
    exampleBtn.disabled = false;
  }
});
