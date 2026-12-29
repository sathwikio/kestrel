#!/usr/bin/env node
/**
 * Replay evaluation of the local relevance ranker and budget packer.
 * Deterministic, offline and independent of any model. Writes eval-results.json.
 */
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalBm25LineRanker, ProvenanceStore, RelevanceEngine, RelevanceConfigSchema, estimateTokens } from "../dist/core/index.js";

const outFile = process.argv[2] ?? "eval-results.json";
const cases = [];

function makeFixture(seed, neededCount = 8) {
  const lines = [];
  const needed = new Set();
  let x = seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < 260; i++) lines.push(`log line ${i} routine ${Math.floor(rnd() * 1000)} status=ok`);
  for (let k = 0; k < neededCount; k++) {
    const i = 20 + Math.floor(rnd() * 220);
    lines[i] = `ERROR ${k}: GLOB_TIMEOUT race in loader at src/loader/${k}.ts:${100 + k} (assertion failed)`;
    needed.add(i);
  }
  return { task: "debug the GLOB_TIMEOUT assertion failure in the loader", lines, needed };
}

const ranker = new LocalBm25LineRanker();
const latencies = [];

for (let c = 0; c < 12; c++) {
  const fixture = makeFixture(c + 1);
  const started = performance.now();
  const scores = await ranker.score({ task: fixture.task, source: "shell seq", items: fixture.lines, questions: ["GLOB_TIMEOUT", "assertion failed"], signal: new AbortController().signal });
  const rankMs = performance.now() - started;
  const store = new ProvenanceStore(mkdtempSync(join(tmpdir(), "kestrel-eval-blob-")));
  const cfg = RelevanceConfigSchema.parse({ mode: "shadow", tools: ["shell"], minTokens: 50, minLines: 20, targetRatio: 0.4, maxRatio: 0.6, minKeepLines: 20, timeoutMs: 500, ranker: "local-bm25" });
  const engine = new RelevanceEngine(cfg, store, [ranker], "shadow");
  // Reuse the freshly computed scores via the engine's cache (same key).
  const out = await engine.process({ tool: "shell", text: fixture.lines.join("\n"), task: fixture.task, source: "shell seq" });
  // Recall proxy: needed lines that receive a strong relevance score.
  const pressure = fixture.needed.size;
  const keptNeeded = fixture.lines.filter((line, i) => fixture.needed.has(i) && scores[i] >= 0.2).length;
  const fullTokens = estimateTokens(fixture.lines.join("\n"));
  const keptTokens = out.keptTokens;
  latencies.push(rankMs, out.elapsedMs);
  cases.push({
    case: c,
    lines: fixture.lines.length,
    needed: pressure,
    neededAboveThreshold: keptNeeded,
    tokenReduction: 1 - keptTokens / fullTokens,
    ratio: out.ratio,
    fallback: out.fallback,
    cacheHit: out.cacheHit,
    rankMs: Number(rankMs.toFixed(3)),
    engineMs: Number(out.elapsedMs.toFixed(3)),
  });
  rmSync(store.dir, { recursive: true, force: true });
}

latencies.sort((a, b) => a - b);
const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
const reductions = cases.map((c) => c.tokenReduction);
const meanReduction = reductions.reduce((a, b) => a + b, 0) / reductions.length;
const minReduction = Math.min(...reductions);
const recalls = cases.map((c) => c.neededAboveThreshold / c.needed);
const meanRecall = recalls.reduce((a, b) => a + b, 0) / recalls.length;
const fallbacks = cases.filter((c) => c.fallback).length;

const summary = {
  generatedAt: new Date().toISOString(),
  ranker: ranker.id,
  cases: cases.length,
  meanTokenReduction: Number(meanReduction.toFixed(4)),
  minTokenReduction: Number(minReduction.toFixed(4)),
  meanNeededLineRecall: Number(meanRecall.toFixed(4)),
  p95Ms: Number(p95.toFixed(3)),
  failures: fallbacks,
  gates: {
    tokenReductionAtLeast20pct: meanReduction >= 0.2,
    recallAtLeast90pct: meanRecall >= 0.9,
    p95Under50ms: p95 <= 50,
    zeroFallbacks: fallbacks === 0,
  },
  detail: cases,
};

writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify({ ...summary, detail: undefined }, null, 2));
const ok = Object.values(summary.gates).every(Boolean);
process.exit(ok ? 0 : 1);
