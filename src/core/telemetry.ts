import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DeepReadonly, KestrelEvent, ModuleState, TelemetryRecord, TelemetrySink, Usage } from "./types.js";
import { sha256 } from "./util.js";

function num(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value * 1000) / 1000 : 0;
}

/** Preserve finite provider values exactly; never turn missing into zero. */
function finite(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function putFinite(attrs: Record<string, string | number | boolean | null>, key: string, value: number | undefined): void {
  const n = finite(value);
  if (n !== undefined) attrs[key] = n;
}

/** Convert a normalized event into a metadata-only record. No prompt/tool text ever enters. */
export function toRecord(event: DeepReadonly<KestrelEvent>, installationId: string): TelemetryRecord {
  const base = { v: 1 as const, ts: event.at, type: event.type, installationId };
  const attrs: Record<string, string | number | boolean | null> = {};
  // Every turn-scoped record carries the turn identifier so tool calls, results,
  // model requests and usage can be correlated without prompt or tool content.
  const turnId = (event as { turnId?: string }).turnId;
  if (turnId && event.type !== "turn.start") attrs["kestrel.turn.id"] = turnId;
  switch (event.type) {
    case "turn.start":
      attrs["kestrel.turn.id"] = event.turnId;
      attrs["session.id"] = sha256(event.sessionId).slice(0, 16);
      if (event.taskRef) attrs["kestrel.task.sha256"] = event.taskRef.sha256;
      break;
    case "model.request":
      attrs["session.id"] = sha256(event.sessionId).slice(0, 16);
      attrs["gen_ai.system"] = event.model.providerID;
      attrs["gen_ai.request.model"] = event.model.modelID;
      attrs["kestrel.request.kind"] = event.kind;
      attrs["kestrel.tools.count"] = event.tools;
      attrs["kestrel.tokens.estimated"] = num(event.tokensEstimated);
      break;
    case "tool.call":
      attrs["session.id"] = sha256(event.sessionId).slice(0, 16);
      attrs["gen_ai.tool.name"] = event.tool;
      attrs["kestrel.tool.call_id"] = event.callId;
      attrs["kestrel.tool.input_sha256"] = event.inputRef.sha256;
      attrs["kestrel.tool.input_bytes"] = event.inputRef.bytes;
      break;
    case "tool.result":
      attrs["session.id"] = sha256(event.sessionId).slice(0, 16);
      attrs["gen_ai.tool.name"] = event.tool;
      attrs["kestrel.tool.call_id"] = event.callId;
      attrs["kestrel.tool.status"] = event.status;
      attrs["kestrel.tool.result_sha256"] = event.resultRef.sha256;
      attrs["kestrel.tool.result_bytes"] = event.resultRef.bytes;
      attrs["kestrel.tool.result_tokens"] = num(event.originalTokens);
      break;
    case "turn.end":
      attrs["session.id"] = sha256(event.sessionId).slice(0, 16);
      if (event.usage) {
        putFinite(attrs, "gen_ai.usage.input_tokens", event.usage.inputTokens);
        putFinite(attrs, "gen_ai.usage.output_tokens", event.usage.outputTokens);
        putFinite(attrs, "gen_ai.usage.cached_tokens", event.usage.cachedTokens);
        putFinite(attrs, "gen_ai.usage.reasoning_tokens", event.usage.reasoningTokens);
      }
      putFinite(attrs, "kestrel.cost.usd", event.costUsd);
      attrs["kestrel.usage.scope"] = event.usageScope ?? "session_cumulative";
      break;
    case "decision":
      attrs["session.id"] = sha256(event.sessionId).slice(0, 16);
      attrs["kestrel.decision.kind"] = event.kind;
      attrs["kestrel.decision.action"] = event.action;
      attrs["kestrel.decision.reason"] = event.reason;
      attrs["kestrel.decision.candidates"] = event.candidates;
      attrs["kestrel.decision.selected"] = event.selected;
      attrs["kestrel.decision.latency_ms"] = num(event.latencyMs);
      attrs["kestrel.decision.shadow"] = event.shadow;
      break;
    case "relevance":
      attrs["session.id"] = sha256(event.sessionId).slice(0, 16);
      attrs["kestrel.relevance.ranker"] = event.ranker;
      attrs["kestrel.relevance.tool"] = event.tool;
      attrs["kestrel.relevance.original_tokens"] = num(event.originalTokens);
      attrs["kestrel.relevance.kept_tokens"] = num(event.keptTokens);
      attrs["kestrel.relevance.ratio"] = num(event.ratio);
      attrs["kestrel.relevance.sha256"] = event.sha256;
      attrs["kestrel.relevance.fallback"] = event.fallback;
      attrs["kestrel.relevance.cache_hit"] = event.cacheHit;
      attrs["kestrel.relevance.elapsed_ms"] = num(event.elapsedMs);
      attrs["kestrel.relevance.shadow"] = event.shadow;
      if (event.eligible !== undefined) attrs["kestrel.relevance.eligible"] = event.eligible;
      if (event.skipReason !== undefined) attrs["kestrel.relevance.skip_reason"] = event.skipReason;
      if (event.proposedSavedTokens !== undefined) attrs["kestrel.relevance.proposed_saved_tokens"] = num(event.proposedSavedTokens);
      if (event.estimatedCostUsd !== undefined) putFinite(attrs, "kestrel.relevance.estimated_cost_usd", event.estimatedCostUsd);
      if (event.modeledCostUsd !== undefined) putFinite(attrs, "kestrel.relevance.modeled_cost_usd", event.modeledCostUsd);
      if (event.attemptedCostUsd !== undefined) putFinite(attrs, "kestrel.relevance.attempted_cost_usd", event.attemptedCostUsd);
      if (event.actualCostUsd !== undefined) putFinite(attrs, "kestrel.relevance.actual_cost_usd", event.actualCostUsd);
      if (event.protectedLines !== undefined) attrs["kestrel.relevance.protected_lines"] = num(event.protectedLines);
      if (event.tokenBudget !== undefined) attrs["kestrel.relevance.token_budget"] = num(event.tokenBudget);
      break;
    case "relevance.restore":
      attrs["session.id"] = sha256(event.sessionId).slice(0, 16);
      attrs["kestrel.relevance.sha256"] = event.sha256;
      break;
    case "module.state":
      attrs["kestrel.module"] = event.module;
      attrs["kestrel.mode"] = event.state;
      if (event.reason) attrs["kestrel.reason"] = event.reason;
      break;
    case "audit":
      attrs["kestrel.audit.action"] = event.action;
      attrs["kestrel.audit.detail"] = event.detail;
      break;
    case "error":
      attrs["kestrel.module"] = event.module;
      attrs["kestrel.error.code"] = event.code;
      break;
  }
  return { ...base, attributes: attrs };
}

export class MemorySink implements TelemetrySink {
  readonly id = "memory";
  readonly readOnly = true as const;
  readonly records: TelemetryRecord[] = [];
  async emit(batch: readonly TelemetryRecord[]): Promise<void> {
    this.records.push(...batch);
  }
  async flush(): Promise<void> {}
}

/** Bounded, local JSONL sink. Rotates by doubling: events.jsonl + events.jsonl.1. */
export class LocalJsonlSink implements TelemetrySink {
  readonly id = "local-jsonl";
  readonly readOnly = true as const;
  readonly file: string;
  readonly #maxBytes: number;
  #queue: TelemetryRecord[] = [];
  #timer?: ReturnType<typeof setTimeout>;
  #dropped = 0;
  #written = 0;
  #closed = false;

  constructor(opts: { dir: string; maxBytes?: number; batchRecords?: number; flushMs?: number }) {
    this.file = join(opts.dir, "events.jsonl");
    this.#maxBytes = opts.maxBytes ?? 100 * 1024 * 1024;
    this.batchRecords = opts.batchRecords ?? 100;
    this.flushMs = opts.flushMs ?? 1000;
    mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  }

  readonly batchRecords: number;
  readonly flushMs: number;

  stats(): { written: number; dropped: number; queued: number; bytes: number } {
    try {
      return { written: this.#written, dropped: this.#dropped, queued: this.#queue.length, bytes: existsSync(this.file) ? statSync(this.file).size : 0 };
    } catch {
      return { written: this.#written, dropped: this.#dropped, queued: this.#queue.length, bytes: 0 };
    }
  }

  async emit(batch: readonly TelemetryRecord[]): Promise<void> {
    if (this.#closed) return;
    this.#queue.push(...batch);
    if (this.#queue.length >= this.batchRecords) this.flushSync();
    else if (!this.#timer) this.#timer = setTimeout(() => this.flushSync(), this.flushMs).unref?.() ?? setTimeout(() => this.flushSync(), this.flushMs);
  }

  flushSync(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#queue.length === 0) return;
    const batch = this.#queue;
    this.#queue = [];
    try {
      this.#rotateIfNeeded();
      appendFileSync(this.file, `${batch.map((r) => JSON.stringify(r)).join("\n")}\n`, { mode: 0o600 });
      this.#written += batch.length;
    } catch {
      this.#dropped += batch.length;
    }
  }

  #rotateIfNeeded(): void {
    if (!existsSync(this.file)) return;
    if (statSync(this.file).size < this.#maxBytes) return;
    const rotated = `${this.file}.1`;
    try {
      if (existsSync(rotated)) unlinkSync(rotated);
      renameSync(this.file, rotated);
    } catch {
      /* keep appending rather than lose records */
    }
  }

  async flush(): Promise<void> {
    this.flushSync();
  }

  async close(): Promise<void> {
    this.flushSync();
    this.#closed = true;
  }
}

export interface TelemetryState {
  mode: "off" | "metadata";
  state: ModuleState;
  reason?: string;
}

export class TelemetryModule {
  readonly id = "telemetry";
  readonly readOnly = true as const;
  #state: TelemetryState;
  #sink: TelemetrySink | undefined;
  readonly installationId: string;
  #onState?: (state: TelemetryState) => void;

  constructor(opts: {
    mode: "off" | "metadata" | "redacted" | "full";
    sink?: TelemetrySink;
    installationId: string;
    onState?: (state: TelemetryState) => void;
  }) {
    const metadataOnly = opts.mode !== "off";
    this.#sink = metadataOnly ? opts.sink : undefined;
    this.installationId = opts.installationId;
    this.#onState = opts.onState;
    this.#state = {
      mode: metadataOnly ? "metadata" : "off",
      state: metadataOnly ? "shadow" : "off",
      reason: opts.mode === "redacted" || opts.mode === "full" ? "content_capture_not_implemented_metadata_only" : optDash(opts.mode),
    };
  }

  get state(): TelemetryState {
    return { ...this.#state };
  }

  /** Read-only by construction: takes a frozen clone and returns void. */
  record(event: Readonly<DeepReadonly<KestrelEvent>>): void {
    if (!this.#sink || this.#state.state === "off") return;
    try {
      const batch = [toRecord(event as DeepReadonly<KestrelEvent>, this.installationId)];
      void this.#sink.emit(batch).catch(() => undefined);
    } catch {
      // Never throw into a harness hook.
    }
  }

  audit(action: string, detail: string): void {
    this.record({ type: "audit", action, detail: detail.slice(0, 200), at: Date.now() });
  }

  async flush(signal?: AbortSignal): Promise<void> {
    try {
      await this.#sink?.flush(signal);
    } catch {
      /* ignore */
    }
  }

  /** Stop recording immediately. Queued pre-revocation records are flushed once, then the sink is closed. */
  async disable(reason: string): Promise<void> {
    const sink = this.#sink;
    this.#sink = undefined;
    this.#state = { mode: "off", state: "off", reason };
    this.#onState?.(this.#state);
    try {
      await sink?.flush();
      await sink?.close?.();
    } catch {
      /* a disabled sink never breaks a hook */
    }
  }

  async close(): Promise<void> {
    await this.flush();
    try {
      await this.#sink?.close?.();
    } catch {
      /* ignore */
    }
    this.#state = { mode: "metadata", state: "off", reason: "closed" };
    this.#onState?.(this.#state);
  }
}

function optDash(mode: string): string | undefined {
  return mode === "off" ? "disabled" : undefined;
}

/** Serialize an event for the local sink's on-disk shape (used by evals). */
export function readTelemetryFile(path: string): TelemetryRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TelemetryRecord);
}

export function resetTelemetryFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

/** Delta between two cumulative snapshots for one session. Missing fields stay missing. */
export function usageDelta(previous: Usage | undefined, current: Usage): Usage {
  const diff = (a?: number, b?: number) => (a === undefined || b === undefined ? undefined : Math.max(0, b - a));
  return {
    inputTokens: diff(previous?.inputTokens, current.inputTokens),
    outputTokens: diff(previous?.outputTokens, current.outputTokens),
    cachedTokens: diff(previous?.cachedTokens, current.cachedTokens),
    reasoningTokens: diff(previous?.reasoningTokens, current.reasoningTokens),
  };
}

/**
 * Aggregate cumulative session snapshots without double counting: keep the
 * latest (highest) value per field for each session. Never sum snapshots.
 */
export function aggregateUsage(events: readonly { sessionId: string; usage?: Usage }[]): Map<string, Usage> {
  const out = new Map<string, Usage>();
  for (const event of events) {
    if (!event.usage) continue;
    const previous = out.get(event.sessionId) ?? {};
    const peak = (a?: number, b?: number) => (b === undefined ? a : a === undefined ? b : Math.max(a, b));
    out.set(event.sessionId, {
      inputTokens: peak(previous.inputTokens, event.usage.inputTokens),
      outputTokens: peak(previous.outputTokens, event.usage.outputTokens),
      cachedTokens: peak(previous.cachedTokens, event.usage.cachedTokens),
      reasoningTokens: peak(previous.reasoningTokens, event.usage.reasoningTokens),
    });
  }
  return out;
}
