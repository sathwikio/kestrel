/** Harness-independent Kestrel contracts. No harness SDK may be imported here. */

export type ModuleMode = "off" | "shadow" | "enforce";
export type TelemetryMode = "off" | "metadata" | "redacted" | "full";
export type ModuleState = "off" | "shadow" | "enforce" | "blocked" | "error";

export interface ContentRef {
  readonly sha256: string;
  readonly bytes: number;
  readonly tokens?: number;
  readonly mediaType?: string;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}

/** Provider usage snapshots are cumulative session totals, not per-request deltas. */
export type UsageScope = "session_cumulative" | "incremental";

export type ModelId = { providerID: string; modelID: string };
export type RequestKind = "primary" | "compaction" | "title" | "generate";

export type KestrelEvent =
  | { type: "turn.start"; sessionId: string; turnId: string; at: number; taskRef?: ContentRef }
  | { type: "model.request"; sessionId: string; turnId: string; model: ModelId; kind: RequestKind; tools: number; tokensEstimated: number; at: number }
  | { type: "tool.call"; sessionId: string; turnId: string; callId: string; tool: string; inputRef: ContentRef; at: number }
  | { type: "tool.result"; sessionId: string; turnId: string; callId: string; tool: string; status: "ok" | "error"; resultRef: ContentRef; originalTokens: number; at: number }
  | { type: "turn.end"; sessionId: string; turnId: string; usage?: Usage; costUsd?: number; usageScope?: UsageScope; at: number }
  | {
      type: "decision";
      sessionId: string;
      turnId: string;
      kind: "tool_prune" | "permission" | "model_route";
      action: "keep" | "drop" | "advisory" | "deny";
      reason: string;
      candidates: number;
      selected: number;
      latencyMs: number;
      shadow: boolean;
      at: number;
    }
  | {
      type: "relevance";
      sessionId: string;
      turnId: string;
      ranker: string;
      tool: string;
      originalTokens: number;
      keptTokens: number;
      ratio: number;
      sha256: string;
      fallback: boolean;
      cacheHit: boolean;
      elapsedMs: number;
      shadow: boolean;
      eligible?: boolean;
      skipReason?: string;
      proposedSavedTokens?: number;
      estimatedCostUsd?: number;
      modeledCostUsd?: number;
      attemptedCostUsd?: number;
      actualCostUsd?: number;
      protectedLines?: number;
      tokenBudget?: number;
      at: number;
    }
  | { type: "relevance.restore"; sessionId: string; turnId: string; sha256: string; at: number }
  | { type: "module.state"; module: string; state: ModuleState; reason?: string; at: number }
  | { type: "audit"; action: string; detail: string; at: number }
  | { type: "error"; module: string; code: string; at: number };

export type TelemetryAttributes = Readonly<Record<string, string | number | boolean | null>>;

export interface TelemetryRecord {
  readonly v: 1;
  readonly ts: number;
  readonly type: string;
  readonly installationId: string;
  readonly attributes: TelemetryAttributes;
}

export interface LineRanker {
  readonly id: string;
  readonly costModel: { usdPerMillionInputTokens: number; p50Ms: number };
  score(req: {
    task: string;
    source: string;
    items: readonly string[];
    questions: readonly string[];
    signal: AbortSignal;
  }): Promise<readonly number[]>;
}

export interface TelemetrySink {
  readonly id: string;
  readonly readOnly: true;
  emit(batch: readonly TelemetryRecord[]): Promise<void>;
  flush(signal?: AbortSignal): Promise<void>;
  close?(): Promise<void>;
}

export interface Capabilities {
  toolCatalog: "prune" | "observe";
  toolResults: "replace" | "observe";
  toolVeto: "permission" | "none";
  modelSelect: "same-provider" | "none";
  contentCapture: "full" | "metadata-only";
}

export type DeepReadonly<T> = T extends (infer U)[]
  ? ReadonlyArray<DeepReadonly<U>>
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

export interface ModuleStatus {
  readonly module: "telemetry" | "decisions" | "relevance";
  readonly mode: ModuleMode;
  readonly state: ModuleState;
  readonly reason?: string;
  readonly failures: number;
  readonly circuitOpen: boolean;
}
