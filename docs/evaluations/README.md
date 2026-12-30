# Kestrel evaluations

This directory contains the published, anonymized evaluation record bundled with Kestrel v0.2.0. The evaluations were run against v0.1.0 behavior; Phase 2/3.1 shadow research and validation are documented in the research reports and v0.2.0 release notes.

**What is published:** aggregate metrics, per-task medians keyed only as `t1`–`t5`, environment details, methodology and limitations.

**What is deliberately not published:** prompts, conversation or tool-output content, session identifiers, database paths, machine hostnames, credentials, provider keys, private project names and raw per-run transcripts.

## Environment

| Item | Value |
|---|---|
| Hardware | Apple M5, 24 GB unified memory, macOS 27.3 (arm64, Darwin 27.3.0) |
| Harness | OpenCode 2.6.7 |
| Runtime/tooling | Node.js 22.23.1, npm 12.0.2, TypeScript ESM, Zod, Vitest, GitHub Actions |
| Kestrel internals | Local BM25 + reciprocal rank fusion, JSONL metadata telemetry, SHA-256 content-addressed blob store |
| Dependencies | `zod` only at runtime; `@opencode/plugin` is an optional peer; no native modules; no network client in core |

## Evaluations

| Evaluation | Design | Headline | Report |
|---|---|---|---|
| Nexus Auto pilot | 5 synthetic tasks × 4 configurations (native, decisions, relevance, both), final cells after repeats | Decisions: **18.8% token reduction**; relevance-only **negative** (+1.5% tokens, +20% tool calls) | [`nexus-auto-pilot.md`](nexus-auto-pilot.md) · [`nexus-auto-pilot-results.json`](nexus-auto-pilot-results.json) |
| Fixed DeepSeek evaluation | 5 tasks × 2 arms × 3 repetitions = 30 runs | **30/30 correct**, **19.6%** token reduction, **9.4%** recorded cost reduction, **12.8%** wall-time reduction, **12.5%** fewer tool calls (sums of per-task medians) | [`deepseek-fixed-eval.md`](deepseek-fixed-eval.md) · [`deepseek-fixed-eval-results.json`](deepseek-fixed-eval-results.json) |

## Shared methodology

- **Task set:** five synthetic software-engineering tasks (`t1`–`t5`) covering report summarization, a test-driven bug fix, a cross-file value correction with an audit artifact, a build-script diagnosis and fix, and a regional data audit. Task prompts and fixture contents are not published.
- **Grading:** correctness is checked from produced artifacts and command exit status, not from model prose.
- **Isolation:** each run gets a fresh workspace copy, fresh OpenCode configuration/state/database roots, and a fresh session. The native arm loads no Kestrel plugin.
- **Kestrel arm:** decisions `enforce` with explicit `allowPruning: true`, `maxTools: 8`, `coreTools: ["shell", "read"]`, `confidenceThreshold: 0.001`; relevance `off`; telemetry `metadata` with local JSONL; consent granted, original-output storage not granted.
- **Reproducibility:** offline replay and package checks run in CI. Native model evaluations are opt-in scripts and are never run automatically in CI because they call a paid model.
- **Aggregation:** the fixed evaluation headline uses **sums of per-task medians** (median across three repetitions per task, summed across the five tasks). Total-sum deltas are reported alongside to show aggregation sensitivity.

## Limitations that apply to all results

These are small, synthetic, single-machine evaluations with provider/cache nondeterminism. They are directional evidence for the design, not a guarantee of savings on other tasks, models, hardware or daily configurations. Full per-evaluation limitations are in each report.
