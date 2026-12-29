import type { LineRanker } from "./types.js";

const STOP = new Set("the a an and or of to in for on with is are was were be been being it this that these those as at by from not no do does did but if then than so we you i".split(" "));

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_$./-]+/g) ?? [])
    .map((t) => t.replace(/^[_./-]+|[_./-]+$/g, ""))
    .filter((t) => t.length > 1 && !STOP.has(t));
}

export class BM25Index {
  readonly #docs: string[][] = [];
  readonly #df = new Map<string, number>();
  #totalLen = 0;
  readonly k1 = 1.2;
  readonly b = 0.75;

  constructor(readonly docsText: readonly string[]) {
    for (const text of docsText) {
      const tokens = tokenize(text);
      this.#docs.push(tokens);
      this.#totalLen += tokens.length;
      for (const term of new Set(tokens)) this.#df.set(term, (this.#df.get(term) ?? 0) + 1);
    }
  }

  get size(): number {
    return this.#docs.length;
  }

  idf(term: string): number {
    const n = this.size;
    const df = this.#df.get(term) ?? 0;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }

  score(query: string | readonly string[], index: number): number {
    const terms = typeof query === "string" ? tokenize(query) : query;
    const doc = this.#docs[index] ?? [];
    if (doc.length === 0 || terms.length === 0) return 0;
    const counts = new Map<string, number>();
    for (const t of doc) counts.set(t, (counts.get(t) ?? 0) + 1);
    const avg = this.#totalLen / Math.max(1, this.size);
    let score = 0;
    for (const term of new Set(terms)) {
      const tf = counts.get(term) ?? 0;
      if (!tf) continue;
      score += this.idf(term) * ((tf * (this.k1 + 1)) / (tf + this.k1 * (1 - this.b + this.b * (doc.length / avg))));
    }
    return score;
  }

  search(query: string, limit = this.size): Array<{ index: number; score: number }> {
    return this.docsText
      .map((_, index) => ({ index, score: this.score(query, index) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}

/** Default free/offline ranker: per-line BM25, multi-question aggregation by max. */
export class LocalBm25LineRanker implements LineRanker {
  readonly id = "local-bm25";
  readonly costModel = { usdPerMillionInputTokens: 0, p50Ms: 7 };

  async score(req: { task: string; source: string; items: readonly string[]; questions: readonly string[]; signal: AbortSignal }): Promise<readonly number[]> {
    if (req.items.length === 0) return [];
    const docs = req.items.map((line) => `${req.source} ${line}`);
    const index = new BM25Index(docs);
    const queries = req.questions.length ? req.questions : [req.task];
    const raw = new Array<number>(req.items.length).fill(0);
    for (const query of queries) {
      for (let i = 0; i < raw.length; i++) raw[i] = Math.max(raw[i]!, index.score(`${query} ${req.source}`, i));
    }
    const max = Math.max(...raw, 0);
    if (max <= 0) return raw;
    return raw.map((value) => Math.max(0, Math.min(1, value / max)));
  }
}
