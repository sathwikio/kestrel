# Iteration record

Three iterations, each gated on evidence from the previous one. Public v0.1.0 experimental release approved after audit. v0.1.1 is a reliability update for the Phase 1 fixes.

## Iteration 1 — control plane, consent, telemetry

Delivered: harness-independent contracts (`HarnessAdapter`, `LineRanker`, `TelemetrySink`, normalized events), Zod config with managed > project > user > defaults precedence, consent gate, per-module supervisors, metadata-only telemetry, local JSONL ring sink, OpenCode adapter load with capability probe, `/kestrel status|consent|revoke|config|restore`.

Default after consent: telemetry `metadata`, decisions `off`, relevance `off` (telemetry-only). Without consent all modules are off.

Evidence: `npm test` config/telemetry/redaction tests; native no-consent scenario (0 records) and telemetry-only scenario (records emitted, no content).

## Iteration 2 — advisory decisions and local relevance, shadow

Delivered: tool index over name/description/param names, BM25 + exact-name RRF, bounded usage prior (≤ +0.05), budget packer, core/named/deny/rejection safety, confidence fail-open; local BM25 line ranker, size/safety gates, ±1 neighbour packer, head/tail guard, verbatim elision markers, content-addressed blob store with retention, timeout/circuit/cache cascade.

Both modules default `off`; shadow computes and records counterfactuals without mutating. Evidence: offline replay (51.0% mean reduction, recall 1.0, p95 1.6 ms) and native shadow session (ratio <1 recorded, downstream result untouched).

## Iteration 3 — opt-in enforce, native evaluation, packaging

Delivered: enforce for relevance (`shell`/`grep` only by default; `read` excluded) and advisory catalog pruning; marker points at the blob and the existing `read` tool; `/kestrel restore <sha>`; native evaluation harness; package verification; operator/privacy docs.

Evidence: native enforce scenario (downstream probe sees marker, result shrank, blob readable), decisions enforce (12 → 8 tools, advisory decision logged), `npm pack` clean-install check.

## Deliberate non-goals

V1 adapter, OTLP/Langfuse export, remote Spotlight ranker, embeddings, model routing, permission enforcement, redacted/full capture, GUI/SaaS. These are documented in README and `docs/verification.md`.

## Implementation notes (v0.1.1)

Reliability update for consent revocation, telemetry precision and turn tracking. No config schema change and no new feature surface.

- `/kestrel revoke` reloads user, project, plugin-option and managed configuration into the active runtime, closes the telemetry sink, forces modules off and disables original-output storage. Managed policy and project precedence still win; prior telemetry and blobs are retained.
- Costs are stored as exact finite USD values; missing values are omitted and distinct from zero. `session.usage.updated` is cumulative, tagged `kestrel.usage.scope=session_cumulative`; aggregation keeps the latest snapshot per session.
- Turns use resume-safe event-hash ids. Tool calls/results are pinned to their starting turn, `turn.end` is emitted once per completed execution, and every turn-scoped record carries `kestrel.turn.id`.
- Native OpenCode 2.6.7 verification covers one plugin instance, multi-turn/concurrent correlation, active revocation, exact costs and non-double-counted usage.

## Implementation notes (v0.1.0)

Detailed behavior moved out of the README:

- **Consent:** `consent.granted` gates all modules. `consent.originalOutput` is a separate grant for the relevance blob store. `/kestrel consent` grants metadata telemetry only; `/kestrel consent storage` grants storage; `/kestrel revoke` clears both. Managed policy can require or waive consent, force modules off, restrict telemetry modes, forbid content capture and forbid external rankers. Invalid managed policy fails closed.
- **Telemetry:** metadata records only. Fields are counts, timings, model and tool names, token estimates, SHA-256 references and a hashed session id. The local JSONL sink rotates at 100 MB; records flush every 100 records or 1 s. `redacted` and `full` capture tiers are absent and config requests are downgraded to metadata with a warning.
- **Decisions:** BM25 over tool name, description and parameter names, fused with exact-name ranking by reciprocal rank fusion. Usage prior is capped at `priorMax` (default 0.05). Core tools and tools named in the current user message are always kept. Denied tools are excluded. A tool rejected in the session is not suggested again. The packer respects `maxTools` and `maxToolTokens`. Low confidence fails open. `shadow` never mutates. `enforce` deletes dropped tools from the model catalog only when `allowPruning: true`; otherwise it behaves as advisory. Pruning is not authorization.
- **Relevance:** local BM25 line ranking with multi-question max aggregation. Gates: enabled tool list (default `shell`, `bash`, `grep`; `read` excluded), `minTokens`, `minLines`, `maxInputLines`, error and diff guards, and no double compression. Packing uses `targetRatio` (0.40), `maxRatio` (0.60), `minKeepLines` (20), one neighbour and a head/tail guard. Output is verbatim lines plus an elision marker; never a summary. Originals are stored by SHA-256 only with `consent.originalOutput`; shadow never stores. Ranker timeout, error, circuit open or storage failure fails open. Blobs are mode `0600` and pruned after `retentionHours` (24 h default).
- **Supervisors:** each module has an independent circuit breaker (three consecutive failures opens it for 60 s). A module in `error` or `blocked` is effectively off while the others continue.
- **Adapter:** registers telemetry, decisions, relevance in that order. It uses `session.hook("context")`, `tool.hook("execute.after")`, `event.subscribe` and `command.transform`. It registers no permission, provider or model transforms and does not edit `opencode.json`.
- **Commands:** `/kestrel status`, `consent [storage]`, `revoke`, `restore <sha256>`, `config`. OpenCode 2.6.7 command input is `PromptInput.Prompt.text`; replies use `{ sessionID, text, delivery }`. Failures produce diagnostics and telemetry errors.
- **Tests:** `npm test` covers consent and precedence, redaction, metadata content-freedom, JSONL rotation, BM25, packing, provenance, shadow and enforce, fail-open, decision safety, supervisors, adapter boundaries, command payloads and diagnostics. `npm run verify` adds typecheck, offline evaluation and package verification. Native paid evaluation is manual only.
