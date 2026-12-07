// Single gateway for all network calls: response cache with expiry, per-host pacing, 429/5xx backoff,
// and OpenAlex credit tracking from response headers.

export interface KeyValueStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

export interface NetStatus {
  openalexRemaining?: number;
  openalexLimit?: number;
  openalexKeyRejected?: boolean;
  requests: number;
  cacheHits: number;
}

const MIN_INTERVAL_MS: Record<string, number> = {
  'api.crossref.org': 250,
  'api.openalex.org': 120,
  'api.semanticscholar.org': 1100,
  'www.ebi.ac.uk': 150,
};

const DAY = 86_400_000;
const TTL_OK = 30 * DAY;
const TTL_NOT_FOUND = DAY;

/** A service refused or did not answer; the caller must not treat this as "no such work". */
export class LookupError extends Error {}
export class RateLimitError extends LookupError {}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export class Net {
  status: NetStatus = { requests: 0, cacheHits: 0 };
  openalexKey?: string;
  private lastAt = new Map<string, Promise<void>>();
  private store: KeyValueStore;
  private onStatus: (s: NetStatus) => void;

  constructor(store: KeyValueStore, onStatus: (s: NetStatus) => void = () => {}) {
    this.store = store;
    this.onStatus = onStatus;
  }

  private async pace(host: string): Promise<void> {
    const gap = MIN_INTERVAL_MS[host] ?? 200;
    const prev = this.lastAt.get(host) ?? Promise.resolve();
    const next = prev.then(() => sleep(gap));
    this.lastAt.set(host, next);
    await prev;
  }

  private cached(key: string): { hit: boolean; value: string } {
    const raw = this.store.get(key);
    if (raw === undefined) return { hit: false, value: '' };
    const sep = raw.indexOf('|');
    const t = Number(raw.slice(0, sep));
    const value = raw.slice(sep + 1);
    // Entries without a timestamp come from older versions; treat them as fresh.
    if (sep < 0 || Number.isNaN(t)) return { hit: true, value: raw };
    const ttl = value === '' ? TTL_NOT_FOUND : TTL_OK;
    return Date.now() - t < ttl ? { hit: true, value } : { hit: false, value: '' };
  }

  /**
   * GET JSON. Returns null only for 404 (the record does not exist). Any other failure throws LookupError
   * (RateLimitError when the service keeps refusing), so callers can tell "absent" from "not checked".
   */
  async json<T>(url: string, retries = 4): Promise<T | null> {
    const u = new URL(url);
    if (u.hostname === 'api.openalex.org' && this.openalexKey) u.searchParams.set('api_key', this.openalexKey);
    const cacheKey = `rc1:${url}`;
    const c = this.cached(cacheKey);
    if (c.hit) {
      this.status.cacheHits++;
      this.onStatus(this.status);
      return c.value === '' ? null : (JSON.parse(c.value) as T);
    }
    for (let attempt = 0; attempt < retries; attempt++) {
      await this.pace(u.hostname);
      let res: Response;
      try {
        res = await fetch(u.toString(), { headers: { Accept: 'application/json' } });
      } catch {
        await sleep(800 * 2 ** attempt);
        continue;
      }
      this.status.requests++;
      if (u.hostname === 'api.openalex.org') {
        const rem = res.headers.get('x-ratelimit-remaining');
        const lim = res.headers.get('x-ratelimit-limit');
        if (rem) this.status.openalexRemaining = Number(rem);
        if (lim) this.status.openalexLimit = Number(lim);
        if ((res.status === 401 || res.status === 403) && this.openalexKey) this.status.openalexKeyRejected = true;
      }
      this.onStatus(this.status);
      if (res.status === 404) {
        this.store.set(cacheKey, `${Date.now()}|`);
        return null;
      }
      if (res.status === 429 || res.status >= 500) {
        if (res.status === 429 && u.hostname === 'api.openalex.org' && this.status.openalexRemaining === 0)
          throw new RateLimitError('OpenAlex daily budget used up');
        const retryAfter = Number(res.headers.get('retry-after')) || 0;
        await sleep(Math.max(retryAfter * 1000, 1000 * 2 ** attempt));
        continue;
      }
      if (!res.ok) throw new LookupError(`${u.hostname} answered ${res.status}`);
      const text = await res.text();
      try {
        const parsed = JSON.parse(text) as T;
        this.store.set(cacheKey, `${Date.now()}|${text}`);
        return parsed;
      } catch {
        await sleep(800 * 2 ** attempt);
      }
    }
    throw new RateLimitError(`${u.hostname} did not answer`);
  }
}

/** localStorage-backed store; on quota errors it drops cached responses and keeps going in memory. */
export function browserStore(): KeyValueStore {
  const mem = new Map<string, string>();
  const evictCache = () => {
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k?.startsWith('rc1:')) localStorage.removeItem(k);
      }
    } catch {
      /* storage unavailable */
    }
  };
  return {
    get(k) {
      if (mem.has(k)) return mem.get(k);
      try {
        return localStorage.getItem(k) ?? undefined;
      } catch {
        return undefined;
      }
    },
    set(k, v) {
      mem.set(k, v);
      try {
        localStorage.setItem(k, v);
      } catch {
        evictCache();
        try {
          localStorage.setItem(k, v);
        } catch {
          /* keep in memory only */
        }
      }
    },
  };
}
