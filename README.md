# Kestrel

**More tool calls don't mean better results.**

Kestrel is a local-first plugin for OpenCode. It records what a session spends, can suggest a smaller tool catalog, and can trim long tool output without summarizing it. Models, providers, permissions and your OpenCode config stay as they are.

Kestrel v0.2.0 is an experimental public release. It is not published to npm. See the [v0.2.0 release notes](docs/releases/v0.2.0.md) and [changelog](CHANGELOG.md).

## What it does

- **Telemetry** writes metadata-only records to a local JSONL file. It is off until you consent.
- **Decisions** are advisory in `shadow`. `enforce` prunes the model tool catalog only with `allowPruning: true`.
- **Relevance** ranks lines with local BM25. `enforce` replaces long shell output only with separate original-output storage consent. `read` is never compressed.

The default after consent is **Telemetry-only**. Optimization modules stay off until a project enables them.

**v0.2.0 shadow optimization:** Phase 3.1 adds deterministic shadow evaluation and metadata-only observability. In `shadow` mode, eligible long `shell`/`bash`/`grep` output is measured with a rendered-token-budget packer (including separators and elision markers); Kestrel records eligibility, skip reasons, proposed savings, protected-line counts and modeled/attempted/actual cost fields without mutating results or storing originals. Defaults, consent controls and the legacy v0.1.1 enforcement packer are unchanged. No live Jev/Raven calls, network ranker or automatic context removal are implemented. See the [v0.2.0 release notes](docs/releases/v0.2.0.md) and [Phase 3.1 report](docs/research/phase3.1-report.md).

## Architecture

```mermaid
flowchart LR
  Dev[Developer] --> OC[OpenCode 2.6.7]
  OC --> Adapter[Kestrel OpenCode adapter]
  subgraph Core[Harness-independent core]
    T[Telemetry]
    D[Decisions]
    R[Relevance]
  end
  Adapter --> T
  Adapter --> D
  Adapter --> R
  T --> JSONL[(Local JSONL)]
  D --> Catalog[Model tool catalog]
  R --> Blobs[(SHA-256 blob store)]
  R --> Marker[Elision marker]
```

The adapter registers hooks in a fixed order: telemetry, then decisions, then relevance. It never registers permission, provider or model transforms. Only two points can change session behavior: the tool catalog and a long tool result. See [implementation notes](docs/iterations.md#implementation-notes-v020).

## Module behavior

```mermaid
flowchart TB
  subgraph Telemetry
    T0[off] -->|consent| T1[metadata]
  end
  subgraph Decisions
    D0[off] --> D1[shadow: advisory, no mutation]
    D1 -->|allowPruning true| D2[enforce: prune catalog]
  end
  subgraph Relevance
    R0[off] --> R1[shadow: measure, no store]
    R1 -->|originalOutput true| R2[enforce: replace and store]
  end
```

Each module has its own supervisor and circuit breaker. A failure in one does not disable the other two. Pruning is not authorization: OpenCode permissions remain authoritative.

## Data flow

```mermaid
sequenceDiagram
  actor Dev as Developer
  participant OC as OpenCode
  participant K as Kestrel
  participant M as Model
  participant S as Local state
  Dev->>OC: prompt
  OC->>K: context hook
  K->>S: metadata telemetry
  K->>K: decide tools if enabled
  OC->>M: request with tool catalog
  M->>OC: tool call
  OC->>K: execute.after
  K->>S: metadata telemetry before compression
  K->>K: rank, pack, store if enforce
  OC->>M: tool result
  M->>OC: read blob or /kestrel restore
```

## Evaluations

Hardware: Apple M5, 24 GB unified memory, macOS 27.3 (arm64). Harness: OpenCode 2.6.7. Built with TypeScript, Node.js 22, Zod, Vitest, local BM25, JSONL telemetry and a SHA-256 blob store. Both evaluations use five synthetic tasks, `t1` to `t5`.

### Nexus Auto pilot

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/nexus-auto-pilot-dark.svg">
  <img src="docs/assets/nexus-auto-pilot-light.svg" alt="Nexus Auto pilot bar chart. Total tokens: Native 386,821; Decisions 314,278 (-18.8%); Relevance 392,734 (+1.5%); Both 324,679 (-16.1%). Tool calls: Native 25; Decisions 23; Relevance 30; Both 30." width="920">
</picture>

Decisions used deterministic BM25 and RRF, with no model call. They cut total tokens by **18.8%** (386,821 to 314,278) and tool calls by 8.0%. Relevance-only was **negative**: tokens rose 1.5% and tool calls rose 20.0%. The combined cell cut tokens 16.1% but raised tool calls 20.0% and wall time 44.3%.

*Pilot qualification:* one final cell per task and configuration after repeats on `t3` and `t5`. Model: `nexus-fireworks/auto#high`. Directional evidence only. Recorded pilot cost varied sharply and is not shown as a savings claim. Details: [Nexus Auto pilot](docs/evaluations/nexus-auto-pilot.md).

### Fixed DeepSeek evaluation

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/deepseek-fixed-dark.svg">
  <img src="docs/assets/deepseek-fixed-light.svg" alt="Fixed DeepSeek evaluation grouped bars. Native versus Kestrel: total tokens 494,714 to 397,910 (-19.6%); recorded cost $0.01553 to $0.01408 (-9.4%); wall time 33.72 s to 29.41 s (-12.8%); tool calls 32 to 28 (-12.5%)." width="920">
</picture>

Native OpenCode versus Kestrel decisions-enforce. **30 runs, 30/30 correct**, zero regressions. Sums of per-task medians: tokens **-19.6%**, recorded cost **-9.4%**, wall time **-12.8%**, tool calls **-12.5%**.

*Fixed-evaluation qualification:* five synthetic tasks, three repetitions per arm, balanced alternating order. Model: `nexus-fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214#high`. Recorded cost is usage metadata, not an invoice. Total-sum cost change is -24.0%. Relevance was off. Details: [Fixed DeepSeek evaluation](docs/evaluations/deepseek-fixed-eval.md).

Charts are generated from the sanitized JSON files in [`docs/evaluations/`](docs/evaluations/). Reproduce offline checks with `npm run verify`. Native model evaluations are manual and never run in CI.

## Install

Full steps: [`INSTALL.md`](INSTALL.md).

```bash
git clone https://github.com/sathwikio/kestrel.git
cd kestrel
npm ci
npm run build
npm pack
```

In the target project, create `.opencode/plugins/package.json`:

```json
{
  "name": "kestrel-plugins",
  "private": true,
  "type": "module",
  "dependencies": {
    "@kestrel/opencode": "file:/absolute/path/to/kestrel-opencode-0.2.0.tgz",
    "@opencode/plugin": "2.6.7"
  }
}
```

```bash
cd .opencode/plugins
npm install --no-audit --no-fund
printf 'export { default } from "@kestrel/opencode";\n' > kestrel.ts
```

OpenCode loads `.opencode/plugins/kestrel.ts` automatically.

## Configure

Save as `<project>/.opencode/kestrel.json`. This is the telemetry-only posture:

```json
{
  "version": 1,
  "consent": { "granted": true, "originalOutput": false },
  "telemetry": { "mode": "metadata", "sink": { "type": "local" } },
  "decisions": { "mode": "off", "allowPruning": false },
  "relevance": { "mode": "off" }
}
```

Precedence: managed policy, then project config, then user config, then defaults. Details: [privacy and operations](docs/privacy-operations.md).

### Commands

- `/kestrel status` shows module states, consent and capabilities.
- `/kestrel consent` grants metadata telemetry only.
- `/kestrel consent storage` separately grants original-output storage.
- `/kestrel revoke` clears consent and storage.
- `/kestrel restore <sha256>` returns a stored original.
- `/kestrel config` prints the effective config.

## Uninstall

Remove Kestrel only. Do not delete the whole `.opencode/plugins` directory, because it may hold other plugins.

```bash
# Project install, from the project root
npm --prefix .opencode/plugins uninstall @kestrel/opencode
rm -f .opencode/plugins/kestrel.ts
rm -f .opencode/kestrel.json

# Optional: remove local telemetry and stored originals
rm -rf "${XDG_STATE_HOME:-$HOME/.local/state}/kestrel"
```

For a global local plugin install:

```bash
rm -rf "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/kestrel"
rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/kestrel.json"
```

No provider, model, permission or `opencode.json` entry is changed by install or removal.

## Future research

Model-assisted decisions and optional Whiskers/Spotlight integration are research directions only. Neither is an implemented feature of v0.2.0. Decisions are deterministic BM25 and RRF. Relevance uses local BM25 only, with no network ranker. The proposed Jev sidecar and offline Raven evaluation interfaces are design notes only; live external model calls remain unimplemented and disabled.

## Docs

- [Changelog](CHANGELOG.md)
- [v0.2.0 release notes](docs/releases/v0.2.0.md)
- [Evaluation methodology and results](docs/evaluations/README.md)
- [Phase 2 research report](docs/research/phase2-research-report.md)
- [Phase 3.1 report](docs/research/phase3.1-report.md)
- [Privacy and operations](docs/privacy-operations.md)
- [Verification record](docs/verification.md)
- [Iteration notes](docs/iterations.md)
- [Pre-release audit](docs/audit-2026-12-29.md)

Apache-2.0. Experimental release. Not published to npm.
