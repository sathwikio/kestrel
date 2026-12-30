# Proposed Raven offline evaluation interface (not implemented)

**Status:** design note only. No Raven API client, network call, credential access or live evaluation is implemented in this branch.

## Purpose

Use LangChain Raven-1 as an **auxiliary offline trajectory evaluator** for research and post-run analysis. The deterministic task verifier remains authoritative for task success. Raven must never be the sole grader and must not run in the live request path.

## Input

```ts
interface RavenEvaluationInput {
  readonly trajectory: readonly ChatMessage[]; // sanitized synthetic/consented trajectory
  readonly task: string;
  readonly finalAnswer: string;
  readonly workspaceArtifacts: Record<string, string>;
  readonly processStatus: {
    readonly taskSuccess: boolean;
    readonly processCompletion: boolean;
    readonly processIssue: "none" | "max_turns" | "missing_final_answer" | "disallowed_tool" | "tool_error" | "api_error";
    readonly turns: number;
    readonly effectiveTurnLimit: number;
  };
}
```

Inputs must be synthetic or explicitly sanitized with content-egress consent. Private telemetry must never be transmitted. The trajectory should use a recognized message shape (e.g., OpenAI-style messages with tool calls/results).

## Evaluation schema

Raven is asked typed `noul`, `choice` and `score` questions:

- `task_success` (`noul`): did the task succeed based on trajectory/workspace artifacts?
- `outcome` (`choice`): `success`, `failed_tests`, `incomplete`, `wrong_artifact`, `tool_error`.
- `quality` (`score`, 0–3): poor/fair/good/excellent.
- `process_completion` (`noul`): did the agent produce a final answer within the effective turn limit without disallowed tools or unresolved tool errors?
- `process_issue` (`choice`): `none`, `max_turns`, `missing_final_answer`, `disallowed_tool`, `tool_error`, `api_error`.

Process completion is separate from task success: a run can pass deterministic verification while still hitting the turn limit or missing a final answer.

## Output and comparison

The evaluator stores raw labels, usage metadata, latency and model/provider identity locally. Reports compare Raven labels with:

- deterministic verifier results for `task_success`/`outcome`;
- deterministic process status for `process_completion`/`process_issue`;
- generated or human-verified reference quality labels, clearly marked by provenance.

Agreement is reported descriptively. Raven disagreements never override deterministic verification.

## Safety and cost

- Offline only; no automatic context removal.
- No live API calls in this branch and no credential access.
- Explicit content-egress consent and provider retention review required before any future integration; Raven currently has no ZDR endpoint and retains prompts per endpoint metadata.
- Free-tier rate limits/time are tracked; API cost is recorded as $0 only when provider usage confirms zero.
