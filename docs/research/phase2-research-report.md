# Kestrel Phase 2 research report

**Status:** consolidated research record for Phase 2.1–2.10.  
**Scope:** offline synthesis of preserved research artifacts; no live API calls are made by Kestrel.  
**Publication note:** raw research artifacts are retained in the research archive; this document summarizes methodology, results, negative findings and invalid experiments so future work can reproduce and audit the conclusions without treating exploratory runs as product claims.

## 1. Objective

Reduce inference costs without compromising agent performance, reliability or user privacy. The research evaluated:

- deterministic context optimization (local BM25/RRF, eligibility gates, token budgets);
- optional model-assisted retention decisions using TypeSafe Jev 1.16;
- auxiliary trajectory/outcome evaluation using LangChain Raven-1;
- prompt-cache and application-cache economics;
- shadow-only observability and safe fallback behavior.

## 2. Method and controls

- Synthetic data only for model-assisted experiments; no private telemetry was transmitted.
- Local-first, metadata-only telemetry; explicit consent; separate original-output storage consent.
- Deterministic task verification was authoritative for task success.
- Model-assisted evaluation used OpenRouter with a pinned model/provider and hard USD caps; research harnesses recorded raw responses, usage records, skipped calls and failures.
- Research phases were isolated from the installed Kestrel plugin and runtime. Invalid experiments were retained and excluded from comparative claims.

## 3. Phase-by-phase findings

| Phase | Question | Result | Disposition |
|---|---|---|---|
| 2.1 | Release/feasibility audit | v0.1.1 (`78fa753`), 78 tests, 13/13 package checks; Jev/Raven capabilities and pricing reviewed | Valid audit |
| 2.2 | API validation pilot | Jev typed decisions valid; Raven required trajectory message shape (initial HTTP 422 then valid); Jev relevance F1 0.783 vs BM25 0.592; Raven outcome 10/10, quality MAE 0.576; Jev accepted 155k tokens and rejected >262k; Raven accepted 38.8k/96.7k despite 16k metadata | Positive feasibility; small synthetic sample |
| 2.3 | Adversarial benchmark (150 relevance / 50 trajectories) | Jev top-k F1 0.713 vs BM25 0.557; Raven outcome/success 100%, quality MAE 0.479 | **Relevance results invalidated** by label leakage discovered in 2.4; Raven descriptive only |
| 2.4 | Dataset audit and review design | `ERROR`-only heuristic F1 0.9735; explicit generated flags in 75.5% of critical chunks vs 0% non-critical; only 8 unique tasks; frozen threshold 0.35; blind review interface and 10-task harness | Valid audit; dataset rejected for Jev claims |
| 2.5 | Corrected dataset and calibration | 150 unique tasks; disjoint task families/templates across calibration/test; explicit flags 0; `ERROR`-only F1 0.266; new frozen threshold 0.40; corrected Jev test F1 0.944 vs BM25 0.537 | Positive correction; residual keyword cue (F1 0.563) |
| 2.6 | Six-run controlled pilot | 6/6 verifier passes; two runs hit 8-turn limit; B/C cost more; Jev evaluator $0.00020555, total $0.00061124 | **Invalid as representative** due harness defects; preserved |
| 2.7 | Root-cause analysis | Confirmed read-file/tiny-output optimization, removed imports/pwd/ls outputs, no top-1 fallback, max-turn artifact, non-equivalent budgets, Raven lacked process questions | Valid analysis |
| 2.8 | Corrected harness and fixed-context replay | 14/14 offline tests; 17 fixtures (13 eligible/4 ineligible); exact retained-token match 13/13; cached Jev 13; Jev line recall 1.0 vs BM25 0.654, critical omissions 0 vs 5; Jev evaluator $0.00144173 > modeled saving $0.0003918 | Positive harness correction; negative Jev economics in replay |
| 2.9 | Break-even and selective policy | Break-even reuse 0.58–133.7 depending on price/cache/reduction; historical vs incremental costs separated; deterministic preflight policy defined; 36-run pilot planned | Conditional feasibility |
| 2.10 | Selective 36-run pilot | Valid attempt: 35/36 verified, 36/36 process complete; Jev 7 events (3 misses, 4 hits) $0.00037118; total valid $0.05237263; cumulative incl. invalid attempt $0.11750199; B mean reduction 18.79%, D 21.74%; D cost/verified $0.00153173 vs B $0.00138914 | Descriptive pilot; invalid attempt preserved |

## 4. Positive results

- Kestrel eligibility rules (tool allowlist, minimum tokens/lines, guards) reliably excluded unsafe or small outputs.
- Structural protection retained head/tail, command exit status and structural lines.
- Matched retained-token replay enabled a fair BM25/Jev comparison: Jev preserved all critical lines, BM25 omitted critical lines in 5/13 fixtures.
- Deterministic verification and process completion were separated; Phase 2.10 valid pilot had 36/36 process completion with a reserved final-answer turn.
- Application cache produced real savings in Phase 2.10: 4 hits / 7 Jev decision events, $0.00048781 saved (56.8% of no-cache Jev cost on called events).

## 5. Negative results

- Phase 2.3 relevance metrics were dominated by label leakage and cannot support Jev claims.
- Phase 2.6 aggressive optimization removed needed imports and command outputs, increasing turns/tool calls; B/C cost more and two runs hit the turn limit.
- Jev evaluator cost can exceed agent inference savings: Phase 2.6 Jev was 33.6% of total spend; Phase 2.8 replay net was negative under fresh-input pricing.
- Under low primary price and high prompt-cache share, Jev break-even required ~122–147 reuses at 50% reduction with zero app-cache hits; even 80% app-cache hits required ~25–27 reuses.
- Phase 2.10 selective Jev did not beat BM25 on cost per verified task ($0.00153173 vs $0.00138914); no statistical non-inferiority claim is made.
- Raven process-issue labels disagreed with deterministic process status in 4/36 runs.

## 6. Invalid experiments preserved

1. **Phase 2.3 relevance dataset:** leaked generation flags and position patterns; retained and marked invalid for Jev claims.
2. **Phase 2.6 six-run pilot:** applied optimization to `read_file` and tiny outputs below Kestrel gates; lacked structural protection; max-turn artifact; retained and analyzed.
3. **Phase 2.10 attempt 1:** `run_command` was not mapped to the effective `shell`/`grep` tool, so no optimization occurred; cost $0.06512936, 0 Jev calls; retained separately and excluded from comparison metrics.

## 7. Economics and cache observations

- Jev input-token model fitted to cached long-output calls: `J(O) ≈ 610.213 + 1.883502 × O`; Jev price used $0.021/M input (list $0.042/M).
- Break-even reuse `R* = C_J / (O × r × P_in × ((1-c)+c×d) / 1e6)`.
- Application-cache hits in repeated experimental runs are a repetition artifact, not evidence of production hit rate; cache hit rate and cost must be reported separately for cached vs uncached repetitions.
- Extra tool calls and cache invalidation can dominate small evaluator savings: 10k invalidated prefix tokens cost about as much as one Jev call at low provider prices.

## 8. Remaining evidence gaps

- Synthetic tasks and logs only; no representative real-repository validation.
- No completed independent human review; labels are generated, not human-verified.
- Small samples; no statistical power or non-inferiority claims.
- Only one fixed model/provider in live pilots; pricing/caching/availability may change.
- Economic policy skip path was not exercised live; Jev decision count is small (7 events, 3 network calls).
- No DPA/ZDR review for content egress; Jev/Raven remain disabled by default and unimplemented in the runtime.
- No production shadow run on Kestrel v0.1.1; no full 90-run benchmark.

## 9. Claims not supported

Do not claim production readiness, general token/cost savings, statistical non-inferiority, Raven equivalence to deterministic verification, stable cache-hit rates, or validity of the Phase 2.3 relevance results. No model-assisted calls are enabled in this branch. Phase 2.11 proposed shadow observability and the Phase 3 architecture; implementation and shadow measurements belong to the separate Phase 3.1 development record, not to the Phase 2.1–2.10 findings above.

## 10. Proposed next steps

1. Run the corrected deterministic shadow mode on real (consented, metadata-only) sessions and verify observability fields and zero mutation.
2. If content-egress consent is approved, evaluate the documented Jev sidecar offline/behind the deterministic preflight and hard caps; keep Raven strictly offline for auxiliary evaluation.
3. Complete independent human review and a repeated, cache-controlled long-output pilot before any production enforcement.
4. Keep original-output fallback and deterministic verification authoritative.
