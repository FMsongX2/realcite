// Bibliographic lookups against public indexes. All network access goes through Net.

import type { Net } from './net.ts';
import { cleanDoi, type RefEntry } from './parse.ts';

export interface Work {
  source: 'openalex' | 'crossref' | 'semanticscholar';
  title: string;
  authors: string[]; // family names
  year?: number;
  venue?: string;
  doi?: string;
  url: string;
  abstract?: string;
  abstractSource?: string; // where the abstract text came from
  type?: string;
  citedBy?: number;
}

interface OpenAlexWork {
  id: string;
  doi?: string | null;
  title?: string | null;
  display_name?: string | null;
  publication_year?: number | null;
  type?: string | null;
  cited_by_count?: number;
  authorships?: { author?: { display_name?: string } }[];
  primary_location?: { source?: { display_name?: string } | null } | null;
  abstract_inverted_index?: Record<string, number[]> | null;
}

interface CrossrefItem {
  DOI: string;
  title?: string[];
  author?: { family?: string; name?: string }[];
  issued?: { 'date-parts'?: (number | null)[][] };
  'container-title'?: string[];
  type?: string;
  score?: number;
}

const OA_SELECT =
  'id,doi,title,display_name,publication_year,type,cited_by_count,authorships,primary_location,abstract_inverted_index';
const CR_SELECT = 'DOI,title,author,issued,container-title,type,score';

/** OpenAlex stores abstracts as an inverted index; rebuild the word sequence. */
export function rebuildAbstract(inv: Record<string, number[]> | null | undefined): string | undefined {
  if (!inv) return undefined;
  const words: string[] = [];
  for (const [w, positions] of Object.entries(inv)) for (const p of positions) words[p] = w;
  const text = words.filter(Boolean).join(' ').trim();
  return text.length > 40 ? text : undefined;
}

function familyOf(displayName: string): string {
  const parts = displayName.trim().split(/\s+/);
  return parts[parts.length - 1] ?? displayName;
}

export function fromOpenAlex(w: OpenAlexWork): Work {
  const doi = w.doi ? cleanDoi(w.doi.replace(/^https?:\/\/doi\.org\//, '')) : undefined;
  return {
    source: 'openalex',
    title: w.title ?? w.display_name ?? '',
    authors: (w.authorships ?? []).map((a) => familyOf(a.author?.display_name ?? '')).filter(Boolean),
    year: w.publication_year ?? undefined,
    venue: w.primary_location?.source?.display_name ?? undefined,
    doi,
    url: doi ? `https://doi.org/${doi}` : w.id,
    abstract: rebuildAbstract(w.abstract_inverted_index),
    abstractSource: w.abstract_inverted_index ? 'OpenAlex' : undefined,
    type: w.type ?? undefined,
    citedBy: w.cited_by_count,
  };
}

function fromCrossref(it: CrossrefItem): Work {
  const doi = cleanDoi(it.DOI);
  return {
    source: 'crossref',
    title: (it.title?.[0] ?? '').replace(/<[^>]+>/g, ''),
    authors: (it.author ?? []).map((a) => a.family ?? a.name ?? '').filter(Boolean),
    year: it.issued?.['date-parts']?.[0]?.[0] ?? undefined,
    venue: it['container-title']?.[0],
    doi,
    url: `https://doi.org/${doi}`,
    type: it.type,
  };
}

/** Resolve a DOI. OpenAlex single-work lookups cost no credits; Crossref is the fallback registry. */
export async function workByDoi(net: Net, doi: string): Promise<Work | null> {
  const oa = await net.json<OpenAlexWork>(
    `https://api.openalex.org/works/doi:${encodeURIComponent(doi)}?select=${OA_SELECT}`,
  );
  if (oa) return fromOpenAlex(oa);
  const cr = await net.json<{ message: CrossrefItem }>(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
  return cr ? fromCrossref(cr.message) : null;
}

/** Free-text bibliographic search on Crossref (no key, no credits). */
export async function searchCrossref(net: Net, entry: RefEntry, rows = 6): Promise<Work[]> {
  const q = entry.raw.replace(/https?:\/\/\S+/g, '').replace(/\bdoi:\s*\S+/gi, '').slice(0, 400);
  const res = await net.json<{ message: { items: CrossrefItem[] } }>(
    `https://api.crossref.org/works?rows=${rows}&select=${CR_SELECT}&query.bibliographic=${encodeURIComponent(q)}`,
  );
  return (res?.message.items ?? []).map(fromCrossref);
}

/** arXiv identifiers resolve through the DataCite DOI that OpenAlex indexes. */
export async function workByArxiv(net: Net, arxivId: string): Promise<Work | null> {
  return workByDoi(net, `10.48550/arxiv.${arxivId.toLowerCase()}`);
}

interface S2Match {
  data?: { paperId: string; title: string; year?: number; venue?: string; authors?: { name: string }[]; externalIds?: { DOI?: string } }[];
}

/** Semantic Scholar title match: covers preprints and venues Crossref misses. Best effort (shared rate limit). */
export async function matchSemanticScholar(net: Net, title: string): Promise<Work | null> {
  try {
    const res = await net.json<S2Match>(
      `https://api.semanticscholar.org/graph/v1/paper/search/match?query=${encodeURIComponent(title)}&fields=title,year,venue,authors,externalIds`,
    );
    const p = res?.data?.[0];
    if (!p) return null;
    const doi = p.externalIds?.DOI ? cleanDoi(p.externalIds.DOI) : undefined;
    return {
      source: 'semanticscholar',
      title: p.title,
      authors: (p.authors ?? []).map((a) => familyOf(a.name)),
      year: p.year,
      venue: p.venue || undefined,
      doi,
      url: doi ? `https://doi.org/${doi}` : `https://www.semanticscholar.org/paper/${p.paperId}`,
    };
  } catch {
    return null;
  }
}

/** OpenAlex relevance search with abstracts (10 credits per call). Used only by the repair step. */
export async function searchOpenAlex(net: Net, query: string, perPage = 15): Promise<Work[]> {
  const res = await net.json<{ results: OpenAlexWork[] }>(
    `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per-page=${perPage}&filter=has_abstract:true&select=${OA_SELECT}`,
  );
  return (res?.results ?? []).map(fromOpenAlex);
}

interface EuropePmcSearch {
  resultList?: { result?: { abstractText?: string; title?: string }[] };
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Many publishers withhold abstracts from OpenAlex. Fill the gap from Europe PMC (life sciences),
 * Crossref (publisher-deposited JATS) and Semantic Scholar, in that order. Returns the work unchanged if none has one.
 */
export async function withAbstract(net: Net, w: Work): Promise<Work> {
  if (w.abstract || !w.doi) return w;
  const epmc = await net.json<EuropePmcSearch>(
    `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(`DOI:"${w.doi}"`)}&resultType=core&format=json&pageSize=1`,
  );
  const ep = epmc?.resultList?.result?.[0]?.abstractText;
  if (ep && ep.length > 40) return { ...w, abstract: stripTags(ep), abstractSource: 'Europe PMC' };
  const cr = await net.json<{ message: { abstract?: string } }>(`https://api.crossref.org/works/${encodeURIComponent(w.doi)}`);
  const ca = cr?.message.abstract;
  if (ca && ca.length > 40) return { ...w, abstract: stripTags(ca).replace(/^abstract\s*/i, ''), abstractSource: 'Crossref' };
  try {
    const s2 = await net.json<{ abstract?: string | null }>(
      `https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(w.doi)}?fields=abstract`,
    );
    if (s2?.abstract && s2.abstract.length > 40) return { ...w, abstract: s2.abstract, abstractSource: 'Semantic Scholar' };
  } catch {
    /* rate limited: leave without abstract */
  }
  return w;
}
