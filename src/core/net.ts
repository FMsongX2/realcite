// Single gateway for all network calls: response cache, per-host pacing, 429/5xx backoff,
// and OpenAlex credit tracking from response headers.

export interface KeyValueStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

export interface NetStatus {
  openalexRemaining?: number;
  openalexLimit?: number;
  requests: number;
  cacheHits: number;
}

const MIN_INTERVAL_MS: Record<string, number> = {
  'api.crossref.org': 250,
  'api.openalex.org': 120,
  'api.semanticscholar.org': 1100,
};

export class RateLimitError extends Error {}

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

  /** GET JSON. Returns null for 404. Throws RateLimitError when the service keeps refusing. */
  async json<T>(url: string): Promise<T | null> {
    const u = new URL(url);
    if (u.hostname === 'api.openalex.org' && this.openalexKey) u.searchParams.set('api_key', this.openalexKey);
    const cacheKey = `rc1:${url}`;
    const hit = this.store.get(cacheKey);
    if (hit !== undefined) {
      this.status.cacheHits++;
      this.onStatus(this.status);
      return hit === '' ? null : (JSON.parse(hit) as T);
    }
    for (let attempt = 0; attempt < 4; attempt++) {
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
      }
      this.onStatus(this.status);
      if (res.status === 404) {
        this.store.set(cacheKey, '');
        return null;
      }
      if (res.status === 429 || res.status >= 500) {
        if (res.status === 429 && u.hostname === 'api.openalex.org' && this.status.openalexRemaining === 0)
          throw new RateLimitError('OpenAlex daily budget used up');
        const retryAfter = Number(res.headers.get('retry-after')) || 0;
        await sleep(Math.max(retryAfter * 1000, 1000 * 2 ** attempt));
        continue;
      }
      if (!res.ok) return null;
      const text = await res.text();
      try {
        const parsed = JSON.parse(text) as T;
        this.store.set(cacheKey, text);
        return parsed;
      } catch {
        await sleep(800 * 2 ** attempt);
      }
    }
    throw new RateLimitError(`${u.hostname} did not answer`);
  }
}

/** localStorage-backed store; silently degrades to memory when storage is full or unavailable. */
export function browserStore(): KeyValueStore {
  const mem = new Map<string, string>();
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
        /* quota exceeded: keep in memory only */
      }
    },
  };
}
