# Changelog

All notable changes to Kestrel are recorded here. Release notes are also published under [`docs/releases/`](docs/releases/).

## [0.2.0] — 2026-12-30 (experimental)

### Added

- Phase 3.1 deterministic shadow optimization: rendered-token-budget packer for eligible long `shell`/`bash`/`grep` output, measured with newline separators and pending elision markers.
- Metadata-only shadow observability fields: `eligible`, `skip_reason`, `proposed_saved_tokens`, `protected_lines` (shadow-only), `token_budget`, `modeled_cost_usd`, `attempted_cost_usd`, `actual_cost_usd` and `estimated_cost_usd` (attempted alias).
- Broader structural/status protection for shadow packing, including command status headers, diffs, tracebacks, indented stack frames, uppercase log levels and common error markers.
- `minKeepLines` floor up to `maxRatio` and `neighbour` adjacency preference in shadow packing.
- Isolated OpenCode 2.6.7 local mock-provider validation (46/46 checks) and Phase 2/3.1 research and interface documentation.
- Proposed Jev sidecar and offline Raven evaluation interface design notes (not implemented; no network or credential code).

### Changed

- Eligibility gates normalize trailing empty lines before line/token counts and guards; empty input is ineligible.
- Shadow original-output fallback preserves the original output and records skip reasons on ranker, storage, no-expansion and protected-budget failures.
- `RelevanceOutcome` and relevance event additions are optional for v0.1.1 TypeScript compatibility.
- Offline evaluation now reports the shadow rendered-token-budget path (12 cases, mean reduction 0.6015, recall 1.0, zero failures).

### Preserved

- Defaults remain telemetry-only after consent; decisions and relevance remain `off` unless explicitly enabled.
- Consent controls and separate original-output storage consent are unchanged.
- Enforce mode retains v0.1.1 legacy line-count packing, `minKeepLines`, `neighbour`, marker and original-output fallback behavior.
- No automatic context removal, live Jev/Raven integration, external ranker, network client or credential access.

### Fixed

- Trailing empty lines no longer bypass eligibility and guard checks.
- Enforce mode no longer reports the shadow-specific `protected_lines` metric that legacy packing does not guarantee.

## [0.1.1] — 2026-12-29 (experimental)

- Consent revocation applies immediately to the active runtime, closes the telemetry sink, stops modules and disables original-output storage without deleting prior data.
- Telemetry preserves exact finite USD costs and distinguishes missing usage values from zero.
- Session usage snapshots are cumulative and tagged; turn identifiers correlate tool calls/results and turn boundaries.
- Native OpenCode 2.6.7 verification and clean-room package checks.

See [`docs/releases/v0.1.1.md`](docs/releases/v0.1.1.md).

## [0.1.0] — 2026-12-29 (experimental)

- Initial local-first OpenCode plugin: metadata-only telemetry, deterministic decisions, local BM25 relevance, consent controls, provenance storage and package verification.

See [`docs/releases/v0.1.1.md`](docs/releases/v0.1.1.md) for the prior release history and [`docs/iterations.md`](docs/iterations.md) for iteration records.
