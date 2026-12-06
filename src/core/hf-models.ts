// transformers.js implementation of Models. Shared by the browser Web Worker and the Node evaluation harness.

import {
  AutoModelForSequenceClassification,
  AutoTokenizer,
  pipeline,
  type FeatureExtractionPipeline,
  type PreTrainedModel,
  type PreTrainedTokenizer,
  type ProgressInfo,
} from '@huggingface/transformers';
import { MODEL_IDS, toNliScore, type Models, type NliScore } from './models.ts';

export interface LoadOptions {
  device?: 'wasm' | 'webgpu' | 'cpu';
  onProgress?: (p: ProgressInfo) => void;
  nliModel?: string;
}

const BATCH = 8;

export async function loadModels(opts: LoadOptions = {}): Promise<Models> {
  const device = opts.device;
  const nliId = opts.nliModel ?? MODEL_IDS.nli;
  const [tok, nliModel, embedder] = await Promise.all([
    AutoTokenizer.from_pretrained(nliId, { progress_callback: opts.onProgress }) as Promise<PreTrainedTokenizer>,
    AutoModelForSequenceClassification.from_pretrained(nliId, {
      dtype: 'q8',
      device,
      progress_callback: opts.onProgress,
    }) as Promise<PreTrainedModel>,
    pipeline('feature-extraction', MODEL_IDS.embed, {
      dtype: 'q8',
      device,
      progress_callback: opts.onProgress,
    }) as Promise<FeatureExtractionPipeline>,
  ]);
  const config: object = nliModel.config;
  const rawLabels = 'id2label' in config ? config.id2label : null;
  if (!rawLabels || typeof rawLabels !== 'object') throw new Error(`${nliId} has no id2label map`);
  const id2label: Record<string, string> = Object.fromEntries(Object.entries(rawLabels).map(([k, v]) => [k, String(v)]));

  return {
    async nli(pairs) {
      const out: NliScore[] = [];
      for (let i = 0; i < pairs.length; i += BATCH) {
        const chunk = pairs.slice(i, i + BATCH);
        const inputs = tok(
          chunk.map((p) => p.premise),
          { text_pair: chunk.map((p) => p.hypothesis), padding: true, truncation: true, max_length: 512 },
        );
        const { logits } = await nliModel(inputs);
        const [rows, cols] = logits.dims as [number, number];
        const data = logits.data as Float32Array;
        for (let r = 0; r < rows; r++) out.push(toNliScore(data.subarray(r * cols, (r + 1) * cols), id2label));
      }
      return out;
    },
    async embed(texts) {
      const t = await embedder(texts, { pooling: 'mean', normalize: true });
      const [rows, cols] = t.dims as [number, number];
      const data = t.data as Float32Array;
      return Array.from({ length: rows }, (_, r) => data.slice(r * cols, (r + 1) * cols));
    },
  };
}
