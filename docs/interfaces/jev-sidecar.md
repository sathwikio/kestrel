# Proposed Jev sidecar interface (not implemented)

**Status:** design note only. No Jev API client, network call, credential access or automatic context removal is implemented in this branch. Jev remains disabled by default.

## Purpose

Provide an optional, opt-in decision service for long `shell`/`bash`/`grep` outputs that pass Kestrel’s deterministic eligibility gate. The deterministic optimizer remains the default and fallback.

## Interface

```ts
interface JevRetentionRequest {
  readonly model: "typesafe/jev-1.16";
  readonly tool: "shell" | "bash" | "grep";
  readonly task: string;            // current user task, never session start
  readonly text: string;            // eligible tool output
  readonly chunks: readonly string[]; // deterministic chunking (e.g., 8 lines)
  readonly threshold: 0.4;          // frozen research threshold
  readonly maxOutputTokens: number; // actual retained-token budget
}

interface JevRetentionResponse {
  readonly scores: readonly number[]; // one 0..1 noul probability per chunk
  readonly refusal: boolean;
  readonly estimatedInputTokens: number;
  readonly estimatedCostUsd: number;
  readonly latencyMs: number;
}
```

The sidecar must not receive prompt/tool content unless a separate explicit content-egress consent is granted. It must never be called for `read`/`read_file`, ineligible outputs, outputs below `minTokens:1500`/`minLines:80`, or when the economic preflight fails.

## Deterministic eligibility and economic preflight

Before any Jev call:

1. Apply Kestrel `gate` (tool allowlist, `minTokens`, `minLines`, `maxInputLines`, existing guards).
2. Protect head/tail lines, command `exit_code`/`stdout`/`stderr` headers and structural lines.
3. Estimate Jev cost from token count and the configured Jev price.
4. Estimate gross saving from actual retained-token reduction, primary input/cache prices, context reuse and cache ratio.
5. Call Jev only if expected net savings is positive with a safety factor (research policy: `r_est=0.5`, `h_est=0` on cold miss, reuse estimate from available remaining turns capped conservatively, safety factor 1.5).
6. Enforce per-run caps: max 8 calls, max 40,000 input tokens, max $0.0015 Jev spend (proposed defaults; configurable by policy).

## Retention and fallback

- Retain chunks whose probability is at least 0.40, capped by the actual token budget.
- If no chunk reaches threshold, preserve the original output. Do **not** substitute the top-scoring chunk.
- On refusal, timeout, API error, budget exhaustion or uneconomic preflight, preserve the original output.
- Always include protected structural/status lines.
- Never mutate the original tool result in shadow mode; enforce mode remains opt-in, separate storage consent required and disabled by default.

## Cache and cost accounting

- Application cache key: SHA-256 of model + serialized request payload.
- Cache hits avoid API calls; report cache hit/miss separately from historical cost.
- Cost accounting must distinguish modeled cost (if a call were made), attempted cost (modeled cost for calls actually attempted), and actual cost (provider-reported usage). Cache hits, missing rankers, open circuits and ineligible outputs have attempted cost 0 and actual cost 0; paid calls without reported usage have actual cost unknown, not zero.
- Evaluator cost is included in arm totals and cost per verified task; historical cached responses are not counted as new incremental spend.

## Privacy and credentials

- No network client or credential access exists in this branch.
- A future sidecar must obtain credentials from the existing local auth store or environment, never log or persist them, send them only to the authorized HTTPS endpoint, and support explicit consent/revocation and provider retention policy review (prefer ZDR where available).
- Local-only operation remains the default.
