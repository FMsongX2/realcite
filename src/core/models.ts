// Model interface used by the pipeline. The browser implementation runs in a Web Worker;
// the evaluation harness runs the same models directly in Node.

export interface NliScore {
  entailment: number;
  contradiction: number;
  neutral: number;
}

export interface Models {
  /** Score hypothesis against each premise. */
  nli(pairs: { premise: string; hypothesis: string }[]): Promise<NliScore[]>;
  /** Unit-normalized sentence embeddings. */
  embed(texts: string[]): Promise<Float32Array[]>;
}

export const MODEL_IDS = {
  nli: 'Xenova/DeBERTa-v3-base-mnli-fever-anli',
  embed: 'Xenova/all-MiniLM-L6-v2',
};

export function cosine(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** Softmax over logits ordered by the model's id2label map. */
export function toNliScore(logits: ArrayLike<number>, id2label: Record<string, string>): NliScore {
  const arr = Array.from(logits);
  const m = Math.max(...arr);
  const e = arr.map((x) => Math.exp(x - m));
  const sum = e.reduce((x, y) => x + y, 0);
  const out: NliScore = { entailment: 0, contradiction: 0, neutral: 0 };
  for (const [i, label] of Object.entries(id2label)) {
    const key = label.toLowerCase() as keyof NliScore;
    if (key in out) out[key] = e[Number(i)] / sum;
  }
  return out;
}
