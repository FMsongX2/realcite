// Main-thread proxy that implements Models by messaging the Web Worker.
import type { Models, NliScore } from './core/models.ts';
import type { WorkerRequest, WorkerResponse } from './worker.ts';

export interface LoadProgress {
  loaded: number;
  total: number;
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export class WorkerModels implements Models {
  private worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private files = new Map<string, { loaded: number; total: number }>();
  private loading: Promise<void> | null = null;
  onProgress: (p: LoadProgress) => void = () => {};

  constructor() {
    // A worker that fails to start or to deserialize a message would otherwise leave every request pending forever.
    const failAll = (why: string) => {
      for (const p of this.pending.values()) p.reject(new Error(why));
      this.pending.clear();
      this.loading = null;
    };
    this.worker.onerror = (e) => failAll(`model worker failed: ${e.message || 'unknown error'}`);
    this.worker.onmessageerror = () => failAll('model worker sent an unreadable message');
    this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const msg = e.data;
      if ('progress' in msg) {
        const { file, loaded, total } = msg.progress;
        if (file && total) this.files.set(file, { loaded: loaded ?? 0, total });
        let l = 0;
        let t = 0;
        for (const f of this.files.values()) {
          l += f.loaded;
          t += f.total;
        }
        this.onProgress({ loaded: l, total: t });
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error));
    };
  }

  private call<T>(req: DistributiveOmit<WorkerRequest, 'id'>): Promise<T> {
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.pending.set(id, { resolve, reject });
    this.worker.postMessage({ ...req, id });
    return promise as Promise<T>;
  }

  /** Download and initialize models once (WebAssembly; int8 weights are not reliable on WebGPU yet). */
  load(): Promise<void> {
    this.loading ??= this.call<void>({ kind: 'load', device: 'wasm' }).catch((err: unknown) => {
      this.loading = null;
      throw err;
    });
    return this.loading;
  }

  async nli(pairs: { premise: string; hypothesis: string }[]): Promise<NliScore[]> {
    await this.load();
    return this.call<NliScore[]>({ kind: 'nli', pairs });
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    await this.load();
    return this.call<Float32Array[]>({ kind: 'embed', texts });
  }
}
