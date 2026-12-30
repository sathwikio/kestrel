import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalBm25LineRanker,
  ProvenanceStore,
  RelevanceConfigSchema,
  RelevanceEngine,
  estimateTokens,
  normalizeLines,
  packLines,
  packLinesByTokenBudget,
  protectedLineIndices,
  toRecord,
} from "../src/core/index.js";
import type { LineRanker, RelevanceOutcome } from "../src/core/index.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kestrel-phase31-"));
  delete process.env.KESTREL_MANAGED_FILE;
});

afterEach(() => {
  delete process.env.KESTREL_MANAGED_FILE;
});

const relConfig = (over: Record<string, unknown> = {}) =>
  RelevanceConfigSchema.parse({
    mode: "shadow",
    tools: ["shell", "bash", "grep"],
    minTokens: 100,
    minLines: 20,
    targetRatio: 0.4,
    maxRatio: 0.6,
    minKeepLines: 12,
    neighbour: 1,
    headTailGuard: 3,
    timeoutMs: 250,
    maxInputLines: 20000,
    retentionHours: 24,
    maxCacheEntries: 16,
    ...over,
  });

const longLines = Array.from({ length: 200 }, (_, i) => `line ${i} ${i === 100 ? "GLOB_TIMEOUT critical assertion failure" : "routine output"}`);
const blobCount = (storeDir: string) => (existsSync(storeDir) ? readdirSync(storeDir).length : 0);

describe("Phase 3.1 deterministic shadow optimization", () => {
  it("excludes read and read_file tools from optimization and records the skip reason", async () => {
    const engine = new RelevanceEngine(relConfig(), new ProvenanceStore(join(dir, "blobs")), [new LocalBm25LineRanker()], "shadow");
    for (const tool of ["read", "read_file"]) {
      const out = await engine.process({ tool, text: longLines.join("\n"), task: "GLOB_TIMEOUT", source: tool });
      expect(out.changed).toBe(false);
      expect(out.eligible).toBe(false);
      expect(out.reason).toBe("tool_not_enabled");
      expect(out.skipReason).toBe("tool_not_enabled");
      expect(out.proposedSavedTokens).toBe(0);
      expect(out.text).toBeUndefined();
    }
    expect(blobCount(join(dir, "blobs"))).toBe(0);
  });

  it("enforces existing minimum line and token eligibility gates", async () => {
    const engine = new RelevanceEngine(relConfig(), new ProvenanceStore(join(dir, "blobs")), [new LocalBm25LineRanker()], "shadow");
    const shortLines = Array.from({ length: 10 }, (_, i) => `short ${i}`).join("\n");
    const a = await engine.process({ tool: "shell", text: shortLines, task: "x", source: "shell" });
    expect(a.eligible).toBe(false);
    expect(a.skipReason).toBe("too_few_lines");
    expect(a.proposedSavedTokens).toBe(0);

    const manyShortLines = Array.from({ length: 90 }, (_, i) => `x${i}`).join("\n");
    const b = await engine.process({ tool: "shell", text: manyShortLines, task: "x", source: "shell" });
    expect(b.eligible).toBe(false);
    expect(b.skipReason).toBe("too_few_tokens");
    expect(b.proposedSavedTokens).toBe(0);
  });

  it("normalizes trailing empty lines before eligibility and error-guard checks", async () => {
    const cfg = relConfig({ minTokens: 10, minLines: 20 });
    const engine = new RelevanceEngine(cfg, new ProvenanceStore(join(dir, "blobs")), [new LocalBm25LineRanker()], "shadow");
    const nineteen = Array.from({ length: 19 }, (_, i) => `line ${i} routine output text`).join("\n");
    const noNewline = await engine.process({ tool: "shell", text: nineteen, task: "x", source: "shell" });
    const trailing = await engine.process({ tool: "shell", text: `${nineteen}\n\n`, task: "x", source: "shell" });
    expect(noNewline.skipReason).toBe("too_few_lines");
    expect(trailing.skipReason).toBe("too_few_lines");

    const errorCfg = relConfig({ minTokens: 10, minLines: 10 });
    const errorEngine = new RelevanceEngine(errorCfg, new ProvenanceStore(join(dir, "blobs")), [new LocalBm25LineRanker()], "shadow");
    const errorLines = ["Error: boom", ...Array.from({ length: 18 }, (_, i) => `  at frame ${i}`)].join("\n");
    const errorOut = await errorEngine.process({ tool: "shell", text: `${errorLines}\n\n`, task: "x", source: "shell" });
    expect(errorOut.eligible).toBe(false);
    expect(errorOut.skipReason).toBe("error_output_guard");
  });

  it("protects head/tail, command exit status and structural lines", () => {
    const lines = [...longLines];
    lines[20] = "exit_code=0";
    lines[21] = "stdout:";
    lines[22] = "stderr:";
    lines[23] = 'import fs from "node:fs";';
    const scores = lines.map((_, i) => (i === 120 ? 1 : 0));
    const packed = packLinesByTokenBudget({ lines, scores, targetRatio: 0.4, maxRatio: 0.6, minKeep: 12, neighbour: 1, headTailGuard: 3 });
    for (const i of [20, 21, 22, 23, 0, 1, 2, lines.length - 1]) {
      expect(packed.keptIndices).toContain(i);
      expect(packed.protectedIndices).toContain(i);
    }
    expect(packed.text).toContain("exit_code=0");
    expect(packed.text).toContain("stdout:");
    expect(packed.text).toContain("stderr:");
    expect(packed.text).toContain("import fs");
    expect(packed.protectedBudgetExceeded).toBe(false);
    expect(estimateTokens(packed.text)).toBeLessThanOrEqual(packed.tokenBudget);
  });

  it("protects common error, stack-trace, diff and command-status formats", () => {
    const lines = [
      "ERROR request failed",
      '  File "x.py", line 1, in <module>',
      "    at fn (x.js:1:2)",
      "exit code: 1",
      "exit status: 0",
      "stdout: ok",
      "panic: bad state",
      "AssertionError: expected true",
      "diff --git a/x b/x",
      "@@ -1 +1 @@",
      "FAILED test_case",
      "not ok 1 - test_case",
    ];
    expect(protectedLineIndices(lines, 0)).toEqual(lines.map((_, i) => i));
  });

  it("uses rendered token estimates including separators and elision markers", async () => {
    const lines = Array.from({ length: 120 }, (_, i) => `${"x".repeat((i % 7) * 11)} line ${i} ${i === 70 ? "GLOB_TIMEOUT" : "routine output"}`);
    const scores = lines.map((_, i) => (i === 70 ? 1 : ((i * 17) % 13) / 100));
    const packed = packLinesByTokenBudget({ lines, scores, targetRatio: 0.4, maxRatio: 0.6, minKeep: 12, neighbour: 1, headTailGuard: 3 });
    const normalizedTokens = estimateTokens(lines.join("\n"));
    expect(packed.protectedBudgetExceeded).toBe(false);
    expect(estimateTokens(packed.text)).toBeLessThanOrEqual(packed.tokenBudget);
    expect(packed.tokenBudget).toBeLessThanOrEqual(Math.floor(normalizedTokens * 0.6));
    expect(packed.keptIndices).toContain(70);
    expect(packed.text).toContain("GLOB_TIMEOUT");

    const engine = new RelevanceEngine(relConfig(), new ProvenanceStore(join(dir, "blobs")), [new LocalBm25LineRanker()], "shadow");
    const out = await engine.process({ tool: "shell", text: lines.join("\n"), task: "find GLOB_TIMEOUT", source: "shell seq" });
    expect(out.reason).toBe("shadow_counterfactual");
    expect(out.keptTokens).toBeLessThanOrEqual(out.tokenBudget!);
    expect(out.proposedSavedTokens).toBe(out.originalTokens - out.keptTokens!);
    expect(out.proposedSavedTokens).toBeGreaterThan(0);
  });

  it("ignores trailing empty lines in the packer and empty input returns empty output", () => {
    const text = `${longLines.join("\n")}\n\n\n`;
    expect(normalizeLines(text)).toHaveLength(longLines.length);
    expect(normalizeLines("")).toEqual([]);
    const lines = normalizeLines(text);
    const scores = lines.map((_, i) => (i === 100 ? 1 : 0.01));
    const packed = packLinesByTokenBudget({ lines, scores, targetRatio: 0.4, maxRatio: 0.6, minKeep: 12, neighbour: 1, headTailGuard: 3 });
    expect(packed.tokenBudget).toBeLessThanOrEqual(Math.floor(estimateTokens(lines.join("\n")) * 0.6));
    expect(estimateTokens(packed.text)).toBeLessThanOrEqual(packed.tokenBudget);
    expect(packed.keptIndices).toContain(100);
    expect(packed.text).toContain("GLOB_TIMEOUT");

    const empty = packLinesByTokenBudget({ lines: [], scores: [], targetRatio: 0.4, maxRatio: 0.6, minKeep: 12, neighbour: 1, headTailGuard: 3 });
    expect(empty).toEqual({
      text: "",
      keptLines: 0,
      keptIndices: [],
      keepBudget: 0,
      protectedIndices: [],
      tokenBudget: 0,
      protectedBudgetExceeded: false,
    });
  });

  it("honors minKeepLines and neighbour preference within the rendered token budget", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i} routine output text`);
    const scores = lines.map((_, i) => (i === 100 ? 1 : 0.01));
    const minKeepPacked = packLinesByTokenBudget({ lines, scores, targetRatio: 0.1, maxRatio: 0.6, minKeep: 50, neighbour: 1, headTailGuard: 3 });
    expect(minKeepPacked.keptLines).toBeGreaterThanOrEqual(50);
    expect(estimateTokens(minKeepPacked.text)).toBeLessThanOrEqual(minKeepPacked.tokenBudget);

    const zeroScores = lines.map((_, i) => (i === 100 ? 1 : 0));
    const noNeighbour = packLinesByTokenBudget({ lines, scores: zeroScores, targetRatio: 0.4, maxRatio: 0.6, minKeep: 12, neighbour: 0, headTailGuard: 3 });
    const withNeighbour = packLinesByTokenBudget({ lines, scores: zeroScores, targetRatio: 0.4, maxRatio: 0.6, minKeep: 12, neighbour: 1, headTailGuard: 3 });
    expect(withNeighbour.keptIndices).toContain(99);
    expect(withNeighbour.keptIndices).toContain(101);
    expect(noNeighbour.keptIndices).not.toContain(99);
    expect(noNeighbour.keptIndices).not.toContain(101);
    expect(estimateTokens(withNeighbour.text)).toBeLessThanOrEqual(withNeighbour.tokenBudget);
  });

  it("preserves v0.1.1 legacy packing behavior in enforce mode", async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i} unique routine output`);
    const scores = lines.map((_, i) => (i === 100 ? 1 : 0.01));
    const ranker: LineRanker = {
      id: "local-bm25",
      costModel: { usdPerMillionInputTokens: 0, p50Ms: 1 },
      async score(req) {
        return req.items.map((item) => scores[lines.indexOf(item)] ?? 0.01);
      },
    };
    const cfg = RelevanceConfigSchema.parse({
      mode: "enforce",
      tools: ["shell"],
      minTokens: 100,
      minLines: 20,
      targetRatio: 0.4,
      maxRatio: 0.6,
      minKeepLines: 12,
      neighbour: 1,
      headTailGuard: 3,
      timeoutMs: 250,
      maxCacheEntries: 16,
    });
    const store = new ProvenanceStore(join(dir, "enforce-blobs"));
    const engine = new RelevanceEngine(cfg, store, [ranker], "enforce", { allowStorage: true });
    const out = await engine.process({ tool: "shell", text: lines.join("\n"), task: "find line 100", source: "shell" });
    expect(out.changed).toBe(true);
    expect(out.reason).toBe("compressed");
    const legacy = packLines({ lines, scores, targetRatio: 0.4, maxRatio: 0.6, minKeep: 12, neighbour: 1, headTailGuard: 3 });
    const originalSet = new Set(lines);
    const keptOriginalLines = out.text!.split("\n").filter((line) => originalSet.has(line)).length;
    expect(keptOriginalLines).toBe(legacy.keptLines);
    expect(out.keptTokens).toBe(estimateTokens(out.text!));
    expect(out.protectedLines).toBeUndefined();
    expect(store.has(out.sha256!)).toBe(true);
  });

  it("omits protected_lines in enforce mode when legacy packing drops a structural line", async () => {
    const lines = Array.from({ length: 200 }, (_, i) => (i === 100 ? "ERROR critical failure" : `line ${i} routine output`));
    const ranker: LineRanker = {
      id: "local-bm25",
      costModel: { usdPerMillionInputTokens: 0, p50Ms: 1 },
      async score(req) {
        return req.items.map(() => 0);
      },
    };
    const cfg = RelevanceConfigSchema.parse({
      mode: "enforce",
      tools: ["shell"],
      minTokens: 100,
      minLines: 20,
      targetRatio: 0.4,
      maxRatio: 0.6,
      minKeepLines: 12,
      neighbour: 1,
      headTailGuard: 3,
      timeoutMs: 250,
      maxCacheEntries: 16,
    });
    const store = new ProvenanceStore(join(dir, "enforce-zero-scores"));
    const out = await new RelevanceEngine(cfg, store, [ranker], "enforce", { allowStorage: true }).process({
      tool: "shell",
      text: lines.join("\n"),
      task: "x",
      source: "shell",
    });
    expect(out.changed).toBe(true);
    expect(out.text).not.toContain("ERROR critical failure");
    expect(out.protectedLines).toBeUndefined();
    expect(store.has(out.sha256!)).toBe(true);
  });

  it("records shadow eligibility, proposed savings, protected lines, token budget and costs without storing", async () => {
    const store = new ProvenanceStore(join(dir, "blobs"));
    const engine = new RelevanceEngine(relConfig(), store, [new LocalBm25LineRanker()], "shadow");
    const out = await engine.process({ tool: "shell", text: longLines.join("\n"), task: "find GLOB_TIMEOUT", source: "shell seq" });
    expect(out.changed).toBe(false);
    expect(out.text).toBeUndefined();
    expect(out.shadow).toBe(true);
    expect(out.eligible).toBe(true);
    expect(out.skipReason).toBeUndefined();
    expect(out.proposedSavedTokens).toBe(out.originalTokens - out.keptTokens!);
    expect(out.proposedSavedTokens).toBeGreaterThan(0);
    expect(out.keptTokens).toBeLessThanOrEqual(out.tokenBudget!);
    expect(out.estimatedCostUsd).toBe(0);
    expect(out.modeledCostUsd).toBe(0);
    expect(out.attemptedCostUsd).toBe(0);
    expect(out.actualCostUsd).toBe(0);
    expect(out.protectedLines).toBeGreaterThan(0);
    expect(out.tokenBudget).toBeGreaterThan(0);
    expect(out.ratio).toBeLessThan(1);
    expect(blobCount(store.dir)).toBe(0);
  });

  it("distinguishes modeled, attempted and actual costs for calls, cache hits and open circuits", async () => {
    const cfg = relConfig({ timeoutMs: 20 });
    let okCalls = 0;
    const okRanker: LineRanker = {
      id: "local-bm25",
      costModel: { usdPerMillionInputTokens: 10, p50Ms: 1 },
      async score(req) {
        okCalls++;
        return req.items.map((_, i) => (i === 100 ? 1 : 0.01));
      },
    };
    const okEngine = new RelevanceEngine(cfg, new ProvenanceStore(join(dir, "cost-ok")), [okRanker], "shadow");
    const first = await okEngine.process({ tool: "shell", text: longLines.join("\n"), task: "find GLOB_TIMEOUT", source: "shell" });
    const expected = (first.originalTokens * 10) / 1_000_000;
    expect(first.modeledCostUsd).toBeCloseTo(expected, 10);
    expect(first.attemptedCostUsd).toBeCloseTo(expected, 10);
    expect(first.estimatedCostUsd).toBeCloseTo(expected, 10);
    expect(first.actualCostUsd).toBeUndefined();
    const cached = await okEngine.process({ tool: "shell", text: longLines.join("\n"), task: "find GLOB_TIMEOUT", source: "shell" });
    expect(cached.cacheHit).toBe(true);
    expect(cached.modeledCostUsd).toBeCloseTo(expected, 10);
    expect(cached.attemptedCostUsd).toBe(0);
    expect(cached.estimatedCostUsd).toBe(0);
    expect(cached.actualCostUsd).toBe(0);
    expect(okCalls).toBe(1);

    let failingCalls = 0;
    const failingRanker: LineRanker = {
      id: "local-bm25",
      costModel: { usdPerMillionInputTokens: 10, p50Ms: 1 },
      async score() {
        failingCalls++;
        throw new Error("boom");
      },
    };
    const failingEngine = new RelevanceEngine(cfg, new ProvenanceStore(join(dir, "cost-fail")), [failingRanker], "shadow");
    for (let i = 0; i < 3; i++) {
      const out = await failingEngine.process({ tool: "shell", text: longLines.join("\n"), task: "find GLOB_TIMEOUT", source: "shell" });
      expect(out.reason).toBe("ranker_fallback");
      expect(out.attemptedCostUsd).toBeCloseTo(expected, 10);
      expect(out.actualCostUsd).toBeUndefined();
    }
    const circuitOpen = await failingEngine.process({ tool: "shell", text: longLines.join("\n"), task: "find GLOB_TIMEOUT", source: "shell" });
    expect(circuitOpen.reason).toBe("ranker_fallback");
    expect(circuitOpen.modeledCostUsd).toBeCloseTo(expected, 10);
    expect(circuitOpen.attemptedCostUsd).toBe(0);
    expect(circuitOpen.estimatedCostUsd).toBe(0);
    expect(circuitOpen.actualCostUsd).toBe(0);
    expect(failingCalls).toBe(3);

    const missing = await new RelevanceEngine(cfg, new ProvenanceStore(join(dir, "cost-missing")), [], "shadow").process({
      tool: "shell",
      text: longLines.join("\n"),
      task: "find GLOB_TIMEOUT",
      source: "shell",
    });
    expect(missing.reason).toBe("ranker_fallback");
    expect(missing.modeledCostUsd).toBe(0);
    expect(missing.attemptedCostUsd).toBe(0);
    expect(missing.actualCostUsd).toBe(0);

    const skipped = await okEngine.process({ tool: "read_file", text: longLines.join("\n"), task: "find GLOB_TIMEOUT", source: "read_file" });
    expect(skipped.eligible).toBe(false);
    expect(skipped.modeledCostUsd).toBe(0);
    expect(skipped.attemptedCostUsd).toBe(0);
    expect(skipped.estimatedCostUsd).toBe(0);
    expect(skipped.actualCostUsd).toBe(0);
  });

  it("preserves original output when protected lines exceed the safe shadow budget", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i} routine output`);
    const cfg = relConfig({ minTokens: 10, minLines: 5, minKeepLines: 5, headTailGuard: 5, targetRatio: 0.5, maxRatio: 0.5 });
    const out = await new RelevanceEngine(cfg, new ProvenanceStore(join(dir, "blobs")), [new LocalBm25LineRanker()], "shadow").process({
      tool: "shell",
      text: lines.join("\n"),
      task: "x",
      source: "shell",
    });
    expect(out.changed).toBe(false);
    expect(out.eligible).toBe(true);
    expect(out.skipReason).toBe("protected_budget_exceeded");
    expect(out.keptTokens).toBe(out.originalTokens);
    expect(out.proposedSavedTokens).toBe(0);
    // Token-budget assertions apply to proposed optimized output, not this unmodified fallback.
  });

  it("fails open to original output on ranker fallback", async () => {
    const engine = new RelevanceEngine(relConfig(), new ProvenanceStore(join(dir, "blobs")), [], "shadow");
    const out = await engine.process({ tool: "shell", text: longLines.join("\n"), task: "x", source: "shell" });
    expect(out.changed).toBe(false);
    expect(out.eligible).toBe(true);
    expect(out.fallback).toBe(true);
    expect(out.skipReason).toBe("ranker_fallback");
    expect(out.keptTokens).toBe(out.originalTokens);
    expect(out.proposedSavedTokens).toBe(0);
  });

  it("emits shadow observability and cost attributes in metadata-only telemetry", () => {
    const record = toRecord(
      {
        type: "relevance",
        sessionId: "session-1",
        turnId: "turn-1",
        ranker: "local-bm25",
        tool: "shell",
        originalTokens: 100,
        keptTokens: 40,
        ratio: 0.4,
        sha256: "a".repeat(64),
        fallback: false,
        cacheHit: false,
        elapsedMs: 2,
        shadow: true,
        eligible: true,
        proposedSavedTokens: 60,
        estimatedCostUsd: 0.0001,
        modeledCostUsd: 0.0002,
        attemptedCostUsd: 0.0001,
        actualCostUsd: 0.00005,
        protectedLines: 3,
        tokenBudget: 50,
        at: 123,
      },
      "installation",
    );
    expect(record.attributes["kestrel.relevance.eligible"]).toBe(true);
    expect(record.attributes["kestrel.relevance.proposed_saved_tokens"]).toBe(60);
    expect(record.attributes["kestrel.relevance.estimated_cost_usd"]).toBe(0.0001);
    expect(record.attributes["kestrel.relevance.modeled_cost_usd"]).toBe(0.0002);
    expect(record.attributes["kestrel.relevance.attempted_cost_usd"]).toBe(0.0001);
    expect(record.attributes["kestrel.relevance.actual_cost_usd"]).toBe(0.00005);
    expect(record.attributes["kestrel.relevance.protected_lines"]).toBe(3);
    expect(record.attributes["kestrel.relevance.token_budget"]).toBe(50);
    expect(JSON.stringify(record)).not.toContain("GLOB_TIMEOUT");

    const skipped = toRecord(
      {
        type: "relevance",
        sessionId: "session-1",
        turnId: "turn-1",
        ranker: "local-bm25",
        tool: "read_file",
        originalTokens: 100,
        keptTokens: 100,
        ratio: 1,
        sha256: "b".repeat(64),
        fallback: false,
        cacheHit: false,
        elapsedMs: 1,
        shadow: true,
        eligible: false,
        skipReason: "tool_not_enabled",
        proposedSavedTokens: 0,
        estimatedCostUsd: 0,
        modeledCostUsd: 0,
        attemptedCostUsd: 0,
        actualCostUsd: 0,
        protectedLines: 0,
        tokenBudget: 0,
        at: 124,
      },
      "installation",
    );
    expect(skipped.attributes["kestrel.relevance.eligible"]).toBe(false);
    expect(skipped.attributes["kestrel.relevance.skip_reason"]).toBe("tool_not_enabled");
    expect(skipped.attributes["kestrel.relevance.proposed_saved_tokens"]).toBe(0);
    expect(skipped.attributes["kestrel.relevance.actual_cost_usd"]).toBe(0);
  });

  it("keeps RelevanceOutcome additions optional for TypeScript compatibility", () => {
    const legacy: RelevanceOutcome = {
      changed: false,
      reason: "legacy",
      originalTokens: 10,
      keptTokens: 10,
      ratio: 1,
      ranker: "local-bm25",
      fallback: false,
      cacheHit: false,
      elapsedMs: 0,
      shadow: true,
    };
    expect(legacy.reason).toBe("legacy");
  });

  it("exports protectedLineIndices helper consistent with packing protection", () => {
    const lines = ["exit_code=0", ...Array.from({ length: 30 }, (_, i) => `routine ${i}`), 'import x from "y";'];
    const protectedIdx = protectedLineIndices(lines, 2);
    expect(protectedIdx).toContain(0);
    expect(protectedIdx).toContain(1);
    expect(protectedIdx).toContain(lines.length - 1);
    expect(protectedIdx).toContain(lines.length - 2);
  });
});
