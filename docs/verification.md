# Verification — OpenCode 2.6.7

Evidence captured 2026-12-29; Phase 3.1 validation recorded 2026-12-30. No network export. Public v0.1.0 experimental release approved after audit; v0.1.1 is a reliability update; v0.2.0 adds Phase 3.1 deterministic shadow optimization and observability.

## Runtime capability probe

A disposable capability-probe plugin log (local, not published) was produced before implementation. It confirms:

| Capability | Observed |
|---|---|
| Runtime version | `ctx.app.version` = `2.6.7` |
| Context mutation | `event.tools` is mutable; deleting `webfetch` reduced 12 → 11 in that request. The catalog is rebuilt on the next model request, so pruning is re-applied every request. |
| Tool result shape | `{ content: [{type:"text",text}], output, metadata }`; mutating `content[0].text` and `output.output` is honoured. |
| Tool hooks | `execute.before` and `execute.after` fire for native tools; `execute.before` cannot veto. |
| Event stream | `session.execution.*`, `session.step.*`, `session.tool.*`, `session.usage.updated` observed. |
| Custom tools/commands | `tool.transform` and `command.transform` load. |
| Storage | Not used as a source of truth; config files are authoritative. |

The five unverified items in the architecture (§4) are therefore treated as follows: result shape verified; catalog deletion is per-request; storage is not used; permission enforcement is **not** implemented (advisory only); usage/cost fields are read from `session.usage.updated` and `session.step.ended` without being required.

## Automated tests

`npm test` → **96 passed** (v0.2.0; baseline v0.1.1 was 78). Coverage: consent gate and config precedence (user < project < options, managed wins, invalid managed fails closed), secret redaction, metadata telemetry content-freedom, JSONL batching/rotation, BM25 line ranking, legacy packing/neighbours/guards, provenance retention and path traversal rejection, shadow vs enforce, fail-open (missing/timeout/allowlist), cache, decision safety (core/named kept, denied excluded, bounded prior, confidence fail-open, rejection memory), supervisor circuit breaking/isolation, adapter result-shape handling, current-task extraction, the core/harness import boundary, and command payloads/diagnostics (status, consent, revoke, restore, config, invalid actions and delivery failures), active-runtime revocation, cost/usage precision and turn correlation. Phase 3.1 adds gate trailing-line normalization, rendered-token-budget shadow packing, `minKeepLines`/`neighbour` shadow semantics, legacy enforce preservation, modeled/attempted/actual cost distinctions, broadened structural protection, empty-input handling, optional `RelevanceOutcome` compatibility and omission of the shadow-only `protected_lines` metric in enforce mode.

## Offline replay evaluation

`node scripts/eval.mjs` → `eval-results.json`

```
cases: 12
meanTokenReduction: 0.6015 (60.2%)
minTokenReduction: 0.6000
meanNeededLineRecall: 1.0
p95Ms: 2
failures: 0
gates: all true (mean reduction ≥20%, recall ≥90%, p95 ≤50ms, zero fallbacks)
```

The offline evaluation runs the shadow rendered-token-budget packer at target 0.40 / max 0.60; measured reduction reflects the rendered proposal including separators and pending elision markers. Enforcement is opt-in and retains v0.1.1 line-count packing; it requires separate original-output storage consent and is gated on session-level measurement, not this synthetic suite.

## Phase 3.1 isolated local-provider validation (2026-12-30)

A throwaway validation harness installed the built package tarball into a temporary OpenCode 2.6.7 project with isolated `HOME`/`XDG_*`/`KESTREL_CONFIG_DIR`/`KESTREL_STATE_DIR`, a loopback OpenAI-compatible mock provider, and a downstream probe plugin registered after Kestrel. No global plugin, global config, stored credentials or paid model endpoints were used.

**Result: 46/46 checks passed across eight native scenarios.**

| Scenario | Evidence |
|---|---|
| Consent off | Plugin loaded; **0 telemetry records**; downstream shell result byte-identical; no blobs. |
| Telemetry only | Metadata records emitted; downstream result unchanged; no prompt/tool/file/error content in telemetry; no blobs. |
| Shadow long output | Eligible counterfactual: original tokens **2,373**, rendered token budget **949**, kept tokens **938**, proposed saved **1,435**, protected lines **10**, all cost fields **0**; downstream result byte-identical and unmodified; no blobs. |
| Shadow short output | `eligible:false`, `skip_reason:"too_few_lines"`, proposed savings 0; downstream result unchanged. |
| Shadow file read | Long `read` output recorded `eligible:false`, `skip_reason:"tool_not_enabled"`; no file content in telemetry; downstream result unchanged. |
| Shadow error output | Error traceback recorded `eligible:false`, `skip_reason:"error_output_guard"`; downstream result unchanged; no traceback text in telemetry. |
| Shadow fallback | Protected budget overflow recorded `skip_reason:"protected_budget_exceeded"`, original tokens retained, proposed savings 0; downstream result unchanged; no blobs. |
| Enforce long output | Legacy v0.1.1 packing still applied (`shadow:false`), downstream probe saw the elision marker and shorter result, original blob stored and bytes matched original. |

**Gate normalization / enforcement parity:** `gate` now removes trailing empty lines before existing line/token counts and guards; non-trailing fixtures retain identical eligibility reasons (`eligible`, `too_few_lines`, `diff_guard`, etc.), while 19 lines plus a trailing newline correctly remain `too_few_lines`. Enforce still calls legacy `packLines` (line-count budget, `minKeepLines`, `neighbour`, head/tail guard) and existing enforcement fallback semantics are unchanged.

**Offline evaluation packing path:** `scripts/eval.mjs` constructs `RelevanceEngine` in `shadow` mode; the reported `eval-results.json` numbers are produced by the shadow rendered-token-budget packer (`packLinesByTokenBudget`), not the legacy enforce `packLines` path.

## Native evaluation (real OpenCode 2.6.7)

`node scripts/native-eval.mjs` → local `native-eval-results.json` (generated, not tracked) — **20/20 checks passed** across five real sessions. The tarball was installed into a throwaway temporary project; plugins loaded through `.opencode/plugins/*.ts` with `opencode run --standalone`.

| Scenario | Result |
|---|---|
| No consent | Plugin loaded; **0 telemetry records**; session completed. |
| Telemetry-only | Metadata records emitted, including `tool.result` for `shell`; no `seq 1 400` / `DONE` text in telemetry. |
| Relevance shadow | Counterfactual ratio <1 recorded; downstream probe saw **no marker** (result unchanged); no original output stored. |
| Relevance enforce | `kestrel.relevance.shadow=false`; downstream hook saw the elision marker; result length shrank; original blob exists at the recorded SHA-256 (separate storage consent). |
| Decisions enforce | Decision recorded (`candidates=12`, `selected=8`) with `allowPruning: true`; downstream saw 8 tools, with `glob`/`grep` pruned; session completed. |

The downstream probe is a second plugin (`zzz-probe.ts`) registered after Kestrel. It observed the actual `execute.after` result and `context.tools`, so the shadow/enforce claims are not inferred from Kestrel's own logs.

## Package verification

`node scripts/pack-check.mjs` → local `pack-check-results.json` (generated, not tracked) — **13/13 checks passed**

- `npm pack` produces `kestrel-opencode-0.2.0.tgz`.
- Tarball includes `dist/core`, `dist/opencode`, README, LICENSE, NOTICE, docs; no `node_modules`.
- Clean install of the tarball succeeds with the repository's `@opencode/plugin@2.6.7` peer linked; clean uninstall removes the package and leaves `opencode.json` byte-identical.
- Both exports import from the installed package; plugin id is `kestrel`.
- `@opencode/plugin` is peer-only; runtime dependency is `zod` only.
- Built core contains no `@opencode/` import.

See `docs/audit-2026-12-29.md` for the pre-release gate audit.

## Known limitations

- Metadata-only: `redacted`/`full` modes are accepted by config but downgraded to metadata; content capture is not implemented.
- Local JSONL only; no OTLP exporter, no Langfuse SDK.
- Local BM25 only; no Spotlight/remote ranker, so no egress path exists.
- Model routing is `off` and not implemented.
- Permission enforcement is deliberately absent; pruning is advisory.

## Native Phase 1 verification — OpenCode 2.6.7 (2026-12-29)

Environment: locally installed `@opencode/cli@2.6.7` at `/private/tmp/oc267`, isolated `HOME`/`XDG_CONFIG_HOME`/`XDG_DATA_HOME`, temp `KESTREL_CONFIG_DIR`/`KESTREL_STATE_DIR`, built `main`, and no global config edits.

| Check | Result |
|---|---|
| Plugin load | TUI `/plugins` lists exactly one `kestrel`; server log shows only the project entrypoint. |
| Turn identifiers | `turn.start`, `model.request`, `tool.call`, `tool.result` and `turn.end` all carry the same event-hash `kestrel.turn.id`. |
| Multiple/concurrent turns | Two turns in one session plus two concurrent sessions: 4 starts, 4 ends, 3 session hashes; tool calls/results correlate to their starting turn. |
| Revocation | 30 records before `/kestrel revoke`; second prompt left the count at 30; consent became `granted:false, originalOutput:false`. |
| Cost precision | Recorded `kestrel.cost.usd=0.000865128` exactly matched the final native usage snapshot. |
| Usage aggregation | Three cumulative `session.usage.updated` snapshots produced one `turn.end` with the latest totals (4771 input / 55 output), not a sum. |

Earlier duplicate/failed plugin entries and missing telemetry were environmental:

- The host `~/.config/opencode/plugins/kestrel` installation remained on OpenCode's discovery path in the non-isolated run, producing two `kestrel` entries (one failed) and writes outside the temp state directory. A clean `HOME` with only the project plugin loads exactly one.
- `opencode run --session <arbitrary>` fails with `Expected a string starting with "ses"`; those attempts produced no telemetry. This is CLI input validation, not a Kestrel defect.

No Kestrel source change was required for these causes. Existing user telemetry was not modified or deleted.
