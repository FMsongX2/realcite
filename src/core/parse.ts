// Splits pasted text into body and reference list, extracts reference fields,
// and links in-text citations (numeric, author-year, MLA author-page) to reference entries.

import { familyKey } from './text.ts';

export interface RefEntry {
  index: number; // 0-based position in the reference list
  label?: string; // "[3]", "3." or a BibTeX key
  raw: string;
  doi?: string;
  arxiv?: string;
  title?: string;
  authors: string[]; // family names as written
  authorCount: number; // authors counted from separators, at least authors.length
  etAl: boolean; // the author list is explicitly truncated ("et al.", "and others")
  year?: number;
  yearSuffix?: string; // "a" in 2019a
  venue?: string;
}

export interface CitingSentence {
  text: string; // sentence with citation markers removed
  original: string;
  refIndexes: number[];
}

export interface ParsedDocument {
  body: string;
  refs: RefEntry[];
  sentences: CitingSentence[];
}

const HEADING =
  /^[ \t]*(?:#+[ \t]*)?(?:\*\*|__)?[ \t]*(?:(?:\d{1,2}|[IVXL]{1,5})\.?[ \t]+)?(references?|reference list|bibliography|works cited|literature cited|sources|참고[ \t]*문헌)[ \t]*:?[ \t]*(?:\*\*|__)?[ \t]*:?[ \t]*$/im;
const DOI = /\b(10\.\d{4,9}\/[^\s"<>]+)/i;
const ARXIV = /arxiv[:\s/]*(?:abs\/)?(\d{4}\.\d{4,5})(?:v\d+)?/i;
const ENTRY_START = /^\s*(\[\d+\]|\(\d{1,3}\)|\d{1,3}[.)](?=\s)|[-*•]\s)/;
const PARTICLE = '(?:van|von|de|der|den|da|del|di|du|la|le|dos|das|ter|ten)';
const NAME = `(?:${PARTICLE}\\s)?[\\p{Lu}][\\p{L}'’\\-]+(?:\\s(?:${PARTICLE}\\s)?[\\p{Lu}][\\p{L}'’\\-]{2,})?`;
const YEAR_PAREN = /\((\d{4})([a-z]?)(?:,[^)]*)?\)/;
const BROKEN_LINK_END = /(?:https?:\/\/|10\.\d{4,9}\/)\S*[./_-]$/;

export function cleanDoi(s: string): string {
  return s.replace(/[.,;)\]}>]+$/, '').toLowerCase();
}

/** Remove Markdown emphasis and link syntax that chatbots put around titles and journals. Keeps "_" inside URLs/DOIs. */
export function stripMarkdown(s: string): string {
  return s
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 $2')
    .replace(/\*+/g, '')
    .replace(/(^|[\s(])_+(?=\S)/g, '$1')
    .replace(/(?<=\S)_+(?=[\s,.;:)]|$)/gm, '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"');
}

function looksLikeReferenceStart(line: string): boolean {
  const t = line.replace(ENTRY_START, '').trim();
  const head = t.slice(0, 160);
  return /(?:\(\d{4}[a-z]?[,)]|\b(?:19|20)\d{2}\b)/.test(head) && /^[\p{L}"]/u.test(t) && !/^(the|a|an|this|these|in|however|we|our)\b/i.test(t);
}

const IN_TEXT_CITATION = /\([^()]*\b(?:19|20)\d{2}[a-z]?\)|\[\d+(?:\s*[,–-]\s*\d+)*\]/;

/**
 * Separate the body from the reference list. With a heading, split there. Without one, the reference list starts
 * at the first line after which every non-empty line looks like part of a reference, provided the text before it
 * contains in-text citations; otherwise the whole text is treated as a reference list.
 */
export function splitDocument(text: string): { body: string; refsText: string } {
  const clean = stripMarkdown(text);
  const m = HEADING.exec(clean);
  if (m) return { body: clean.slice(0, m.index).trim(), refsText: clean.slice(m.index + m[0].length).trim() };
  const lines = clean.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    if (!looksLikeReferenceStart(lines[i])) continue;
    const before = lines.slice(0, i).join('\n');
    if (!IN_TEXT_CITATION.test(before)) continue;
    // The candidate list must not contain more prose with in-text citations.
    const rest = lines.slice(i).filter((l) => l.trim());
    if (rest.every((l) => !/\([A-Z][^()]*,\s*(?:19|20)\d{2}\)/.test(l) || looksLikeReferenceStart(l)))
      return { body: before.trim(), refsText: lines.slice(i).join('\n').trim() };
  }
  return { body: '', refsText: clean.trim() };
}

/** Brace-balanced BibTeX entries, so one-line and indented entries both parse. */
function bibtexBlocks(text: string): { type: string; key: string; body: string; raw: string }[] {
  const out: { type: string; key: string; body: string; raw: string }[] = [];
  const re = /@(\w+)\s*\{\s*([^,\s]*)\s*,/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let depth = 1;
    let i = re.lastIndex;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') depth--;
    }
    out.push({ type: m[1], key: m[2], body: text.slice(re.lastIndex, i - 1), raw: text.slice(m.index, i) });
    re.lastIndex = i;
  }
  return out;
}

function parseBibtex(text: string): RefEntry[] {
  return bibtexBlocks(text).map((b, index) => {
    const fields: Record<string, string> = {};
    const fre = /(\w+)\s*=\s*(?:\{((?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\}|"([^"]*)"|(\d+))/g;
    for (let f = fre.exec(b.body); f; f = fre.exec(b.body)) fields[f[1].toLowerCase()] = (f[2] ?? f[3] ?? f[4] ?? '').trim();
    const parts = (fields.author ?? '').split(/\s+and\s+/).map((a) => a.trim()).filter(Boolean);
    const authors = parts
      .filter((a) => !/^others$/i.test(a))
      .map((a) => (a.includes(',') ? a.split(',')[0] : a.split(/\s+/).pop() ?? ''))
      .map((a) => a.replace(/[{}]/g, '').trim())
      .filter(Boolean);
    const y = /^(\d{4})([a-z]?)/.exec(fields.year ?? '');
    return {
      index,
      label: b.key,
      raw: b.raw,
      doi: fields.doi ? cleanDoi(fields.doi.replace(/^https?:\/\/(dx\.)?doi\.org\//, '')) : undefined,
      arxiv: (fields.eprint && /^\d{4}\.\d{4,5}/.test(fields.eprint) ? fields.eprint : ARXIV.exec(b.raw)?.[1]) || undefined,
      title: fields.title?.replace(/[{}]/g, ''),
      authors,
      authorCount: authors.length,
      etAl: parts.some((a) => /^others$/i.test(a)),
      year: y ? Number(y[1]) : undefined,
      yearSuffix: y?.[2] || undefined,
      venue: fields.booktitle ?? fields.journal,
    };
  });
}

/** One string per reference: numbered lists split at markers; otherwise a line starts a new entry when the
 * entry so far looks complete and the line looks like the start of a reference. Wrapped URLs/DOIs are re-joined. */
export function splitEntries(refsText: string): string[] {
  const lines = refsText.split(/\r?\n/).map((l) => l.trim());
  const numbered = lines.filter((l) => ENTRY_START.test(l)).length >= 2;
  const entries: string[] = [];
  let cur = '';
  const complete = (s: string) => /[.)\d]$|\S+\/\S+$/.test(s) && /(?:19|20)\d{2}/.test(s);
  for (const t of lines) {
    if (!t) {
      if (cur) entries.push(cur);
      cur = '';
      continue;
    }
    const starts = numbered
      ? ENTRY_START.test(t)
      : cur !== '' && complete(cur) && (looksLikeReferenceStart(t) || new RegExp(`^${NAME},\\s`, 'u').test(t));
    if (starts && cur) {
      entries.push(cur);
      cur = t;
    } else if (!cur) cur = t;
    else cur = BROKEN_LINK_END.test(cur) ? `${cur}${t}` : `${cur} ${t}`;
  }
  if (cur) entries.push(cur);
  return entries.filter((e) => e.replace(ENTRY_START, '').trim().length > 15);
}

const VANCOUVER_PART = /^(?:\p{Lu}[\p{L}'’-]+\s)*\p{Lu}[\p{L}'’-]+\s\p{Lu}{1,3}$/u;

/** Family names from the author part of a reference, for APA, MLA/Chicago, IEEE and Vancouver styles. */
export function extractAuthors(segment: string): { authors: string[]; count: number } {
  const seg = segment.replace(/\bet\s+al\.?/gi, '').replace(/\s+/g, ' ').trim().replace(/[.,;:\s]+$/, '');
  if (!seg) return { authors: [], count: 0 };
  // IEEE: "A. Vaswani, N. Shazeer, and N. Parmar"
  if (/^(?:[\p{Lu}]\.\s?-?){1,3}\s?[\p{Lu}]/u.test(seg)) {
    const authors = [...seg.matchAll(new RegExp(`(?:[\\p{Lu}]\\.\\s?-?){1,3}\\s?(${NAME})`, 'gu'))].map((m) => m[1]);
    return { authors, count: authors.length };
  }
  // Vancouver: "Yoo SS, Hu PT, Gujar N"
  const vparts = seg.split(/\s*,\s*/).filter(Boolean);
  if (vparts.length && vparts.every((p) => VANCOUVER_PART.test(p))) {
    const authors = vparts.map((p) => p.replace(/\s\p{Lu}{1,3}$/u, ''));
    return { authors, count: authors.length };
  }
  // APA: "Vaswani, A., Shazeer, N., & Parmar, N." / MLA first author "Diekelmann, Susanne"
  const apa = [
    ...seg.matchAll(new RegExp(`(${NAME}),\\s*(?:[\\p{Lu}][\\p{L}]*\\.?[\\s-]*){1,3}(?=,|&|\\.|$|\\s(?:and|&))`, 'gu')),
  ].map((m) => m[1]);
  const initialsStyle = /,\s*\p{Lu}\.\s*(?:\p{Lu}\.\s*)?(?:,|&|$)/u.test(seg);
  if (apa.length && !initialsStyle) {
    // MLA/Chicago: "Diekelmann, Susanne, and Jan Born" / "Last, First, First Last, and First Last"
    const firstEnd = seg.indexOf(',', seg.indexOf(',') + 1);
    const rest = firstEnd > 0 ? seg.slice(firstEnd + 1) : '';
    const more = rest
      .split(/\s*,\s*(?:and\s+)?|\s+and\s+|\s*&\s*/)
      .map((n) => n.trim())
      .filter((n) => /^\p{Lu}/u.test(n))
      .map((n) => n.split(/\s+/).pop() ?? '')
      .filter(Boolean);
    const authors = [apa[0], ...more];
    return { authors, count: authors.length };
  }
  if (apa.length) {
    // Organisations or names the pattern missed still count as authors, so "incomplete list" is not misreported.
    const separators = seg.split(/\s*(?:,\s*&|&|,\s*and|\band\b)\s*/).length;
    return { authors: apa, count: Math.max(apa.length, initialsStyle ? apa.length : separators) };
  }
  // Organisation as author: "American Psychological Association"
  return { authors: [], count: seg ? 1 : 0 };
}

/** Remove numbers that look like years but are not: DOIs, arXiv ids, URLs, page ranges, volume(issue). */
function withoutYearLookalikes(s: string): string {
  return s
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\b10\.\d{4,9}\/\S+/g, ' ')
    .replace(/arxiv[:\s/]*\S+/gi, ' ')
    .replace(/\b\d{4}\.\d{4,5}\b/g, ' ')
    .replace(/\bpp?\.\s*\d+\s*[–-]\s*\d+/gi, ' ')
    .replace(/\b\d+\s*[–-]\s*\d+\b(?=\s*[.,;]?\s*$|,)/g, ' ');
}

/** Best-effort field extraction from one free-text reference (APA, MLA, Chicago, IEEE, Vancouver). */
export function parseEntry(raw: string, index: number): RefEntry {
  const labelMatch = ENTRY_START.exec(raw);
  const text = stripMarkdown(raw.replace(ENTRY_START, '')).trim();
  const doiMatch = DOI.exec(text);
  const entry: RefEntry = {
    index,
    label: labelMatch?.[1].trim(),
    raw: text,
    doi: doiMatch ? cleanDoi(doiMatch[1]) : undefined,
    arxiv: ARXIV.exec(text)?.[1],
    authors: [],
    authorCount: 0,
    etAl: /\bet\s+al\b|\.\.\.|…|\band others\b/i.test(text.slice(0, 300)),
  };
  const quoted = /"([^"]{10,})"/.exec(text);
  const apaYear = YEAR_PAREN.exec(text);
  let authorPart = '';
  if (quoted) {
    // MLA, Chicago, IEEE: authors, "Title," venue...
    entry.title = quoted[1].replace(/[,.]$/, '');
    authorPart = text.slice(0, quoted.index);
    entry.venue = text
      .slice(quoted.index + quoted[0].length)
      .replace(/^[\s,.]+/, '')
      .replace(/^in\s+/i, '')
      .split(/,|\.\s/)[0]
      ?.trim();
  } else if (apaYear) {
    authorPart = text.slice(0, apaYear.index);
    const rest = text.slice(apaYear.index + apaYear[0].length).replace(/^[\s.]+/, '');
    // Journal tail: "Venue, 11(2), 114-126." Chapters and proceedings: "Title. In Proceedings ..."
    const tail = /([^.?!]+?),\s*\d+\s*(?:\([^)]*\))?,\s*(?:e?\d+[\s–-]*\d*|[A-Za-z]?\d+)\.?(?:\s+(?:https?:\/\/|doi:)\S+)?\s*$/.exec(rest);
    const inIdx = rest.search(/\.\s+In\s+/);
    if (tail && tail.index > 10) {
      entry.title = rest.slice(0, tail.index).replace(/[.\s]+$/, '').trim();
      entry.venue = tail[1].trim();
    } else if (inIdx > 10) {
      entry.title = rest.slice(0, inIdx).trim();
      entry.venue = rest.slice(inIdx).replace(/^\.\s+In\s+/, '').split(/[,(]/)[0]?.trim();
    } else {
      const t = /^(.+?[.?!])(?:\s+(?=["']?\p{Lu})|\s*$)/u.exec(rest);
      entry.title = (t?.[1] ?? rest).replace(/\.$/, '').trim();
      entry.venue = rest.slice(t?.[1].length ?? rest.length).trim().split(/[,.(]/)[0]?.trim();
    }
  } else {
    // Vancouver and other dot-separated styles: authors. Title. Venue. Year;...
    const segs = text.split(/\.\s+(?=[\p{Lu}\d"])/u);
    authorPart = segs[0] ?? '';
    const titleIdx = segs.length > 1 ? 1 : 0;
    entry.title = segs[titleIdx]?.replace(/\.$/, '').trim();
    entry.venue = segs[titleIdx + 1]?.split(/[,;(]/)[0]?.trim();
  }
  const a = extractAuthors(authorPart);
  entry.authors = a.authors;
  entry.authorCount = a.count;
  if (apaYear) {
    entry.year = Number(apaYear[1]);
    entry.yearSuffix = apaYear[2] || undefined;
  } else {
    const years = [...withoutYearLookalikes(text).matchAll(/\b(19[5-9]\d|20[0-4]\d)([a-z]?)\b/g)];
    const last = years[years.length - 1];
    if (last) {
      entry.year = Number(last[1]);
      entry.yearSuffix = last[2] || undefined;
    }
  }
  if (entry.title && entry.title.length < 8) entry.title = undefined;
  return entry;
}

export function parseReferences(refsText: string): RefEntry[] {
  if (/@\w+\s*\{/.test(refsText)) return parseBibtex(refsText);
  return splitEntries(refsText).map((e, i) => parseEntry(e, i));
}

function sentencesOf(body: string): string[] {
  const seg = new Intl.Segmenter('en', { granularity: 'sentence' });
  return Array.from(seg.segment(body.replace(/\s+/g, ' ')), (s) => s.segment.trim()).filter((s) => s.length > 0);
}

function expandNumbers(spec: string): number[] {
  const out: number[] = [];
  for (const part of spec.split(/[,;]/)) {
    const r = /(\d+)\s*[–-]\s*(\d+)/.exec(part);
    if (r) for (let n = +r[1]; n <= +r[2] && n - +r[1] < 50; n++) out.push(n);
    else if (/\d+/.test(part)) out.push(Number.parseInt(part.match(/\d+/)![0], 10));
  }
  return out;
}

/** Find sentences that cite references and link each to entry indexes. */
export function linkCitations(body: string, refs: RefEntry[]): CitingSentence[] {
  if (!body.trim() || !refs.length) return [];
  const numberedList = refs.some((r) => r.label && /^\[?\(?\d+[\].)]?$/.test(r.label));
  const byNumber = new Map<number, number>();
  refs.forEach((r, i) => {
    const n = r.label ? Number.parseInt(r.label.replace(/\D/g, ''), 10) : Number.NaN;
    byNumber.set(Number.isNaN(n) ? i + 1 : n, i);
  });
  const byAuthorYear = (family: string, year: number, suffix = ''): number | undefined => {
    const key = familyKey(family);
    const hits = refs.filter((r) => r.year === year && r.authors.some((a) => familyKey(a) === key));
    return (hits.find((r) => (r.yearSuffix ?? '') === suffix) ?? (suffix ? undefined : hits[0]))?.index;
  };
  const byAuthorOnly = (family: string): number | undefined => {
    const key = familyKey(family);
    const hits = refs.filter((r) => r.authors[0] && familyKey(r.authors[0]) === key);
    return hits.length === 1 ? hits[0].index : undefined;
  };
  const addNumbers = (spec: string, idx: Set<number>) => {
    for (const n of expandNumbers(spec)) {
      const i = byNumber.get(n);
      if (i !== undefined) idx.add(i);
    }
  };
  const out: CitingSentence[] = [];
  for (const s of sentencesOf(body)) {
    const idx = new Set<number>();
    let text = s;
    // Numeric: [3], [1, 4], [2-5], [2]–[5]
    for (const m of s.matchAll(/\[(\d+)\]\s*[–-]\s*\[(\d+)\]|\[(\d+(?:\s*[,–-]\s*\d+)*)\]/g)) {
      addNumbers(m[3] ?? `${m[1]}-${m[2]}`, idx);
      text = text.replace(m[0], '');
    }
    // Vancouver parentheses (2,3) when the list is numbered, but never (2019)
    if (numberedList)
      for (const m of s.matchAll(/\((\d{1,3}(?:\s*[,–-]\s*\d{1,3})*)\)/g)) {
        addNumbers(m[1], idx);
        text = text.replace(m[0], '');
      }
    // Parenthetical author-year: (Smith, 2019; Lee & Park, 2020a, p. 4)
    for (const m of s.matchAll(/\(([^()]*\b(?:19|20)\d{2}[a-z]?[^()]*)\)/g)) {
      let hit = false;
      for (const part of m[1].split(';')) {
        const a = new RegExp(`(${NAME})(?:\\s+et\\s+al\\.?|\\s*(?:&|and)\\s*${NAME})?,?\\s+((?:19|20)\\d{2})([a-z]?)`, 'u').exec(part);
        const i = a ? byAuthorYear(a[1], +a[2], a[3]) : undefined;
        if (i !== undefined) {
          idx.add(i);
          hit = true;
        }
      }
      if (hit) text = text.replace(m[0], '');
    }
    // Narrative: Smith et al. (2019), Smith (2019a, p. 4), Lee and Park (2018; 2020)
    for (const m of s.matchAll(new RegExp(`(${NAME})(?:\\s+et\\s+al\\.?|\\s+(?:and|&)\\s+${NAME})?\\s*\\(([^()]*\\b(?:19|20)\\d{2}[a-z]?[^()]*)\\)`, 'gu'))) {
      for (const y of m[2].matchAll(/\b((?:19|20)\d{2})([a-z]?)\b/g)) {
        const i = byAuthorYear(m[1], +y[1], y[2]);
        if (i !== undefined) idx.add(i);
      }
    }
    // MLA: (Diekelmann and Born 114), (Walker 12-14)
    for (const m of s.matchAll(new RegExp(`\\((${NAME})(?:\\s+et\\s+al\\.?|\\s+(?:and|&)\\s+${NAME})?\\s+\\d+(?:[–-]\\d+)?\\)`, 'gu'))) {
      const i = byAuthorOnly(m[1]);
      if (i !== undefined) {
        idx.add(i);
        text = text.replace(m[0], '');
      }
    }
    if (idx.size) out.push({ original: s, text: text.replace(/\s+([.,;])/g, '$1').replace(/\s+/g, ' ').trim(), refIndexes: [...idx] });
  }
  return out;
}

export function parseDocument(text: string): ParsedDocument {
  const { body, refsText } = splitDocument(text);
  const refs = parseReferences(refsText);
  return { body, refs, sentences: linkCitations(body, refs) };
}
