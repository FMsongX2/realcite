// Parser behaviour on the reference formats students actually paste. Run: node --test test/
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDocument, parseEntry, parseReferences, splitDocument } from '../src/core/parse.ts';

test('chatbot Markdown APA: title stops before the italic journal', () => {
  const e = parseEntry(
    '1. Diekelmann, S., & Born, J. (2010). The memory function of sleep. *Nature Reviews Neuroscience, 11*(2), 114–126. https://doi.org/10.1038/nrn2762',
    0,
  );
  assert.equal(e.title, 'The memory function of sleep');
  assert.equal(e.venue, 'Nature Reviews Neuroscience');
  assert.deepEqual(e.authors, ['Diekelmann', 'Born']);
  assert.equal(e.year, 2010);
  assert.equal(e.doi, '10.1038/nrn2762');
});

test('APA title containing a question mark keeps its subtitle', () => {
  const e = parseEntry('Smith, J. (2019). Does screen time harm sleep? Evidence from a cohort. Pediatrics, 144(2), 1-10.', 0);
  assert.equal(e.title, 'Does screen time harm sleep? Evidence from a cohort');
  assert.equal(e.venue, 'Pediatrics');
});

test('reference heading variants split body from list', () => {
  for (const heading of ['**References**', '### References', '6. References', 'VII. REFERENCES', 'Works Cited:', '참고문헌']) {
    const { body, refsText } = splitDocument(`Sleep helps memory (Walker & Stickgold, 2004).\n\n${heading}\nWalker, M. P., & Stickgold, R. (2004). Sleep-dependent learning and memory consolidation. Neuron, 44(1), 121-133.`);
    assert.match(body, /Sleep helps memory/, heading);
    assert.match(refsText, /^Walker/, heading);
  }
});

test('without a heading, a reference block after cited prose is still found', () => {
  const doc = parseDocument(
    'Sleep helps memory (Walker & Stickgold, 2004).\nWalker, M. P., & Stickgold, R. (2004). Sleep-dependent learning and memory consolidation. Neuron, 44(1), 121-133.',
  );
  assert.equal(doc.refs.length, 1);
  assert.equal(doc.sentences.length, 1);
});

test('one APA entry per line splits even with a blank line in the middle, organisations and particles included', () => {
  const refs = parseReferences(`Walker, M. P., & Stickgold, R. (2004). Sleep-dependent learning and memory consolidation. Neuron, 44(1), 121-133.
American Psychological Association. (2020). Publication manual of the American Psychological Association (7th ed.).

van Dongen, H. P., Maislin, G., Mullington, J. M., & Dinges, D. F. (2003). The cumulative cost of additional wakefulness. Sleep, 26(2), 117-126.
Hershner, S. D., & Chervin, R. D. (2014). Causes and consequences of sleepiness among college students. Nature and Science of Sleep, 6, 73-84.`);
  assert.equal(refs.length, 4);
  assert.equal(refs[2].authors[0], 'van Dongen');
});

test('numbered lists with 1) markers', () => {
  const refs = parseReferences('1) Diekelmann S, Born J. The memory function of sleep. Nat Rev Neurosci. 2010;11(2):114-26.\n2) Walker MP, Stickgold R. Sleep-dependent learning and memory consolidation. Neuron. 2004;44(1):121-33.');
  assert.equal(refs.length, 2);
});

test('Vancouver authors', () => {
  const e = parseEntry('Yoo SS, Hu PT, Gujar N, Jolesz FA, Walker MP. A deficit in the ability to form new human memories without sleep. Nat Neurosci. 2007;10(3):385-92.', 0);
  assert.deepEqual(e.authors, ['Yoo', 'Hu', 'Gujar', 'Jolesz', 'Walker']);
  assert.equal(e.title, 'A deficit in the ability to form new human memories without sleep');
  assert.equal(e.year, 2007);
});

test('MLA authors include the second author written First Last', () => {
  const e = parseEntry('Diekelmann, Susanne, and Jan Born. "The Memory Function of Sleep." Nature Reviews Neuroscience, vol. 11, no. 2, 2010, pp. 114-26.', 0);
  assert.deepEqual(e.authors, ['Diekelmann', 'Born']);
  assert.equal(e.title, 'The Memory Function of Sleep');
  assert.equal(e.year, 2010);
});

test('IEEE: arXiv id and page numbers are not read as the year', () => {
  const e = parseEntry('[1] T. Brown et al., "Language models are few-shot learners," arXiv:2005.14165, 2020.', 0);
  assert.equal(e.year, 2020);
  assert.equal(e.etAl, true);
  const p = parseEntry('[2] K. He, X. Zhang, S. Ren, and J. Sun, "Deep residual learning for image recognition," in Proc. CVPR, pp. 2001-2010, 2016.', 0);
  assert.equal(p.year, 2016);
  assert.deepEqual(p.authors, ['He', 'Zhang', 'Ren', 'Sun']);
});

test('a DOI wrapped across lines is re-joined', () => {
  const refs = parseReferences('Walker, M. P., & Stickgold, R. (2004). Sleep-dependent learning and memory consolidation. Neuron, 44(1), 121-133. https://doi.org/10.1016/j.neuron.\n2004.08.031');
  assert.equal(refs[0].doi, '10.1016/j.neuron.2004.08.031');
});

test('one-line BibTeX', () => {
  const refs = parseReferences('@article{d2010, title={The memory function of sleep}, author={Diekelmann, Susanne and Born, Jan}, journal={Nature Reviews Neuroscience}, year={2010}}');
  assert.equal(refs.length, 1);
  assert.deepEqual(refs[0].authors, ['Diekelmann', 'Born']);
});

test('in-text citations: year suffixes, narrative with pages, several years, IEEE ranges, MLA author-page', () => {
  const apa = parseDocument(`One (Smith, 2019b). Smith (2019a, p. 4) disagreed. Lee and Park (2018; 2020) noted it.

References
Smith, J., Doe, A., & Roe, B. (2019a). First paper on the topic here. Journal A, 1(1), 1-2.
Smith, J. (2019b). Second paper on the topic here. Journal B, 2(1), 3-4.
Lee, K., & Park, S. (2018). Third paper on the topic here. Journal C, 3(1), 5-6.
Lee, K., & Park, S. (2020). Fourth paper on the topic here. Journal D, 4(1), 7-8.`);
  assert.deepEqual(apa.sentences.map((s) => s.refIndexes), [[1], [0], [2, 3]]);
  const ieee = parseDocument(`Many methods exist [2]–[4].

References
[1] A. One, "Paper one title here," in Proc. X, 2020.
[2] B. Two, "Paper two title here," in Proc. X, 2020.
[3] C. Three, "Paper three title here," in Proc. X, 2020.
[4] D. Four, "Paper four title here," in Proc. X, 2020.`);
  assert.deepEqual(ieee.sentences[0].refIndexes, [1, 2, 3]);
  const mla = parseDocument(`Sleep consolidates memory (Diekelmann and Born 114).

Works Cited
Diekelmann, Susanne, and Jan Born. "The Memory Function of Sleep." Nature Reviews Neuroscience, vol. 11, no. 2, 2010, pp. 114-26.`);
  assert.deepEqual(mla.sentences[0].refIndexes, [0]);
});
