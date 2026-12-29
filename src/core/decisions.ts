import type { DecisionsConfig } from "./config.js";
import { BM25Index, tokenize } from "./bm25.js";
import { clamp, estimateTokens } from "./util.js";

export interface ToolSpec {
  name: string;
  description: string;
  input?: unknown;
}

export interface DecisionResult {
  keep: string[];
  drop: string[];
  reason: string;
  confidence: number;
  candidates: number;
  latencyMs: number;
  shadow: boolean;
  scored: Array<{ name: string; score: number }>;
}

export interface DecisionInput {
  tools: readonly ToolSpec[];
  task: string;
  mode: "off" | "shadow" | "enforce";
  rejected?: ReadonlySet<string>;
  usage?: ReadonlyMap<string, number>;
}

/** Reciprocal Rank Fusion over lexical rankers. */
export function rrf(rankings: Array<readonly number[]>, k = 60): number[] {
  const scores = new Map<number, number>();
  for (const ranking of rankings) {
    ranking.forEach((doc, rank) => scores.set(doc, (scores.get(doc) ?? 0) + 1 / (k + rank + 1)));
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([doc]) => doc);
}

function exactNameRanking(tools: readonly ToolSpec[], task: string): number[] {
  const words = new Set(tokenize(task));
  return tools
    .map((tool, index) => ({ index, hit: words.has(tool.name.toLowerCase()) ? 2 : task.toLowerCase().includes(tool.name.toLowerCase()) ? 1 : 0 }))
    .filter((t) => t.hit > 0)
    .sort((a, b) => b.hit - a.hit || a.index - b.index)
    .map((t) => t.index);
}

export function namedTools(tools: readonly ToolSpec[], task: string): string[] {
  const lower = task.toLowerCase();
  return tools.filter((t) => new RegExp(`(^|[^a-z0-9_])${escapeRe(t.name.toLowerCase())}([^a-z0-9_]|$)`, "i").test(lower)).map((t) => t.name);
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class DecisionEngine {
  constructor(readonly config: DecisionsConfig) {}

  decide(input: DecisionInput): DecisionResult {
    const start = Date.now();
    const base: DecisionResult = { keep: input.tools.map((t) => t.name), drop: [], reason: "mode_off", confidence: 0, candidates: input.tools.length, latencyMs: 0, shadow: input.mode !== "enforce", scored: [] };
    if (input.mode === "off" || input.tools.length === 0) return base;
    if (input.tools.length <= this.config.maxTools) return { ...base, reason: "within_max_tools", latencyMs: Date.now() - start };

    const tools = input.tools.filter((t) => !this.config.denyTools.includes(t.name));
    const core = new Set(this.config.coreTools);
    const rejected = input.rejected ?? new Set<string>();
    const named = new Set(namedTools(tools, input.task));
    const always = new Set(tools.filter((t) => core.has(t.name) || named.has(t.name)).map((t) => t.name));

    const index = new BM25Index(tools.map((t) => `${t.name} ${t.name.replace(/[_-]/g, " ")} ${t.description} ${Object.keys((t.input as { properties?: object })?.properties ?? {}).join(" ")}`));
    const lexical = index.search(input.task, tools.length).map((r) => r.index);
    const exact = exactNameRanking(tools, input.task);
    const fused = rrf([lexical, exact.length ? exact : lexical]);
    const maxUsage = Math.max(1, ...(input.usage?.values() ?? [0]));
    const scored = fused.map((doc) => {
      const tool = tools[doc]!;
      const lexicalScore = index.score(input.task, doc);
      const prior = clamp((input.usage?.get(tool.name) ?? 0) / maxUsage, 0, 1) * this.config.priorMax;
      return { name: tool.name, score: lexicalScore + prior };
    });
    const top = scored[0]?.score ?? 0;
    if (top <= this.config.confidenceThreshold) {
      return { ...base, reason: "below_confidence_fail_open", confidence: top, shadow: input.mode !== "enforce", scored };
    }
    const threshold = (scored[Math.min(this.config.maxTools, scored.length) - 1]?.score ?? top) * 0.5;
    const ranked = [...scored].sort((a, b) => b.score - a.score);
    const keep: string[] = [];
    let tokens = 0;
    const add = (name: string) => {
      if (keep.includes(name)) return;
      const spec = tools.find((t) => t.name === name)!;
      keep.push(name);
      tokens += estimateTokens(JSON.stringify(spec));
    };
    for (const tool of tools) if (always.has(tool.name)) add(tool.name);
    for (const entry of ranked) {
      if (keep.length >= this.config.maxTools || tokens >= this.config.maxToolTokens) break;
      if (rejected.has(entry.name) && !always.has(entry.name)) continue;
      if (entry.score < threshold && !always.has(entry.name)) continue;
      add(entry.name);
    }
    // A denied/rejected tool may never be the only survivor.
    if (keep.length === 0) return { ...base, reason: "would_drop_all_fail_open", scored };
    const keepSet = new Set(keep);
    const drop = tools.filter((t) => !keepSet.has(t.name)).map((t) => t.name);
    const margin = ranked.length > keep.length ? Math.max(0, ranked[keep.length - 1]!.score - ranked[keep.length]!.score) : 1;
    const confidence = clamp(keep.length / Math.max(1, tools.length) * 0.5 + Math.min(0.5, margin), 0, 1);
    return {
      keep: tools.filter((t) => keepSet.has(t.name)).map((t) => t.name),
      drop,
      reason: "retrieval_budget_pack",
      confidence,
      candidates: tools.length,
      latencyMs: Date.now() - start,
      shadow: input.mode !== "enforce",
      scored: ranked,
    };
  }
}
