import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { KestrelConfig, ManagedPolicy } from "../core/config.js";
import { configPaths, effectiveTelemetryMode, grantConsent, loadConfig, revokeConsent } from "../core/config.js";
import { DecisionEngine, namedTools, type ToolSpec } from "../core/decisions.js";
import { LocalBm25LineRanker } from "../core/bm25.js";
import { MemorySink, LocalJsonlSink, TelemetryModule } from "../core/telemetry.js";
import { ProvenanceStore, RelevanceEngine } from "../core/relevance.js";
import { ModuleSupervisor } from "../core/supervisor.js";
import type { KestrelEvent, TelemetrySink, Usage } from "../core/types.js";
import { estimateTokens, installationId as makeInstallationId, sha256 } from "../core/util.js";

export interface RuntimeHandle {
  id: string;
  version: string;
  dispose: () => Promise<void>;
}

export interface KestrelRuntimeOptions {
  config?: KestrelConfig;
  managed?: ManagedPolicy;
  options?: Record<string, unknown>;
  projectDir?: string;
  telemetry?: TelemetryModule;
  decisions?: DecisionEngine;
  relevance?: RelevanceEngine;
  supervisors?: {
    telemetry: ModuleSupervisor;
    decisions: ModuleSupervisor;
    relevance: ModuleSupervisor;
  };
  store?: ProvenanceStore;
  stateDir?: string;
  warnings?: string[];
}

export interface KestrelStatus {
  version: string;
  consentRequired: boolean;
  telemetryOnly: boolean;
  modules: ReturnType<ModuleSupervisor["status"]>[];
  warnings: string[];
  capabilities: Record<string, string>;
  sinks: { telemetry: string; blobStore: string };
  consent: { granted: boolean; originalOutput: boolean };
}

/** Composition root: no harness imports, used by the OpenCode adapter and by tests/evals. */
export class KestrelRuntime {
  #config: KestrelConfig;
  #managed: ManagedPolicy;
  readonly #projectDir?: string;
  readonly #options?: Record<string, unknown>;
  readonly telemetry: TelemetryModule;
  readonly decisions: DecisionEngine;
  readonly relevance: RelevanceEngine;
  readonly supervisors: NonNullable<KestrelRuntimeOptions["supervisors"]>;
  readonly store: ProvenanceStore;
  readonly warnings: string[];
  readonly paths: ReturnType<typeof configPaths>;
  #disposed = false;

  constructor(opts: KestrelRuntimeOptions = {}) {
    this.paths = configPaths(opts.projectDir);
    this.#projectDir = opts.projectDir;
    this.#options = opts.options;
    const loaded = opts.config
      ? { config: opts.config, managed: opts.managed!, warnings: opts.warnings ?? [], consentRequired: true, telemetryOnly: false, sources: { defaults: true, user: false, project: false, options: false, managed: false } }
      : loadConfig({ options: opts.options, projectDir: opts.projectDir, paths: this.paths });
    this.#config = loaded.config;
    this.#managed = loaded.managed;
    this.warnings = loaded.warnings;
    this.store = opts.store ?? new ProvenanceStore(this.config.telemetry.local.dir ? `${this.config.telemetry.local.dir}/blobs` : this.paths.blobDir);
    try { this.store.prune(this.config.relevance.retentionHours); } catch { /* retention is best effort */ }
    const telemetryMode = effectiveTelemetryMode(this.config);
    const sink: TelemetrySink | undefined = opts.telemetry || telemetryMode === "off" ? undefined : makeSink(this.config);
    this.telemetry = opts.telemetry ?? new TelemetryModule({ mode: telemetryMode, sink, installationId: telemetryMode === "off" ? "" : installationIdFor(this.config) });
    this.decisions = opts.decisions ?? new DecisionEngine(this.config.decisions);
    const mode = this.config.relevance.mode;
    this.relevance = opts.relevance ?? new RelevanceEngine(this.config.relevance, this.store, [new LocalBm25LineRanker()], mode, { allowStorage: this.config.consent.originalOutput === true });
    if (this.config.decisions.mode === "enforce" && !this.config.decisions.allowPruning) {
      this.warnings.push("decisions.mode=enforce without decisions.allowPruning: advisory only (no catalog mutation)");
    }
    if (this.config.relevance.mode === "enforce" && !this.config.consent.originalOutput) {
      this.warnings.push("relevance.mode=enforce without consent.originalOutput: fail-open (no compression, no storage)");
    }
    this.supervisors = opts.supervisors ?? {
      telemetry: new ModuleSupervisor("telemetry", this.config.telemetry.mode === "off" ? "off" : "shadow", { healthy: this.telemetry.state.state !== "off", reason: this.telemetry.state.reason }),
      decisions: new ModuleSupervisor("decisions", this.config.decisions.mode),
      relevance: new ModuleSupervisor("relevance", this.config.relevance.mode),
    };
  }

  get config(): KestrelConfig {
    return this.#config;
  }

  get managed(): ManagedPolicy {
    return this.#managed;
  }

  get consentRequired(): boolean {
    return !this.config.consent.granted && this.supervisors.telemetry.mode !== "off";
  }

  /**
   * Re-read user/project/managed configuration into the active runtime.
   * Revocation is immediate: telemetry stops, queued writes are closed, and no
   * module can mutate a session afterwards. Managed policy still wins.
   */
  async reload(reason = "config_reload"): Promise<void> {
    const loaded = loadConfig({ options: this.#options, projectDir: this.#projectDir, paths: this.paths });
    this.#config = loaded.config;
    this.#managed = loaded.managed;
    this.warnings.splice(0, this.warnings.length, ...loaded.warnings);

    const revoked = loaded.consentRequired && !loaded.config.consent.granted;
    this.relevance.allowStorage = !revoked && loaded.config.consent.originalOutput === true;
    if (revoked) {
      this.warnings.push(`consent revoked: all modules and original-output storage stopped (${reason})`);
      this.supervisors.decisions.forceOff("consent_revoked");
      this.supervisors.relevance.forceOff("consent_revoked");
      this.supervisors.telemetry.forceOff("consent_revoked");
      this.relevance.forceOff();
      await this.telemetry.disable("consent_revoked");
      return;
    }
    if (loaded.config.telemetry.mode === "off") {
      this.supervisors.telemetry.forceOff("telemetry_off");
      await this.telemetry.disable("telemetry_off");
    }
  }

  status(capabilities: Record<string, string> = {}): KestrelStatus {
    return {
      version: "0.2.0",
      consentRequired: this.consentRequired,
      telemetryOnly: this.config.telemetry.mode !== "off" && this.config.decisions.mode === "off" && this.config.relevance.mode === "off",
      modules: [this.supervisors.telemetry.status(), this.supervisors.decisions.status(), this.supervisors.relevance.status()],
      warnings: this.warnings,
      capabilities,
      sinks: { telemetry: this.telemetry.state.mode, blobStore: this.store.dir },
      consent: { granted: this.config.consent.granted, originalOutput: this.config.consent.originalOutput },
    };
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await this.telemetry.close();
  }
}

function makeSink(config: KestrelConfig): TelemetrySink | undefined {
  if (config.telemetry.sink.type === "none") return undefined;
  if (config.telemetry.sink.type === "memory") return new MemorySink();
  return new LocalJsonlSink({
    dir: config.telemetry.local.dir ?? configPaths().stateDir,
    maxBytes: config.telemetry.local.maxBytes,
    batchRecords: config.telemetry.local.batchRecords,
    flushMs: config.telemetry.local.flushMs,
  });
}

function installationIdFor(config: KestrelConfig): string {
  const path = `${config.telemetry.local.dir ?? configPaths().stateDir}/installation-id`;
  try {
    if (existsSync(path)) return readFileSync(path, "utf8").trim();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const id = makeInstallationId(config.telemetry.installationId);
    writeFileSync(path, id, { mode: 0o600 });
    return id;
  } catch {
    return makeInstallationId();
  }
}

export interface SessionState {
  turnId: string;
  turn: number;
  active: boolean;
  task: string;
  usage: Map<string, number>;
  rejected: Set<string>;
  restores: number;
  lastUsage?: Usage;
  lastCostUsd?: number;
  ended: Set<string>;
  calls: Map<string, string>;
}

export class SessionRegistry {
  readonly #sessions = new Map<string, SessionState>();
  get(sessionId: string): SessionState {
    let state = this.#sessions.get(sessionId);
    if (!state) {
      state = { turnId: "turn-1", turn: 0, active: false, task: "", usage: new Map(), rejected: new Set(), restores: 0, ended: new Set(), calls: new Map() };
      this.#sessions.set(sessionId, state);
    }
    return state;
  }
  /** Start a turn. A native event id yields a stable, resume-safe identifier. */
  beginTurn(sessionId: string, eventId?: string): string {
    const state = this.get(sessionId);
    state.turn += 1;
    state.turnId = eventId ? `turn-${sha256(eventId).slice(0, 12)}` : `turn-${state.turn}`;
    state.active = true;
    return state.turnId;
  }
  recordCall(sessionId: string, callId: string): string {
    const state = this.get(sessionId);
    const turnId = state.calls.get(callId) ?? state.turnId;
    state.calls.set(callId, turnId);
    return turnId;
  }
  turnForCall(sessionId: string, callId: string): string {
    const state = this.get(sessionId);
    return state.calls.get(callId) ?? state.turnId;
  }
  /** Keep the latest cumulative snapshot; snapshots are never summed here. */
  recordUsage(sessionId: string, usage?: Usage, costUsd?: number): void {
    const state = this.get(sessionId);
    if (usage) state.lastUsage = usage;
    if (typeof costUsd === "number" && Number.isFinite(costUsd)) state.lastCostUsd = costUsd;
  }
  /** Close the current turn once. Repeated native completion events are ignored. */
  endTurn(sessionId: string): { turnId: string; usage?: Usage; costUsd?: number; duplicate: boolean } {
    const state = this.get(sessionId);
    const turnId = state.turnId;
    const duplicate = state.ended.has(turnId);
    if (!duplicate) state.ended.add(turnId);
    state.active = false;
    return { turnId, usage: state.lastUsage, costUsd: state.lastCostUsd, duplicate };
  }
  setTask(sessionId: string, task: string): void {
    const state = this.get(sessionId);
    if (task && task !== state.task) state.task = task;
  }
  reject(sessionId: string, tool: string): void {
    this.get(sessionId).rejected.add(tool);
  }
  incrementUsage(sessionId: string, tool: string): void {
    const state = this.get(sessionId);
    state.usage.set(tool, (state.usage.get(tool) ?? 0) + 1);
  }
}

/** Pure helper used by the adapter and tests. */
export function decideAndRecord(
  runtime: KestrelRuntime,
  session: SessionState,
  sessionId: string,
  tools: ToolSpec[],
  mode: "off" | "shadow" | "enforce",
  onEvent: (event: KestrelEvent) => void,
): ReturnType<DecisionEngine["decide"]> {
  const start = Date.now();
  const result = runtime.decisions.decide({ tools, task: session.task, mode, rejected: session.rejected, usage: session.usage });
  onEvent({
    type: "decision", sessionId, turnId: session.turnId, kind: "tool_prune", action: result.drop.length ? (mode === "enforce" ? "drop" : "advisory") : "keep",
    reason: result.reason, candidates: result.candidates, selected: result.keep.length, latencyMs: Date.now() - start, shadow: mode !== "enforce", at: Date.now(),
  });
  return result;
}

export function textOfToolResult(result: unknown): { text: string; part: "content" | "output" | "none" } {
  if (!result || typeof result !== "object") return { text: "", part: "none" };
  const r = result as { content?: unknown; output?: unknown };
  if (typeof r.content === "string") return { text: r.content, part: "content" };
  if (Array.isArray(r.content)) {
    const texts = r.content.filter((p): p is { type: "text"; text: string } => !!p && typeof p === "object" && (p as { type?: string }).type === "text" && typeof (p as { text?: unknown }).text === "string");
    if (texts.length) return { text: texts.map((p) => p.text).join("\n"), part: "content" };
  }
  const output = r.output as { output?: unknown } | undefined;
  if (output && typeof output.output === "string") return { text: output.output, part: "output" };
  return { text: "", part: "none" };
}

export function replaceToolText(result: unknown, text: string): void {
  if (!result || typeof result !== "object") return;
  const r = result as { content?: unknown; output?: unknown };
  if (typeof r.content === "string") {
    r.content = text;
    return;
  }
  if (Array.isArray(r.content)) {
    let replaced = false;
    r.content = r.content.map((part) => {
      if (!replaced && part && typeof part === "object" && (part as { type?: string }).type === "text") {
        replaced = true;
        return { ...(part as object), text };
      }
      return part;
    });
  }
  const output = r.output as { output?: unknown } | undefined;
  if (output && typeof output.output === "string") output.output = text;
}

/** Extract the CURRENT task from the latest user message, never session start. */
export function currentTask(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown; parts?: unknown };
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      const text = m.content
        .filter((p): p is { type: "text"; text: string } => !!p && typeof p === "object" && (p as { type?: string }).type === "text" && typeof (p as { text?: unknown }).text === "string")
        .map((p) => p.text)
        .join("\n");
      if (text) return text;
    }
    if (Array.isArray(m.parts)) {
      const text = (m.parts as Array<{ type?: string; text?: string }>).filter((p) => p.type === "text" && p.text).map((p) => p.text!).join("\n");
      if (text) return text;
    }
  }
  return "";
}

export function toolSpecs(tools: Record<string, { description: string; input: unknown }>): ToolSpec[] {
  return Object.entries(tools).map(([name, spec]) => ({ name, description: spec.description ?? "", input: spec.input }));
}

export function toolResultSummary(result: unknown): { sha256: string; bytes: number; tokens: number } {
  const { text } = textOfToolResult(result);
  return { sha256: sha256(text), bytes: Buffer.byteLength(text), tokens: estimateTokens(text) };
}
