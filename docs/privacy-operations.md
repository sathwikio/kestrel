# Privacy and operations

## Privacy model

Consent is explicit. With no consent, every module is `off` and no file is written. Consent is recorded in the user config (`~/.config/opencode/kestrel.json`) by `/kestrel consent`; a project may also set `consent.granted: true` explicitly. Original-output storage is a **separate** grant (`/kestrel consent storage` or `consent.originalOutput: true`); it is never implied by telemetry consent. Managed policy can require or waive consent and can revoke storage consent.

Tiers:

| Tier | Implemented | Data |
|---|---|---|
| `none` | yes | Nothing leaves the process; modules off. |
| `metadata` (default after consent) | yes | Counts, timings, model/tool names, token estimates, SHA-256 references, hashed session id. |
| `redacted` | not implemented | Config accepted, downgraded to metadata. |
| `full` | not implemented | Config accepted, downgraded to metadata. |

The metadata record builder has no field that can carry prompt or tool text. A canary test asserts zero secret content in records. Redaction helpers exist for future capture and for callers, but are not on the metadata path.

No network client is present in this build. The local sink writes `${XDG_STATE_HOME:-~/.local/state}/kestrel/events.jsonl` (or the configured directory) with a 100 MB ring. Blob originals are written only with `consent.originalOutput`; they are per-state-directory, mode `0600`, retained per `relevance.retentionHours` (default 24 h) and pruned at startup. Shadow never writes originals; enforce without storage consent fails open. Installation id is a random UUID stored beside the sink, not a hostname/MAC/user id.

## Operations

`/kestrel status` prints module mode/state, consent, warnings, capabilities and sink paths. States: `off`, `shadow`, `enforce`, `blocked` (missing hook/consent), `error` (circuit open). A module in `error` is isolated; the other modules continue.

Config precedence: managed `/etc/kestrel/policy.json` (or `KESTREL_MANAGED_FILE`) > project `.opencode/kestrel.json` > user `~/.config/opencode/kestrel.json` > built-in defaults. Plugin options are merged at project level. Invalid layers are ignored with a warning; invalid or unreadable managed policy fails closed (all modules off).

Troubleshooting:

- No telemetry: check consent, `telemetry.mode`, and the sink directory.
- Relevance not firing: tool must be in `relevance.tools`, output must meet `minTokens`/`minLines`, and the tool must not be `read`.
- Enforce seems inert: check `/kestrel status`; a module with an open circuit or `blocked` state is effectively off.
- Restore: `/kestrel restore <sha256>` from the marker. Blobs expire after the retention window.
- Uninstall: remove the plugin entry; there is no provider/model/config state to undo.

Emergency stop: set `KESTREL_MANAGED_FILE` to a policy with `forceOff: ["telemetry","decisions","relevance"]`, or set all three modes to `off` in project config. No restart is required beyond the next hook/config load.

## Consent changes in an active session

`/kestrel revoke` writes the user-level consent record and reloads user, project and managed configuration into the **active** runtime. If consent is required and now absent, telemetry stops immediately: queued records are flushed once, the sink is closed, and decisions/relevance are forced off for the rest of the process. No new telemetry records, blob writes, tool pruning or result replacement can occur after the command returns. Project configuration, plugin options and managed policy still take precedence, so `/kestrel revoke` reports the effective state rather than assuming success; a managed `requireConsent: false` keeps telemetry active and says so.

Revocation does not delete data. Previously written `${XDG_STATE_HOME:-~/.local/state}/kestrel/events.jsonl` records and any stored originals under `blobs/` remain in place, subject to the existing retention window, until the operator removes them. `/kestrel consent` and `/kestrel consent storage` also reload configuration, but enabling a module that was off when the session started still requires a new session because hooks are registered at load time.

## Cost and usage fields

`kestrel.cost.usd` stores the finite provider-reported USD value verbatim; it is never rounded before storage and is rounded only by a display layer. A missing cost is omitted, which is different from a provider-reported `0`. Token fields are omitted when the provider did not report them. `session.usage.updated` carries cumulative session totals, so records are tagged `kestrel.usage.scope=session_cumulative`; aggregation keeps the latest value per session instead of summing snapshots (`aggregateUsage`), and `usageDelta` is available when an incremental view is required.

## Turn semantics

A turn begins on `session.execution.started` and ends exactly once on `session.execution.succeeded`, `.failed` or `.interrupted`. The turn identifier is derived from the native event id (`turn-<12 hex>`), so resumed sessions and concurrent sessions do not reuse identifiers. Tool calls are pinned to the turn in which they started; a later result still carries that turn. Subagent sessions use their own session id and registry entry. `session.usage.updated` is cumulative and is stored as the latest snapshot for the current turn; it is emitted only at the matched turn boundary, so repeated updates and duplicate completion events cannot double count usage.

Every turn-scoped metadata record (`model.request`, `tool.call`, `tool.result`, `turn.end`, decision, relevance and restore) carries the same `kestrel.turn.id` as its `turn.start`, so native verification can correlate events without reading prompt or tool content.
