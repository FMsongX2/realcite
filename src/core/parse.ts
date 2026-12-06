// Splits pasted text into body and reference list, extracts reference fields,
// and links in-text citations (numeric or author-year) to reference entries.

import { familyKey } from './text.ts';

export interface RefEntry {
  index: number; // 0-based position in the reference list
  label?: string; // "[3]" or "3." marker if present
  raw: string;
  doi?: string;
  arxiv?: string;
  title?: string;
  authors: string[]; // family names as written
  etAl: boolean; // the author list is explicitly truncated ("et al.", "and others")
  year?: number;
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

const HEADING = /^\s*(?:#+\s*)?(references|reference list|bibliography|works cited|literature cited|sources)\s*:?\s*$/im;
const DOI = /\b(10\.\d{4,9}\/[^\s"<>]+)/i;
const ARXIV = /arxiv[:\s/]*(?:abs\/)?(\d{4}\.\d{4,5})(?:v\d+)?/i;
const ENTRY_START = /^\s*(\[\d+\]|\d{1,3}\.(?=\s)|[-*•]\s)/;
const NAME = "[\\p{Lu}][\\p{L}'’\\-]+(?:\\s(?:van|von|de|der|da|del|di|la|le)?\\s?[\\p{Lu}][\\p{L}'’\\-]+)?";

export function cleanDoi(s: string): string {
  return s.replace(/[.,;)\]}>]+$/, '').toLowerCase();
}

/** Separate the body from the reference list. Without a heading, the whole text is treated as references. */
export function splitDocument(text: string): { body: string; refsText: string } {
  const m = HEADING.exec(text);
  if (m) return { body: text.slice(0, m.index).trim(), refsText: text.slice(m.index + m[0].length).trim() };
  return { body: '', refsText: text.trim() };
}

function parseBibtex(text: string): RefEntry[] {
  const out: RefEntry[] = [];
  const re = /@(\w+)\s*\{\s*([^,]*),([\s\S]*?)\n\}/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const fields: Record<string, string> = {};
    const fre = /(\w+)\s*=\s*(?:\{((?:[^{}]|\{[^{}]*\})*)\}|"([^"]*)"|(\d+))/g;
    for (let f = fre.exec(m[3]); f; f = fre.exec(m[3])) fields[f[1].toLowerCase()] = (f[2] ?? f[3] ?? f[4] ?? '').trim();
    const authorParts = (fields.author ?? '').split(/\s+and\s+/).map((a) => a.trim());
    const authors = authorParts
      .filter((a) => !/^others$/i.test(a))
      .map((a) => (a.includes(',') ? a.split(',')[0] : a.split(/\s+/).pop() ?? ''))
      .map((a) => a.replace(/[{}]/g, '').trim())
      .filter(Boolean);
    out.push({
      index: out.length,
      label: m[2].trim(),
      raw: m[0],
      doi: fields.doi ? cleanDoi(fields.doi.replace(/^https?:\/\/(dx\.)?doi\.org\//, '')) : undefined,
      arxiv: (fields.eprint && /^\d{4}\.\d{4,5}/.test(fields.eprint) ? fields.eprint : ARXIV.exec(m[0])?.[1]) || undefined,
      title: fields.title?.replace(/[{}]/g, ''),
      authors,
      etAl: authorParts.some((a) => /^others$/i.test(a)),
      year: fields.year ? Number.parseInt(fields.year, 10) : undefined,
      venue: fields.booktitle ?? fields.journal,
    });
  }
  return out;
}

/** Join wrapped lines into one string per reference. */
export function splitEntries(refsText: string): string[] {
  const lines = refsText.split(/\r?\n/);
  const blankSeparated = /\n\s*\n/.test(refsText);
  const numbered = lines.filter((l) => ENTRY_START.test(l)).length >= 2;
  const entries: string[] = [];
  let cur = '';
  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      if (cur) entries.push(cur);
      cur = '';
      continue;
    }
    const starts = numbered
      ? ENTRY_START.test(t)
      : !blankSeparated && (cur === '' || new RegExp(`^${NAME},\\s+(?:[\\p{Lu}]\\.|[\\p{Lu}][\\p{L}]+)`, 'u').test(t));
    if (starts && cur) {
      entries.push(cur);
      cur = t;
    } else cur = cur ? `${cur} ${t}` : t;
  }
  if (cur) entries.push(cur);
  return entries.filter((e) => e.replace(ENTRY_START, '').trim().length > 15);
}

function extractAuthors(segment: string): string[] {
  const found: string[] = [];
  // "A. Vaswani, N. Shazeer" (IEEE): the segment starts with initials.
  if (/^\s*(?:[\p{Lu}]\.\s?-?){1,3}\s?[\p{Lu}]/u.test(segment)) {
    for (const m of segment.matchAll(new RegExp(`(?:[\\p{Lu}]\\.\\s?-?){1,3}\\s?(${NAME})`, 'gu'))) found.push(m[1]);
    return found;
  }
  // "Vaswani, A., Shazeer, N." / "Vaswani, Ashish"
  for (const m of segment.matchAll(new RegExp(`(${NAME}),\\s*(?:[\\p{Lu}][\\p{L}]*\\.?[\\s-]*){1,3}(?=,|&|\\.|$|\\s(?:and|&))`, 'gu')))
    found.push(m[1]);
  if (found.length) return found;
  for (const m of segment.matchAll(new RegExp(`(${NAME})\\s[\\p{Lu}]{1,3}(?=,|\\.|$)`, 'gu'))) found.push(m[1]);
  return found;
}

/** Best-effort field extraction from one free-text reference (APA, MLA, Chicago, IEEE, Vancouver). */
export function parseEntry(raw: string, index: number): RefEntry {
  const labelMatch = ENTRY_START.exec(raw);
  const text = raw.replace(ENTRY_START, '').trim();
  const doiMatch = DOI.exec(text);
  const entry: RefEntry = {
    index,
    label: labelMatch?.[1].trim(),
    raw: text,
    doi: doiMatch ? cleanDoi(doiMatch[1]) : undefined,
    arxiv: ARXIV.exec(text)?.[1],
    authors: [],
    etAl: false,
  };
  const quoted = /[“"]([^”"]{10,})[”"]/.exec(text);
  const apaYear = /\((\d{4})[a-z]?(?:,[^)]*)?\)\.?/.exec(text);
  const anyYear = /\b(19[5-9]\d|20[0-4]\d)[a-z]?\b/.exec(text);
  entry.year = Number.parseInt((apaYear ?? anyYear)?.[1] ?? '', 10) || undefined;
  if (quoted) {
    entry.title = quoted[1].replace(/[,.]$/, '');
    entry.authors = extractAuthors(text.slice(0, quoted.index));
    entry.venue = text.slice(quoted.index + quoted[0].length).replace(/^[\s,.]+/, '').split(/[,.]/)[0]?.trim();
  } else if (apaYear) {
    entry.authors = extractAuthors(text.slice(0, apaYear.index));
    const rest = text.slice(apaYear.index + apaYear[0].length).trim();
    const t = /^(.+?[.?!])(?:\s+(?=[A-Z\p{Lu}])|\s*$)/u.exec(rest);
    entry.title = (t?.[1] ?? rest).replace(/\.$/, '').trim();
    entry.venue = rest.slice(t?.[1].length ?? rest.length).trim().split(/[,.(]/)[0]?.trim();
  } else {
    // Segments separated by ". ": authors, title, venue...
    const segs = text.split(/\.\s+(?=[\p{Lu}\d"“])/u);
    entry.authors = extractAuthors(segs[0] ?? '');
    const titleIdx = segs.length > 1 ? 1 : 0;
    entry.title = segs[titleIdx]?.replace(/\.$/, '').trim();
    entry.venue = segs[titleIdx + 1]?.split(/[,;(]/)[0]?.trim();
  }
  if (entry.title && entry.title.length < 8) entry.title = undefined;
  entry.etAl = /\bet\s+al\b|\.\.\.|…/i.test(text.slice(0, Math.max(0, text.indexOf(entry.title ?? '\u0000'))) || text.slice(0, 200));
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
  const byNumber = new Map<number, number>();
  refs.forEach((r, i) => {
    const n = r.label ? Number.parseInt(r.label.replace(/\D/g, ''), 10) : Number.NaN;
    byNumber.set(Number.isNaN(n) ? i + 1 : n, i);
  });
  const byAuthorYear = (family: string, year: number): number | undefined => {
    const key = familyKey(family);
    return refs.find((r) => r.year === year && r.authors.some((a) => familyKey(a) === key))?.index;
  };
  const out: CitingSentence[] = [];
  for (const s of sentencesOf(body)) {
    const idx = new Set<number>();
    let text = s;
    for (const m of s.matchAll(/\[(\d+(?:\s*[,–-]\s*\d+)*)\]/g)) {
      for (const n of expandNumbers(m[1])) {
        const i = byNumber.get(n);
        if (i !== undefined) idx.add(i);
      }
      text = text.replace(m[0], '');
    }
    // Parenthetical: (Smith, 2019; Lee & Park, 2020a)
    for (const m of s.matchAll(/\(([^()]*\b(?:19|20)\d{2}[a-z]?[^()]*)\)/g)) {
      let hit = false;
      for (const part of m[1].split(';')) {
        const a = new RegExp(`(${NAME})(?:\\s+et\\s+al\\.?|\\s*(?:&|and)\\s*${NAME})?,?\\s+((?:19|20)\\d{2})`, 'u').exec(part);
        const i = a ? byAuthorYear(a[1], +a[2]) : undefined;
        if (i !== undefined) {
          idx.add(i);
          hit = true;
        }
      }
      if (hit) text = text.replace(m[0], '');
    }
    // Narrative: Smith et al. (2019)
    for (const m of s.matchAll(new RegExp(`(${NAME})(?:\\s+et\\s+al\\.?|\\s+(?:and|&)\\s+${NAME})?\\s*\\(((?:19|20)\\d{2})[a-z]?\\)`, 'gu'))) {
      const i = byAuthorYear(m[1], +m[2]);
      if (i !== undefined) idx.add(i);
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
