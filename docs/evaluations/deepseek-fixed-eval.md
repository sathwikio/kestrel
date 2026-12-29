# Fixed DeepSeek evaluation

## Question

With the model held fixed, does Kestrel's deterministic decisions-enforce mode reduce tokens, recorded cost, wall time and tool calls without hurting correctness?

## Controls

| Item | Value |
|---|---|
| Harness | OpenCode 2.6.7 |
| Model | `nexus-fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214#high` |
| Model verification | Every run verified the same provider, model id and `high` variant |
| Hardware | Apple M5, 24 GB unified memory, macOS 27.3 (arm64) |
| Design | 5 tasks × 2 arms × 3 repetitions = **30 runs** |
| Arm A | Native OpenCode; no Kestrel plugin; zero Kestrel events |
| Arm B | Kestrel decisions `enforce`, `allowPruning: true`, `maxTools: 8`, `coreTools: ["shell", "read"]`, `confidenceThreshold: 0.001`; relevance `off`; metadata-only local telemetry; original-output storage not granted |
| Isolation | Fresh workspace, fresh XDG config/state/database roots and fresh session per run |
| Order | Balanced alternating A/B order per task across the three repetitions (`AB,BA,AB` or `BA,AB,BA`) |
| Grading | Correctness checked from produced artifacts and exit status, not model prose |
| Aggregation | Headline uses **sums of per-task medians**; total-sum deltas are shown in parentheses |

## Correctness

- Arm A: 15/15 correct.
- Arm B: 15/15 correct.
- Every task: 3/3 in both arms.
- Correctness regressions: **0**.
- Infrastructure: 30/30 runs valid; plugin loaded in 15/15 Kestrel runs; native runs had 0 Kestrel events.

## Per-task medians (A → B, change)

| Task | Total tokens | Tool calls | Recorded cost (USD) | Wall time (s) |
|---|---|---|---|---|
| t1 | 168,361 → 128,758 (−23.5%) | 6 → 4 (−33.3%) | 0.00534 → 0.00476 (−10.9%) | 8.80 → 5.98 (−32.0%) |
| t2 | 44,361 → 40,968 (−7.6%) | 4 → 4 (0%) | 0.00129 → 0.00096 (−25.3%) | 4.47 → 4.90 (+9.6%) |
| t3 | 56,668 → 53,342 (−5.9%) | 5 → 7 (+40.0%) | 0.00137 → 0.00137 (−0.4%) | 6.33 → 6.38 (+0.8%) |
| t4 | 63,221 → 55,213 (−12.7%) | 9 → 7 (−22.2%) | 0.00162 → 0.00127 (−21.4%) | 5.40 → 5.17 (−4.3%) |
| t5 | 162,103 → 119,629 (−26.2%) | 8 → 6 (−25.0%) | 0.00591 → 0.00572 (−3.3%) | 8.72 → 6.98 (−20.0%) |

## Aggregate medians (sum of task medians; total-sum delta in parentheses)

| Metric | A Native | B Kestrel | Change |
|---|---:|---:|---:|
| Tool calls | 32 | 28 | **−12.5%** (−15.8%) |
| Fresh input tokens | 80,877 | 74,973 | −7.3% (−26.7%) |
| Output tokens | 2,882 | 2,542 | −11.8% (−10.7%) |
| Reasoning tokens | 640 | 564 | −11.9% (−8.2%) |
| Cached read tokens | 386,892 | 320,576 | −17.1% (−17.5%) |
| Cached write tokens | 0 | 0 | 0% |
| **Total tokens** | 494,714 | 397,910 | **−19.6%** (−19.3%) |
| **Recorded cost (USD)** | 0.01553 | 0.01408 | **−9.4%** (−24.0%) |
| **Wall time (s)** | 33.72 | 29.41 | **−12.8%** (−10.9%) |

**Headline:** 30 runs, **30/30 correct**, **19.6% token reduction**, **9.4% recorded cost reduction**, **12.8% wall-time reduction**, **12.5% fewer tool calls**, based on sums of per-task medians.

## Plugin overhead

- Kestrel decision hook: 39 ms total across 70 decisions; median 2 ms per run, maximum 5 ms.
- That is 0.04% of median wall time; tool catalog reduced from 12 to 8 tools.
- Telemetry and plugin-load overhead were not separately measured.

## Variation

Within-cell range divided by median (median, maximum across cells):

| Metric | Median | Maximum |
|---|---:|---:|
| Total tokens | 21.3% | 69.9% |
| Recorded cost | 20.0% | 123.2% |
| Wall time | 22.1% | 56.4% |
| Tool calls | 40.2% | 75.0% |

Kestrel total tokens were lower in 14/15 paired runs; all five task medians were lower; one run (`t3`, repetition 1) was higher.

## Limitations

- **Small sample:** five synthetic tasks and three repetitions per arm (30 runs). No power analysis or confidence interval establishes a precise effect.
- **Synthetic tasks:** the tasks are not a representative sample of real repositories or production work.
- **Provider/cache nondeterminism:** variation was large (table above). Recorded cost is OpenCode usage metadata, not an invoice; provider pricing and cache accounting may change.
- **Aggregation sensitivity:** median-based cost reduction is 9.4%, while total-sum cost reduction is 24.0%. The headline follows the stated sum-of-per-task-medians method.
- **Order:** balanced alternating order per task, not full randomization; not a blind study.
- **Isolated harness:** fixed OpenCode 2.6.7 configs excluded the daily global MCP servers and other plugins; results may differ in a full daily environment.
- **Partial overhead measurement:** only decision-hook latency was measured; telemetry, disk and plugin-load overhead were not isolated.
- **Single module:** relevance was off; this evaluation tests decisions-enforce only and does not validate relevance savings.
- **Directional claim:** treat the savings as directional evidence, not a conclusive or generalizable savings claim.

Sanitized aggregate data: [`deepseek-fixed-eval-results.json`](deepseek-fixed-eval-results.json).
