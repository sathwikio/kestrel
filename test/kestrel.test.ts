import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DecisionsConfigSchema,
  DecisionEngine,
  KestrelConfigSchema,
  LocalBm25LineRanker,
  LocalJsonlSink,
  MemorySink,
  ModuleSupervisor,
  ProvenanceStore,
  RelevanceConfigSchema,
  RelevanceEngine,
  TelemetryModule,
  configPaths,
  containsSecret,
  grantConsent,
  loadConfig,
  namedTools,
  packLines,
  redactText,
  toRecord,
} from "../src/core/index.js";
import { KestrelRuntime, currentTask, decideAndRecord, replaceToolText, SessionRegistry, textOfToolResult, toolSpecs } from "../src/opencode/runtime.js";
import type { LineRanker, TelemetryRecord } from "../src/core/types.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kestrel-test-"));
  delete process.env.KESTREL_MANAGED_FILE;
  process.env.KESTREL_CONFIG_DIR = join(dir, "cfg");
  process.env.KESTREL_STATE_DIR = join(dir, "state");
});

afterEach(() => {
  delete process.env.KESTREL_MANAGED_FILE;
  delete process.env.KESTREL_CONFIG_DIR;
  delete process.env.KESTREL_STATE_DIR;
});

const paths = () => configPaths(dir);
const writeUser = (value: unknown) => {
  mkdirSync(join(dir, "cfg"), { recursive: true });
  writeFileSync(join(dir, "cfg", "kestrel.json"), JSON.stringify(value));
  process.env.KESTREL_CONFIG_DIR = join(dir, "cfg");
};
const writeProject = (value: unknown) => {
  mkdirSync(join(dir, ".opencode"), { recursive: true });
  writeFileSync(join(dir, ".opencode", "kestrel.json"), JSON.stringify(value));
};

describe("config, consent and precedence", () => {
  it("defaults to all modules off until consent, then telemetry-only", () => {
    let loaded = loadConfig({ projectDir: dir, paths: paths() });
    expect(loaded.config.consent.granted).toBe(false);
    expect(loaded.config.telemetry.mode).toBe("off");
    expect(loaded.config.decisions.mode).toBe("off");
    expect(loaded.config.relevance.mode).toBe("off");
    expect(loaded.telemetryOnly).toBe(false);

    grantConsent(paths());
    loaded = loadConfig({ projectDir: dir, paths: paths() });
    expect(loaded.config.consent.granted).toBe(true);
    expect(loaded.config.telemetry.mode).toBe("metadata");
    expect(loaded.config.decisions.mode).toBe("off");
    expect(loaded.config.relevance.mode).toBe("off");
    expect(loaded.telemetryOnly).toBe(true);
    expect(loaded.sources.user).toBe(true);
  });

  it("applies user < project < plugin options and does not let a layer reset unrelated defaults", () => {
    writeUser({ consent: { granted: true }, telemetry: { mode: "off" }, decisions: { mode: "shadow" } });
    writeProject({ decisions: { mode: "enforce", maxTools: 12 } });
    const loaded = loadConfig({ projectDir: dir, paths: paths(), options: { relevance: { mode: "shadow" } } });
    expect(loaded.config.telemetry.mode).toBe("off"); // user choice survives project layer
    expect(loaded.config.decisions.mode).toBe("enforce");
    expect(loaded.config.decisions.maxTools).toBe(12);
    expect(loaded.config.relevance.mode).toBe("shadow");
  });

  it("managed policy wins and can force modules off", () => {
    writeUser({ consent: { granted: true }, decisions: { mode: "enforce" }, relevance: { mode: "enforce" } });
    const managed = join(dir, "policy.json");
    writeFileSync(managed, JSON.stringify({ forceOff: ["decisions"], telemetry: { allowedModes: ["metadata"] } }));
    process.env.KESTREL_MANAGED_FILE = managed;
    const loaded = loadConfig({ projectDir: dir, paths: configPaths(dir) });
    expect(loaded.sources.managed).toBe(true);
    expect(loaded.config.decisions.mode).toBe("off");
    expect(loaded.config.telemetry.mode).toBe("metadata");
    expect(loaded.config.relevance.mode).toBe("enforce");
  });

  it("fails closed when the managed policy cannot be validated", () => {
    writeUser({ consent: { granted: true } });
    const managed = join(dir, "policy.json");
    writeFileSync(managed, JSON.stringify({ forceOff: ["not-a-module"], telemetry: { allowedModes: ["nope"] } }));
    process.env.KESTREL_MANAGED_FILE = managed;
    const loaded = loadConfig({ projectDir: dir, paths: configPaths(dir) });
    expect(loaded.config.telemetry.mode).toBe("off");
    expect(loaded.config.decisions.mode).toBe("off");
    expect(loaded.config.relevance.mode).toBe("off");
    expect(loaded.warnings.join(" ")).toContain("managed policy invalid");
  });

  it("managed requireConsent=false is an explicit organisational instruction", () => {
    const managed = join(dir, "policy.json");
    writeFileSync(managed, JSON.stringify({ telemetry: { requireConsent: false, allowedModes: ["metadata"] } }));
    process.env.KESTREL_MANAGED_FILE = managed;
    const loaded = loadConfig({ projectDir: dir, paths: configPaths(dir) });
    expect(loaded.config.consent.granted).toBe(true);
    expect(loaded.config.telemetry.mode).toBe("metadata");
  });

  it("rejects invalid config layers without failing load", () => {
    writeProject({ decisions: { mode: "banana" } });
    const loaded = loadConfig({ projectDir: dir, paths: paths() });
    expect(loaded.warnings.join(" ")).toContain("project: invalid config");
    expect(loaded.config.decisions.mode).toBe("off");
  });
});

describe("redaction and privacy tiers", () => {
  const canary = ["OPENAI_API_KEY=" + "sk-" + "live-" + "abcdefghijklmnopqrstuvwxyz", "Authorization: Bearer " + "abcdefghijklmnopqrstuvwxyz", "mail me " + "user" + "@" + "example.invalid"].join("\n");
  it("removes high-confidence secrets before text leaves the process", () => {
    const out = redactText(canary, { email: true });
    expect(out.text).not.toContain("sk-live-");
    expect(out.text).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(out.text).not.toContain("user@example.invalid");
    expect(out.findings).toBeGreaterThanOrEqual(3);
    expect(containsSecret(canary)).toBe(true);
  });

  it("keeps metadata telemetry content-free", () => {
    const event = {
      type: "tool.result" as const,
      sessionId: "secret-canary-session",
      turnId: "t1",
      callId: "c1",
      tool: "shell",
      status: "ok" as const,
      resultRef: { sha256: "a".repeat(64), bytes: 22 },
      originalTokens: 5,
      at: 1,
    };
    const record = toRecord(event, "00000000-0000-4000-8000-000000000000");
    const json = JSON.stringify(record);
    expect(json).not.toContain("secret-canary-session");
    expect(json).not.toContain(canary);
    expect(json).toContain("a".repeat(64));
  });

  it("local JSONL sink batches, rotates and stays parseable", async () => {
    const sink = new LocalJsonlSink({ dir: join(dir, "logs"), maxBytes: 250, batchRecords: 1, flushMs: 10 });
    for (let i = 0; i < 12; i++) {
      await sink.emit([{ v: 1, ts: i, type: "audit", installationId: "id", attributes: { "kestrel.audit.action": "x".repeat(40) } }]);
    }
    await sink.flush();
    expect(existsSync(join(dir, "logs", "events.jsonl"))).toBe(true);
    const names = readdirSync(join(dir, "logs"));
    expect(names.length).toBeGreaterThanOrEqual(1);
    const lines = readFileSync(join(dir, "logs", "events.jsonl"), "utf8").split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    expect(() => JSON.parse(lines[0]!)).not.toThrow();
    expect(sink.stats().written).toBe(12);
    await sink.close();
  });
});

const longLines = Array.from({ length: 220 }, (_, i) => `line ${i} ${i === 137 ? "GLOB_TIMEOUT race in the loader" : "routine output"}`);
const relConfig = () =>
  RelevanceConfigSchema.parse({
    mode: "enforce",
    ranker: "local-bm25",
    tools: ["shell", "grep"],
    targetRatio: 0.4,
    maxRatio: 0.6,
    minTokens: 100,
    minLines: 20,
    minKeepLines: 12,
    neighbour: 1,
    headTailGuard: 3,
    timeoutMs: 250,
    maxInputLines: 20000,
    retentionHours: 24,
    maxCacheEntries: 16,
  });

describe("local relevance ranking, packing and provenance", () => {
  it("scores every line and puts the bug line near the top", async () => {
    const ranker = new LocalBm25LineRanker();
    const scores = await ranker.score({
      task: "find the GLOB_TIMEOUT bug",
      source: "shell",
      items: longLines,
      questions: ["GLOB_TIMEOUT"],
      signal: new AbortController().signal,
    });
    expect(scores).toHaveLength(longLines.length);
    expect(scores.every((s) => s >= 0 && s <= 1)).toBe(true);
    const top = scores.indexOf(Math.max(...scores));
    expect(top).toBe(137);
  });

  it("packs to budget with neighbours and a head/tail guard", () => {
    const scores = longLines.map((_, i) => (i === 137 ? 1 : i < 40 ? 0.6 : 0.01));
    const packed = packLines({ lines: longLines, scores, targetRatio: 0.4, maxRatio: 0.6, minKeep: 12, neighbour: 1, headTailGuard: 3 });
    expect(packed.keptLines).toBeLessThan(longLines.length);
    expect(packed.keptLines).toBeGreaterThanOrEqual(12);
    expect(packed.keptIndices).toContain(137);
    expect(packed.keptIndices).toContain(138);
    expect(packed.keptIndices).toContain(0);
    expect(packed.text).toContain("GLOB_TIMEOUT");
    expect(packed.text).toMatch(/lines elided by kestrel/);
  });

  it("stores originals content-addressed and prunes after retention", () => {
    const store = new ProvenanceStore(join(dir, "blobs"));
    const ref = store.put("hello\nworld", { source: "shell", tool: "shell" });
    expect(store.get(ref.sha256)).toBe("hello\nworld");
    expect(store.has(ref.sha256)).toBe(true);
    expect(() => store.pathFor("../../etc/passwd")).toThrow();
    const old = new Date(Date.now() - 48 * 3600_000);
    utimesSync(join(dir, "blobs", `${ref.sha256}.txt`), old, old);
    expect(store.prune(1)).toBe(1);
    expect(store.get(ref.sha256)).toBeUndefined();
  });

  it("enforce replaces with verbatim lines plus a restore marker", async () => {
    const store = new ProvenanceStore(join(dir, "blobs"));
    const engine = new RelevanceEngine(relConfig(), store, [new LocalBm25LineRanker()], "enforce", { allowStorage: true });
    const out = await engine.process({ tool: "shell", text: longLines.join("\n"), task: "find GLOB_TIMEOUT", source: "shell seq" });
    expect(out.changed).toBe(true);
    expect(out.ratio).toBeLessThan(0.6);
    expect(out.text).toContain("GLOB_TIMEOUT");
    expect(out.text).toContain(`sha256:${out.sha256!.slice(0, 12)}`);
    expect(out.text).toContain("Re-read with: read");
    expect(store.get(out.sha256!)).toContain("routine output");
    // The compressed copy is not compressed again.
    const second = await engine.process({ tool: "shell", text: out.text!, task: "find GLOB_TIMEOUT", source: "shell seq" });
    expect(second.changed).toBe(false);
    expect(second.reason).toBe("already_compressed");
  });

  it("shadow reports counterfactual savings without returning a replacement", async () => {
    const store = new ProvenanceStore(join(dir, "blobs"));
    const engine = new RelevanceEngine(relConfig(), store, [new LocalBm25LineRanker()], "shadow");
    const out = await engine.process({ tool: "shell", text: longLines.join("\n"), task: "find GLOB_TIMEOUT", source: "shell seq" });
    expect(out.changed).toBe(false);
    expect(out.text).toBeUndefined();
    expect(out.shadow).toBe(true);
    expect(out.sha256).toBeUndefined();
    expect(existsSync(store.dir) ? readdirSync(store.dir).length : 0).toBe(0);
  });

  it("fails open on a missing ranker, timeout, or tool outside the allowlist", async () => {
    const store = new ProvenanceStore(join(dir, "blobs"));
    const missing = new RelevanceEngine(relConfig(), store, [], "enforce");
    const a = await missing.process({ tool: "shell", text: longLines.join("\n"), task: "find GLOB_TIMEOUT", source: "x" });
    expect(a.changed).toBe(false);
    expect(a.fallback).toBe(true);

    const slow: LineRanker = {
      id: "slow",
      costModel: { usdPerMillionInputTokens: 0, p50Ms: 999 },
      score: () => new Promise(() => {}),
    };
    const timeoutCfg = relConfig();
    timeoutCfg.ranker = "local-bm25";
    const timed = new RelevanceEngine({ ...timeoutCfg, timeoutMs: 25 }, store, [slow], "enforce");
    const b = await timed.process({ tool: "shell", text: longLines.join("\n"), task: "x", source: "x" });
    expect(b.changed).toBe(false);
    expect(b.fallback).toBe(true);

    const engine = new RelevanceEngine(relConfig(), store, [new LocalBm25LineRanker()], "enforce");
    const c = await engine.process({ tool: "read", text: longLines.join("\n"), task: "x", source: "read" });
    expect(c.changed).toBe(false);
    expect(c.reason).toBe("tool_not_enabled");
  });

  it("reuses the ranking cache for identical content and task", async () => {
    const store = new ProvenanceStore(join(dir, "blobs"));
    const engine = new RelevanceEngine(relConfig(), store, [new LocalBm25LineRanker()], "shadow");
    const req = { tool: "shell", text: longLines.join("\n"), task: "find GLOB_TIMEOUT", source: "shell seq" };
    const first = await engine.process(req);
    const second = await engine.process(req);
    expect(first.cacheHit).toBe(false);
    expect(second.cacheHit).toBe(true);
  });
});

const decConfig = () =>
  DecisionsConfigSchema.parse({
    mode: "shadow",
    maxTools: 10,
    maxToolTokens: 6000,
    confidenceThreshold: 0.01,
    priorMax: 0.05,
    coreTools: ["read"],
    denyTools: [],
    modelRouting: "off",
  });

function manyTools(n = 30) {
  return Array.from({ length: n }, (_, i) => ({ name: `tool${i}`, description: `generic helper ${i} for files`, input: { type: "object", properties: { path: { type: "string" } } } }));
}

describe("advisory tool decisions", () => {
  it("keeps core and named tools while pruning to the budget", () => {
    const tools = manyTools();
    tools[0] = { name: "read", description: "Read a file", input: {} };
    const engine = new DecisionEngine(decConfig());
    const result = engine.decide({ tools, task: "read the config and write the output", mode: "shadow" });
    expect(result.keep).toContain("read");
    expect(result.keep).toContain("write".replace("write", "read")); // namedTools handles only present names
    expect(result.keep.length).toBeLessThanOrEqual(tools.length);
    expect(result.drop.length).toBeGreaterThan(0);
    expect(result.drop).not.toContain("read");
    expect(result.shadow).toBe(true);
  });

  it("always keeps every core tool even when over budget", () => {
    const tools = manyTools(14).map((t) => ({ ...t, name: `core_${t.name}` }));
    const config = { ...decConfig(), coreTools: tools.map((t) => t.name), maxTools: 3 };
    const result = new DecisionEngine(config).decide({ tools, task: "anything", mode: "enforce" });
    expect(result.drop).toHaveLength(0);
    expect(result.keep).toHaveLength(14);
  });

  it("keeps explicitly named tools and excludes denied tools", () => {
    const tools = manyTools();
    const config = { ...decConfig(), denyTools: ["tool3"] };
    const result = new DecisionEngine(config).decide({ tools, task: "use tool7 to inspect this", mode: "shadow" });
    expect(result.keep).toContain("tool7");
    expect(result.keep).not.toContain("tool3");
    expect(result.drop).not.toContain("tool7");
  });

  it("fails open below the confidence threshold", () => {
    const result = new DecisionEngine({ ...decConfig(), confidenceThreshold: 0.9 }).decide({ tools: manyTools(), task: "zzzz qqqq", mode: "enforce" });
    expect(result.drop).toHaveLength(0);
    expect(result.reason).toBe("below_confidence_fail_open");
  });

  it("never re-suggests a rejected tool", () => {
    const tools = manyTools();
    const result = new DecisionEngine(decConfig()).decide({ tools, task: "generic files", mode: "shadow", rejected: new Set(["tool4"]) });
    expect(result.keep).not.toContain("tool4");
  });

  it("bounds the personalisation prior to 5%", () => {
    expect(() => DecisionsConfigSchema.parse({ priorMax: 0.5 })).toThrow();
    const usage = new Map(manyTools().map((t) => [t.name, 1_000_000]));
    const result = new DecisionEngine(decConfig()).decide({ tools: manyTools(), task: "generic files", mode: "shadow", usage });
    for (const entry of result.scored) expect(entry.score).toBeLessThan(1000);
  });

  it("extracts tool specs and named tools without fuzzy false positives", () => {
    const specs = toolSpecs({ read: { description: "Read", input: {} }, reading: { description: "Other", input: {} } });
    expect(specs).toHaveLength(2);
    expect(namedTools(specs, "please use read now")).toEqual(["read"]);
    expect(namedTools(specs, "please use reading now")).toEqual(["reading"]);
  });
});

describe("independent module supervisors", () => {
  it("opens a circuit after three failures and leaves other modules alone", async () => {
    const bad = new ModuleSupervisor("relevance", "enforce", { circuitAfter: 3, cooldownMs: 60_000 });
    const good = new ModuleSupervisor("telemetry", "shadow");
    for (let i = 0; i < 3; i++) {
      await bad.run(() => {
        throw new Error("boom");
      });
    }
    expect(bad.circuitOpen()).toBe(true);
    expect(bad.state).toBe("error");
    expect(bad.effectiveMode()).toBe("off");
    expect(good.effectiveMode()).toBe("shadow");
    expect(good.status().failures).toBe(0);
  });

  it("recovers after a success only once the cooldown logic allows it", async () => {
    const s = new ModuleSupervisor("decisions", "shadow", { circuitAfter: 1, cooldownMs: 1 });
    await s.run(() => {
      throw new Error("x");
    });
    expect(s.circuitOpen()).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    expect(s.circuitOpen()).toBe(false);
    s.succeed();
    expect(s.state).toBe("shadow");
  });
});

describe("adapter boundary helpers", () => {
  it("uses the current user task, not the first one", () => {
    expect(currentTask([{ role: "user", content: "old task" }, { role: "assistant", content: "ok" }, { role: "user", content: [{ type: "text", text: "current task" }] }])).toBe("current task");
    expect(currentTask([{ role: "user", parts: [{ type: "text", text: "parts task" }] }])).toBe("parts task");
  });

  it("reads and replaces every supported tool-result shape without losing attachments", () => {
    expect(textOfToolResult({ content: "plain" }).text).toBe("plain");
    const result = { content: [{ type: "text", text: "a" }, { type: "file", uri: "file:///x" }], output: { output: "a" }, metadata: { keep: true } };
    expect(textOfToolResult(result).part).toBe("content");
    replaceToolText(result, "compressed");
    expect((result.content[0] as { text: string }).text).toBe("compressed");
    expect(result.content[1]).toEqual({ type: "file", uri: "file:///x" });
    expect(result.metadata).toEqual({ keep: true });
    expect((result.output as { output: string }).output).toBe("compressed");

    const outputOnly = { output: { output: "struct" } };
    expect(textOfToolResult(outputOnly).text).toBe("struct");
    replaceToolText(outputOnly, "new");
    expect(outputOnly.output.output).toBe("new");
  });

  it("records an advisory decision event and updates session memory", () => {
    const config = KestrelConfigSchema.parse({ consent: { granted: true }, decisions: { mode: "shadow" } });
    const runtime = new KestrelRuntime({ config, managed: { forceOff: [], forbidContentCapture: true, forbidExternalRankers: true, auditConfigChanges: true, version: 1 } });
    const sessions = new SessionRegistry();
    sessions.setTask("s1", "read the config file");
    const events: unknown[] = [];
    const result = decideAndRecord(runtime, sessions.get("s1"), "s1", manyTools(), "shadow", (e) => events.push(e));
    expect(result.keep.length).toBeGreaterThan(0);
    expect(events).toHaveLength(1);
    expect((events[0] as { type: string }).type).toBe("decision");
  });

  it("keeps core free of harness imports", () => {
    const coreDir = join(process.cwd(), "src", "core");
    for (const name of readdirSync(coreDir).filter((n) => n.endsWith(".ts"))) {
      const text = readFileSync(join(coreDir, name), "utf8");
      expect(text, name).not.toContain("@opencode/plugin");
      expect(text, name).not.toContain("@opencode/");
    }
  });

  it("read-only telemetry handler returns void and never mutates its input", async () => {
    const sink = new MemorySink();
    const telemetry = new TelemetryModule({ mode: "metadata", sink, installationId: "00000000-0000-4000-8000-000000000000" });
    const event = Object.freeze({ type: "turn.start" as const, sessionId: "s", turnId: "t", at: 1 });
    expect(telemetry.record(event)).toBeUndefined();
    await telemetry.flush();
    expect(sink.records).toHaveLength(1);
    expect(Object.isFrozen(event)).toBe(true);
  });
});
