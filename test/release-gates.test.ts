import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../src/opencode/index.js";
import {
  DecisionsConfigSchema,
  KestrelConfigSchema,
  LocalBm25LineRanker,
  ProvenanceStore,
  RelevanceConfigSchema,
  RelevanceEngine,
  configPaths,
  grantConsent,
  loadConfig,
  replaceToolText,
} from "../src/core/index.js";
import type { LineRanker } from "../src/core/types.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kestrel-gates-"));
  process.env.KESTREL_CONFIG_DIR = join(root, "cfg");
  process.env.KESTREL_STATE_DIR = join(root, "state");
  delete process.env.KESTREL_MANAGED_FILE;
});
afterEach(() => {
  delete process.env.KESTREL_CONFIG_DIR;
  delete process.env.KESTREL_STATE_DIR;
  delete process.env.KESTREL_MANAGED_FILE;
});

type Ctx = ReturnType<typeof makeCtx>["ctx"];
type Harness = ReturnType<typeof makeCtx>;

function makeCtx(config: unknown, directory: string) {
  const session: Record<string, Array<(e: any) => unknown>> = {};
  const tool: Record<string, Array<(e: any) => unknown>> = {};
  const commands: any[] = [];
  const calls = { permission: 0, provider: 0, model: 0, prompt: 0 };
  const reg = () => ({ dispose: async () => {} });
  const ctx = {
    app: { name: "opencode", version: "2.6.7", channel: "test" },
    location: { directory },
    options: config,
    session: {
      hook: (name: string, fn: (e: any) => unknown) => {
        (session[name] ??= []).push(fn);
        return Promise.resolve(reg());
      },
      prompt: async () => {
        calls.prompt++;
      },
    },
    tool: {
      hook: (name: string, fn: (e: any) => unknown) => {
        (tool[name] ??= []).push(fn);
        return Promise.resolve(reg());
      },
    },
    command: {
      transform: async (fn: (editor: any) => void) => {
        fn({ add: (d: any) => commands.push(d) });
        return reg();
      },
    },
    event: {
      subscribe: async function* () {
        return;
      },
    },
    permission: {
      hook: () => {
        calls.permission++;
        throw new Error("permission hook must not be registered");
      },
    },
    provider: {
      transform: () => {
        calls.provider++;
        throw new Error("provider transform must not be called");
      },
    },
    model: {
      transform: () => {
        calls.model++;
        throw new Error("model transform must not be called");
      },
    },
    storage: { get: async () => undefined, set: async () => undefined },
  };
  return {
    ctx: ctx as any,
    calls,
    commands,
    invokeSession: async (name: string, event: any) => {
      for (const fn of session[name] ?? []) await fn(event);
    },
    invokeTool: async (name: string, event: any) => {
      for (const fn of tool[name] ?? []) await fn(event);
    },
  };
}

const baseConfig = (over: Record<string, unknown> = {}, stateDir: string) => {
  const base: any = {
    version: 1,
    consent: { granted: true },
    telemetry: { mode: "metadata", sink: { type: "local" }, local: { dir: join(stateDir, "logs"), batchRecords: 1, flushMs: 5 } },
    decisions: { mode: "off" },
    relevance: { mode: "off" },
  };
  const merged = { ...base, ...over };
  for (const key of ["consent", "telemetry", "decisions", "relevance"]) merged[key] = { ...base[key], ...(over[key] as any) };
  return KestrelConfigSchema.parse(merged);
};

async function start(over: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(root, "proj-"));
  const state = join(dir, "state");
  const config = baseConfig(over, state);
  const h = makeCtx(config, dir);
  const dispose = await (plugin as any).setup(h.ctx);
  return { dir, state, config, h, dispose: async () => dispose?.() };
}
function records(state: string) {
  const file = join(state, "logs", "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
function blobs(state: string) {
  for (const dir of [join(state, "blobs"), join(state, "logs", "blobs")]) {
    if (existsSync(dir)) return readdirSync(dir).filter((f) => f.endsWith(".txt"));
  }
  return [];
}
const contextEvent = (count = 12) => ({
  sessionID: "gate-session",
  model: { providerID: "native-provider", id: "native-model" },
  messages: [{ role: "user", content: "debug helper 1 GLOB_TIMEOUT loader race" }],
  tools: Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`tool${i}`, { description: `helper ${i}`, input: { type: "object", properties: { path: { type: "string" } } } }]),
  ),
});
const longText = Array.from({ length: 200 }, (_, i) => `line ${i} ${i === 100 ? "GLOB_TIMEOUT critical assertion failure" : "routine output"}`).join("\n");
const resultEvent = () => ({
  sessionID: "gate-session",
  tool: "shell",
  id: "call_1",
  status: "completed",
  input: { command: "seq 1 200" },
  result: { content: [{ type: "text", text: longText }], output: { output: longText }, metadata: { keep: true } },
});

describe("GATE 1 — explicit consent and privacy", () => {
  it("defaults off, grants telemetry without storage consent, and downgrades unimplemented capture", () => {
    const dir = mkdtempSync(join(root, "consent-"));
    let loaded = loadConfig({ projectDir: dir, paths: configPaths(dir) });
    expect([loaded.config.telemetry.mode, loaded.config.decisions.mode, loaded.config.relevance.mode]).toEqual(["off", "off", "off"]);
    expect(loaded.config.consent.originalOutput).toBe(false);
    grantConsent(configPaths(dir));
    loaded = loadConfig({ projectDir: dir, paths: configPaths(dir) });
    expect(loaded.config.telemetry.mode).toBe("metadata");
    expect(loaded.config.consent.originalOutput).toBe(false);
    grantConsent(configPaths(dir), new Date(), { originalOutput: true });
    expect(loadConfig({ projectDir: dir, paths: configPaths(dir) }).config.consent.originalOutput).toBe(true);

    const redacted = loadConfig({ projectDir: dir, paths: configPaths(dir), options: { consent: { granted: true }, telemetry: { mode: "redacted" } } });
    expect(redacted.config.telemetry.mode).toBe("metadata");
    expect(redacted.warnings.join(" ")).toContain("not implemented");
  });

  it("writes no telemetry before consent and keeps metadata content-free", async () => {
    const off = await start({ consent: { granted: false } });
    await off.h.invokeTool("execute.after", resultEvent());
    expect(records(off.state)).toHaveLength(0);
    expect(blobs(off.state)).toHaveLength(0);
    await off.dispose();

    const on = await start({ telemetry: { mode: "metadata" } });
    await on.h.invokeTool("execute.after", resultEvent());
    await on.dispose();
    const text = JSON.stringify(records(on.state));
    expect(text).not.toContain("GLOB_TIMEOUT");
    expect(text).not.toContain("seq 1 200");
    expect(text).toContain("kestrel.tool.result_sha256");
  });
});

describe("GATE 2 — all eight module configurations", () => {
  const relevanceBase = { tools: ["shell"], minTokens: 50, minLines: 20, targetRatio: 0.4, maxRatio: 0.6, timeoutMs: 250 };
  const cases: Array<{ name: string; over: Record<string, unknown>; run: (h: Harness) => Promise<void>; assert: (ctx: { records: any[]; event: any; before: string; state: string }) => void }> = [
    {
      name: "telemetry off",
      over: { telemetry: { mode: "off" } },
      run: async (h, event) => h.invokeTool("execute.after", event),
      assert: ({ records }) => expect(records).toHaveLength(0),
    },
    {
      name: "telemetry metadata",
      over: { telemetry: { mode: "metadata" } },
      run: async (h, event) => h.invokeTool("execute.after", event),
      assert: ({ records }) => expect(records.length).toBeGreaterThan(0),
    },
    {
      name: "decisions off",
      over: { decisions: { mode: "off" } },
      run: async (h, event) => h.invokeSession("context", event),
      assert: ({ event, records }) => {
        expect(Object.keys(event.tools)).toHaveLength(12);
        expect(records.some((r) => r.type === "decision")).toBe(false);
      },
    },
    {
      name: "decisions shadow",
      over: { decisions: { mode: "shadow" } },
      run: async (h, event) => h.invokeSession("context", event),
      assert: ({ event, records }) => {
        expect(Object.keys(event.tools)).toHaveLength(12);
        expect(records.some((r) => r.type === "decision" && r.attributes["kestrel.decision.shadow"] === true)).toBe(true);
      },
    },
    {
      name: "decisions enforce",
      over: { decisions: { mode: "enforce", allowPruning: true, maxTools: 6, confidenceThreshold: 0.001, coreTools: ["read"] } },
      run: async (h, event) => h.invokeSession("context", event),
      assert: ({ event, records }) => {
        expect(Object.keys(event.tools).length).toBeLessThan(12);
        expect(records.some((r) => r.type === "decision" && r.attributes["kestrel.decision.shadow"] === false)).toBe(true);
      },
    },
    {
      name: "relevance off",
      over: { relevance: { mode: "off" } },
      run: async (h, event) => h.invokeTool("execute.after", event),
      assert: ({ event, before, records }) => {
        expect(event.result.content[0].text).toBe(before);
        expect(records.some((r) => r.type === "relevance")).toBe(false);
      },
    },
    {
      name: "relevance shadow",
      over: { relevance: { mode: "shadow", ...relevanceBase } },
      run: async (h, event) => h.invokeTool("execute.after", event),
      assert: ({ event, before, records, state }) => {
        expect(event.result.content[0].text).toBe(before);
        expect(records.some((r) => r.type === "relevance" && r.attributes["kestrel.relevance.shadow"] === true)).toBe(true);
        expect(blobs(state)).toHaveLength(0);
      },
    },
    {
      name: "relevance enforce",
      over: { consent: { granted: true, originalOutput: true }, relevance: { mode: "enforce", ...relevanceBase } },
      run: async (h, event) => h.invokeTool("execute.after", event),
      assert: ({ event, before, records, state }) => {
        expect(event.result.content[0].text.length).toBeLessThan(before.length);
        expect(event.result.content[0].text).toContain("elided by kestrel");
        const enforced = records.find((r) => r.type === "relevance" && r.attributes["kestrel.relevance.shadow"] === false);
        expect(enforced).toBeDefined();
        expect(enforced!.attributes["kestrel.relevance.protected_lines"]).toBeUndefined();
        expect(blobs(state).length).toBe(1);
      },
    },
  ];

  for (const testCase of cases) {
    it(`mode: ${testCase.name}`, async () => {
      const run = await start(testCase.over);
      const event = testCase.name.startsWith("decisions") ? contextEvent() : resultEvent();
      const before = event.result?.content?.[0]?.text;
      await testCase.run(run.h, event);
      await run.dispose();
      testCase.assert({ event, before, records: records(run.state), state: run.state });
    });
  }

  it("keeps modules independent when one is off", async () => {
    const run = await start({ decisions: { mode: "off" }, relevance: { mode: "shadow", ...relevanceBase } });
    await run.h.invokeSession("context", contextEvent());
    await run.h.invokeTool("execute.after", resultEvent());
    await run.dispose();
    const rs = records(run.state);
    expect(rs.some((r) => r.type === "decision")).toBe(false);
    expect(rs.some((r) => r.type === "relevance")).toBe(true);
  });
});

describe("GATE 3 — zero mutations in shadow mode", () => {
  it("does not touch tools, results, metadata, or the blob store", async () => {
    const run = await start({
      decisions: { mode: "shadow" },
      relevance: { mode: "shadow", tools: ["shell"], minTokens: 50, minLines: 20 },
    });
    const context = contextEvent();
    const contextBefore = structuredClone(context);
    await run.h.invokeSession("context", context);
    expect(context).toEqual(contextBefore);

    const event = resultEvent();
    const before = structuredClone(event);
    await run.h.invokeTool("execute.after", event);
    expect(event).toEqual(before);
    expect(blobs(run.state)).toHaveLength(0);
    await run.dispose();

    const rs = records(run.state);
    expect(rs.some((r) => r.type === "relevance" && r.attributes["kestrel.relevance.shadow"] === true)).toBe(true);
    expect(rs.some((r) => r.type === "decision" && r.attributes["kestrel.decision.shadow"] === true)).toBe(true);
  });

  it("records shadow eligibility, proposed savings, skip reasons and estimated cost without mutation", async () => {
    const run = await start({ relevance: { mode: "shadow", tools: ["shell"], minTokens: 50, minLines: 20, targetRatio: 0.4, maxRatio: 0.6 } });
    await run.h.invokeSession("context", contextEvent());
    const okEvent = resultEvent();
    const before = structuredClone(okEvent);
    await run.h.invokeTool("execute.after", okEvent);
    expect(okEvent).toEqual(before);
    const skipped = { ...resultEvent(), tool: "read_file", id: "call_2" };
    await run.h.invokeTool("execute.after", skipped);
    await run.dispose();
    const rel = records(run.state).filter((r) => r.type === "relevance");
    expect(rel).toHaveLength(2);
    expect(rel[0].attributes["kestrel.relevance.eligible"]).toBe(true);
    expect(rel[0].attributes["kestrel.relevance.proposed_saved_tokens"]).toBeGreaterThan(0);
    expect(rel[0].attributes["kestrel.relevance.estimated_cost_usd"]).toBe(0);
    expect(rel[0].attributes["kestrel.relevance.modeled_cost_usd"]).toBe(0);
    expect(rel[0].attributes["kestrel.relevance.attempted_cost_usd"]).toBe(0);
    expect(rel[0].attributes["kestrel.relevance.actual_cost_usd"]).toBe(0);
    expect(rel[0].attributes["kestrel.relevance.kept_tokens"]).toBeLessThanOrEqual(rel[0].attributes["kestrel.relevance.token_budget"] as number);
    expect(rel[0].attributes["kestrel.relevance.skip_reason"]).toBeUndefined();
    expect(rel[1].attributes["kestrel.relevance.eligible"]).toBe(false);
    expect(rel[1].attributes["kestrel.relevance.skip_reason"]).toBe("tool_not_enabled");
    expect(rel[1].attributes["kestrel.relevance.proposed_saved_tokens"]).toBe(0);
    expect(rel[1].attributes["kestrel.relevance.actual_cost_usd"]).toBe(0);
    expect(blobs(run.state)).toHaveLength(0);
  });

  it("enforce without allowPruning is advisory and does not prune", async () => {
    const run = await start({ decisions: { mode: "enforce", allowPruning: false, maxTools: 4, confidenceThreshold: 0.001 } });
    const event = contextEvent();
    const before = structuredClone(event);
    await run.h.invokeSession("context", event);
    expect(event).toEqual(before);
    await run.dispose();
    const decision = records(run.state).find((r) => r.type === "decision");
    expect(decision.attributes["kestrel.decision.shadow"]).toBe(true);
  });
});

describe("GATE 4 — fail-open and fault isolation", () => {
  it("leaves results unchanged when the ranker throws, times out, or storage fails", async () => {
    const cfg = RelevanceConfigSchema.parse({ mode: "enforce", tools: ["shell"], minTokens: 50, minLines: 20, timeoutMs: 20, targetRatio: 0.4, maxRatio: 0.6 });
    const store = new ProvenanceStore(join(root, "failblob"));
    const broken: LineRanker = { id: "local-bm25", costModel: { usdPerMillionInputTokens: 0, p50Ms: 0 }, score: async () => { throw new Error("boom"); } };
    const out = await new RelevanceEngine(cfg, store, [broken], "enforce", { allowStorage: true }).process({ tool: "shell", text: longText, task: "GLOB_TIMEOUT", source: "shell" });
    expect(out.changed).toBe(false);
    expect(out.fallback).toBe(true);

    const throwingStore = new ProvenanceStore(join(root, "failstore"));
    throwingStore.put = () => { throw new Error("disk full"); };
    const out2 = await new RelevanceEngine(cfg, throwingStore, [new LocalBm25LineRanker()], "enforce", { allowStorage: true }).process({ tool: "shell", text: longText, task: "GLOB_TIMEOUT", source: "shell" });
    expect(out2.changed).toBe(false);
    expect(out2.reason).toBe("storage_error");
  });

  it("isolates a broken module from the others", async () => {
    const run = await start({ decisions: { mode: "shadow" }, relevance: { mode: "shadow", tools: ["shell"], minTokens: 50, minLines: 20 } });
    // Force the decision hook to fail by handing it a tool catalog whose getter throws.
    const hostile = contextEvent();
    Object.defineProperty(hostile.tools, "tool0", { enumerable: true, get() { throw new Error("catalog failure"); } });
    await run.h.invokeSession("context", hostile);
    const event = resultEvent();
    await run.h.invokeTool("execute.after", event);
    await run.dispose();
    expect(records(run.state).some((r) => r.type === "relevance")).toBe(true);
    expect(blobs(run.state)).toHaveLength(0);
  });
});

describe("GATE 5 — critical information retention", () => {
  const cfg = RelevanceConfigSchema.parse({ mode: "enforce", tools: ["shell"], minTokens: 50, minLines: 20, targetRatio: 0.4, maxRatio: 0.6, minKeepLines: 12, headTailGuard: 5, neighbour: 1 });
  it("keeps critical lines at head, middle and tail verbatim", async () => {
    const lines = Array.from({ length: 260 }, (_, i) => `routine ${i}`);
    lines[0] = "CRITICAL_HEAD assertion failed";
    lines[130] = "CRITICAL_MIDDLE GLOB_TIMEOUT";
    lines[259] = "CRITICAL_TAIL traceback end";
    const store = new ProvenanceStore(join(root, "crit"));
    const out = await new RelevanceEngine(cfg, store, [new LocalBm25LineRanker()], "enforce", { allowStorage: true }).process({ tool: "shell", text: lines.join("\n"), task: "GLOB_TIMEOUT assertion failure", source: "shell" });
    expect(out.changed).toBe(true);
    for (const marker of ["CRITICAL_HEAD", "CRITICAL_MIDDLE", "CRITICAL_TAIL"]) expect(out.text).toContain(marker);
    expect(store.get(out.sha256!)).toContain("CRITICAL_MIDDLE");
  });

  it("never compresses errors, diffs, reads, or already compressed output", async () => {
    const store = new ProvenanceStore(join(root, "guards"));
    const engine = new RelevanceEngine(cfg, store, [new LocalBm25LineRanker()], "enforce", { allowStorage: true });
    const error = ["Traceback (most recent call last):", ...Array.from({ length: 12 }, (_, i) => `  at frame ${i}`)].join("\n");
    expect((await engine.process({ tool: "shell", text: error, task: "fix", source: "shell" })).reason).toBe("too_few_lines");
    const diff = ["diff --git a/x b/x", ...Array.from({ length: 120 }, (_, i) => `+added line ${i}`)].join("\n");
    expect((await engine.process({ tool: "shell", text: diff, task: "fix", source: "shell" })).reason).toBe("diff_guard");
    expect((await engine.process({ tool: "read", text: longText, task: "fix", source: "read" })).reason).toBe("tool_not_enabled");
    const first = await engine.process({ tool: "shell", text: longText, task: "GLOB_TIMEOUT", source: "shell" });
    expect(first.changed).toBe(true);
    expect((await engine.process({ tool: "shell", text: first.text!, task: "GLOB_TIMEOUT", source: "shell" })).reason).toBe("already_compressed");
  });
});

describe("GATE 6 — explicit consent for original output storage", () => {
  const cfg = RelevanceConfigSchema.parse({ mode: "enforce", tools: ["shell"], minTokens: 50, minLines: 20, targetRatio: 0.4, maxRatio: 0.6 });
  it("fails open without storage consent and never stores in shadow", async () => {
    const noConsent = new ProvenanceStore(join(root, "noconsent"));
    const out = await new RelevanceEngine(cfg, noConsent, [new LocalBm25LineRanker()], "enforce").process({ tool: "shell", text: longText, task: "GLOB_TIMEOUT", source: "shell" });
    expect(out.changed).toBe(false);
    expect(out.reason).toBe("storage_consent_required");
    expect(blobs(join(root, "noconsent"))).toHaveLength(0);

    const shadow = new ProvenanceStore(join(root, "shadowstore"));
    const s = await new RelevanceEngine({ ...cfg, mode: "shadow" }, shadow, [new LocalBm25LineRanker()], "shadow", { allowStorage: true }).process({ tool: "shell", text: longText, task: "GLOB_TIMEOUT", source: "shell" });
    expect(s.changed).toBe(false);
    expect(s.sha256).toBeUndefined();
    expect(blobs(join(root, "shadowstore"))).toHaveLength(0);
  });

  it("stores and restores only with explicit consent", async () => {
    const store = new ProvenanceStore(join(root, "yesconsent"));
    const out = await new RelevanceEngine(cfg, store, [new LocalBm25LineRanker()], "enforce", { allowStorage: true }).process({ tool: "shell", text: longText, task: "GLOB_TIMEOUT", source: "shell" });
    expect(out.changed).toBe(true);
    expect(store.get(out.sha256!)).toBe(longText);
  });
});

describe("GATE 7 — native models, providers and permissions preserved", () => {
  it("registers no permission/provider/model transforms and leaves opencode.json untouched", async () => {
    const run = await start({ decisions: { mode: "enforce", allowPruning: true }, relevance: { mode: "shadow" } });
    const configPath = join(run.dir, "opencode.json");
    writeFileSync(configPath, JSON.stringify({ model: "native-provider/native-model", permission: { bash: "ask" } }, null, 2));
    const before = readFileSync(configPath, "utf8");
    await run.h.invokeSession("context", contextEvent());
    await run.h.invokeTool("execute.after", resultEvent());
    await run.dispose();
    expect(run.h.calls.permission).toBe(0);
    expect(run.h.calls.provider).toBe(0);
    expect(run.h.calls.model).toBe(0);
    expect(readFileSync(configPath, "utf8")).toBe(before);
  });

  it("contains no permission/provider/model/http override hooks in the adapter", () => {
    const text = readFileSync(join(process.cwd(), "src", "opencode", "index.ts"), "utf8");
    for (const forbidden of ["permission.hook", "provider.transform", "model.transform", "http.request", "experimental.model.resolve"]) {
      expect(text, forbidden).not.toContain(forbidden);
    }
  });
});

describe("GATE 9 — repository security and documentation", () => {
  const repoFiles = () => {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", "dist", ".git"].includes(entry.name)) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|mjs|js|json|md|txt)$/.test(entry.name) && !entry.name.endsWith(".tgz")) out.push(path);
      }
    };
    walk(process.cwd());
    return out;
  };

  it("has no credentials or secret material", () => {
    const patterns = [/fw_[A-Za-z0-9]{20,}/, /\bsk-[A-Za-z0-9_-]{16,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/];
    for (const file of repoFiles()) {
      if (file.includes(`${join(process.cwd(), "test")}`)) continue; // synthetic canaries are fixtures
      const text = readFileSync(file, "utf8");
      for (const pattern of patterns) expect(pattern.test(text), `${file} matched ${pattern}`).toBe(false);
    }
  });

  it("has no network client, no publish script, and a protective .gitignore", () => {
    const src = readdirSync(join(process.cwd(), "src", "core")).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(join(process.cwd(), "src", "core", f), "utf8")).join("\n");
    expect(src).not.toMatch(/\bfetch\(|node:https|node:net/);
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
    expect(JSON.stringify(pkg.scripts)).not.toContain("publish");
    const ignore = readFileSync(join(process.cwd(), ".gitignore"), "utf8");
    for (const entry of ["node_modules", "dist", "*.tgz", ".state"]) expect(ignore).toContain(entry);
  });

  it("documents the resolved advisory/pruning and storage-consent semantics", () => {
    const readme = readFileSync(join(process.cwd(), "README.md"), "utf8");
    expect(readme).toContain("allowPruning");
    expect(readme).toContain("original-output storage");
    expect(readme).toContain("Telemetry-only");
    expect(readme).not.toMatch(/redacted.*implemented/i);
  });
});
