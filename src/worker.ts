// Web Worker hosting the transformers.js models so inference never blocks the page.
import { loadModels } from './core/hf-models.ts';
import type { Models } from './core/models.ts';

export type WorkerRequest =
  | { id: number; kind: 'load'; device: 'wasm' | 'webgpu' }
  | { id: number; kind: 'nli'; pairs: { premise: string; hypothesis: string }[] }
  | { id: number; kind: 'embed'; texts: string[] };

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string }
  | { id: -1; progress: { file?: string; loaded?: number; total?: number; status: string } };

let models: Models | null = null;

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  try {
    if (msg.kind === 'load') {
      models ??= await loadModels({
        device: msg.device,
        onProgress: (p) => {
          const progress = {
            status: p.status,
            file: 'file' in p ? p.file : undefined,
            loaded: 'loaded' in p ? p.loaded : undefined,
            total: 'total' in p ? p.total : undefined,
          };
          postMessage({ id: -1, progress } satisfies WorkerResponse);
        },
      });
      postMessage({ id: msg.id, ok: true, result: null } satisfies WorkerResponse);
      return;
    }
    if (!models) throw new Error('Models are not loaded');
    const result = msg.kind === 'nli' ? await models.nli(msg.pairs) : await models.embed(msg.texts);
    postMessage({ id: msg.id, ok: true, result } satisfies WorkerResponse);
  } catch (err) {
    postMessage({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) } satisfies WorkerResponse);
  }
};
