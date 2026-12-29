# Nexus Auto pilot

## Question

Does deterministic tool-catalog decisions reduce context on a small task set, and does relevance-only compression help or hurt in aggregate?

## Controls

| Item | Value |
|---|---|
| Harness | OpenCode 2.6.7 |
| Model | `nexus-fireworks/auto#high` (Nexus Auto) |
| Hardware | Apple M5, 24 GB unified memory, macOS 27.3 (arm64) |
| Task set | 5 synthetic tasks, `t1`–`t5` |
| Configurations | A Native; B Decisions; C Relevance; D Both |
| Isolation | Fresh workspace, fresh OpenCode config/state/database roots and fresh session per run |
| Native arm | No Kestrel plugin; zero Kestrel telemetry events |
| Decisions arm | `mode: enforce`, `allowPruning: true`, `maxTools: 8`, `coreTools: ["shell", "read"]`, `confidenceThreshold: 0.001`; local BM25 + RRF + bounded prior; no model call |
| Relevance arm | `mode: enforce`, local BM25, `tools: ["shell"]`, `minTokens: 50`, `minLines: 20`, `targetRatio: 0.40`, `maxRatio: 0.60`, `timeoutMs: 250`; separate original-output storage consent |
| Aggregation | Sum across the five final task cells per configuration |

The pilot used one final cell per task/configuration. Initial attempts failed on `t3` (all configurations) and `t5` (decisions, relevance and both). Those two tasks were repeated as `v2`; the results below are the final cells, which were all correct. Total executions were 28 (20 initial + 8 repeats).

## Results

| Configuration | Final cells correct | Total tokens | Tool calls | Recorded cost (USD) | Wall time (s) |
|---|---:|---:|---:|---:|---:|
| A Native | 5/5 | 386,821 | 25 | 0.01548 | 39.84 |
| B Decisions | 5/5 | 314,278 | 23 | 0.06496 | 44.49 |
| C Relevance | 5/5 | 392,734 | 30 | 0.01353 | 33.83 |
| D Both | 5/5 | 324,679 | 30 | 0.15194 | 57.47 |

### Change versus native

| Configuration | Total tokens | Tool calls | Wall time | Recorded cost |
|---|---:|---:|---:|---:|
| B Decisions | **−18.8%** | −8.0% | +11.7% | +319.7% |
| C Relevance | **+1.5%** | +20.0% | −15.1% | −12.6% |
| D Both | −16.1% | +20.0% | +44.3% | +881.7% |

**Headline:** deterministic decisions reduced total tokens by **18.8%** (386,821 → 314,278) across the five final task cells.

**Relevance engine: negative aggregate result.** Relevance-only increased total tokens by **1.5%** and tool calls by **20%** (25 → 30) versus native. The combined decisions+relevance cell reduced tokens by 16.1% but increased tool calls by 20% and wall time by 44.3%, with recorded cost rising sharply. Relevance was therefore **not promoted**: it remains off by default, and its enforce path requires separate original-output storage consent.

## Limitations

- **Pilot scale:** one final cell per task/configuration after repeats; not enough for statistical confidence.
- **Task set:** five synthetic tasks; no claim of generalization to real repositories or other models.
- **Initial failures:** `t3` failed in all four initial configurations and `t5` failed in the three Kestrel configurations; the repeated `v2` cells were correct. Correctness is therefore not a robust comparative result from this pilot.
- **Cost anomalies:** recorded cost for the Kestrel arms varied sharply (for example B +319.7% and D +881.7% versus native) despite lower token totals. The pilot does not support any cost-saving claim; cost is usage metadata, not an invoice, and may reflect provider/cache/model accounting variation.
- **Provider nondeterminism:** Nexus Auto routing and cache behaviour were not held fixed beyond the model selector.
- **Order:** the pilot was not a randomized or blind study.
- **Scope:** only decisions and relevance were varied; telemetry was metadata-only; no OTLP or remote ranker was used.

Sanitized aggregate data: [`nexus-auto-pilot-results.json`](nexus-auto-pilot-results.json).
