import { Plugin } from "@opencode/plugin";
import { configPaths, grantConsent, revokeConsent } from "../core/config.js";
import { KestrelRuntime, SessionRegistry, currentTask, decideAndRecord, replaceToolText, textOfToolResult, toolResultSummary, toolSpecs } from "./runtime.js";
import { executeKestrelCommand, type CommandInput } from "./commands.js";
import { estimateTokens, sha256 } from "../core/util.js";
import type { KestrelEvent } from "../core/types.js";

const VERSION = "0.1.1";

export default Plugin.define({
  id: "kestrel",
  async setup(ctx) {
    const runtime = new KestrelRuntime({ options: ctx.options as Record<string, unknown>, projectDir: (ctx.location as any)?.directory ?? process.cwd() });
    const sessions = new SessionRegistry();
    const paths = configPaths();
    const registrations: Array<{ dispose: () => Promise<void> }> = [];
    let disposed = false;

    const emit = (event: KestrelEvent) => {
      try {
        runtime.telemetry.record(event);
      } catch {
        /* read-only module never breaks a hook */
      }
    };
    const stateOf = (sessionID: string) => sessions.get(sessionID);
    const turn = (sessionID: string) => stateOf(sessionID).turnId;
    const capabilities = {
      toolCatalog: "prune",
      toolResults: "replace",
      toolVeto: "none",
      modelSelect: "none",
      contentCapture: "metadata-only",
      opencodeVersion: ctx.app.version,
      adapterVersion: VERSION,
    };

    // 1. Telemetry registration order is part of the contract: it sees originals.
    try {
      registrations.push(
        await ctx.session.hook("context", (event: any) => {
          try {
            const state = stateOf(event.sessionID);
            const task = currentTask(event.messages ?? []);
            if (task) sessions.setTask(event.sessionID, task);
            emit({
              type: "model.request", sessionId: event.sessionID, turnId: state.turnId,
              model: { providerID: event.model?.providerID ?? "unknown", modelID: event.model?.id ?? event.model?.modelID ?? "unknown" },
              kind: "primary", tools: Object.keys(event.tools ?? {}).length, tokensEstimated: estimateTokens(JSON.stringify(event.messages ?? [])), at: Date.now(),
            });
          } catch { /* ignore */ }
        }),
      );
      registrations.push(
        await ctx.tool.hook("execute.after", (event: any) => {
          try {
            if (event.status !== "completed") return;
            const summary = toolResultSummary(event.result);
            sessions.incrementUsage(event.sessionID, event.tool);
            const turnId = sessions.recordCall(event.sessionID, event.id);
            emit({ type: "tool.result", sessionId: event.sessionID, turnId, callId: event.id, tool: event.tool, status: "ok", resultRef: { sha256: summary.sha256, bytes: summary.bytes }, originalTokens: summary.tokens, at: Date.now() });
          } catch { /* ignore */ }
        }),
      );
    } catch (error) {
      runtime.warnings.push(`telemetry hooks unavailable: ${(error as Error).message}`);
      runtime.supervisors.telemetry.setState("blocked", "hook_unavailable");
    }

    // 2. Tool decisions: advisory unless `allowPruning` explicitly opts into catalog shaping.
    //    Neither mode is an authorization control; permissions remain authoritative.
    if (runtime.supervisors.decisions.mode !== "off") {
      try {
        registrations.push(
          await ctx.session.hook("context", async (event: any) => {
            await runtime.supervisors.decisions.run(() => {
              const state = stateOf(event.sessionID);
              const task = currentTask(event.messages ?? []);
              if (task) sessions.setTask(event.sessionID, task);
              const tools = toolSpecs(event.tools ?? {});
              const mode = runtime.supervisors.decisions.effectiveMode();
              if (mode === "off") return;
              const pruning = mode === "enforce" && runtime.config.decisions.allowPruning === true;
              const decisionMode = pruning ? "enforce" : "shadow";
              const result = decideAndRecord(runtime, state, event.sessionID, tools, decisionMode, emit);
              if (pruning) {
                for (const name of result.drop) {
                  if (namedToolsSafe(tools, state.task).includes(name)) continue;
                  if (Object.keys(event.tools ?? {}).length <= 1) break;
                  delete event.tools[name];
                }
              }
            });
          }),
        );
      } catch (error) {
        runtime.warnings.push(`decision hook unavailable: ${(error as Error).message}`);
        runtime.supervisors.decisions.setState("blocked", "hook_unavailable");
      }
    }

    // 3. Relevance runs after telemetry and may replace long shell/grep output.
    if (runtime.supervisors.relevance.mode !== "off") {
      try {
        registrations.push(
          await ctx.tool.hook("execute.after", async (event: any) => {
            await runtime.supervisors.relevance.run(async () => {
              if (event.status !== "completed") return;
              const mode = runtime.supervisors.relevance.effectiveMode();
              if (mode === "off") return;
              const { text } = textOfToolResult(event.result);
              if (!text) return;
              const state = stateOf(event.sessionID);
              const source = `${event.tool} ${JSON.stringify(event.input ?? {})}`;
              const outcome = await runtime.relevance.process({ tool: event.tool, text, task: state.task, source });
              emit({
                type: "relevance", sessionId: event.sessionID, turnId: state.turnId, ranker: outcome.ranker, tool: event.tool,
                originalTokens: outcome.originalTokens, keptTokens: outcome.keptTokens, ratio: outcome.ratio, sha256: outcome.sha256 ?? sha256(text),
                fallback: outcome.fallback, cacheHit: outcome.cacheHit, elapsedMs: outcome.elapsedMs, shadow: outcome.shadow,
                eligible: outcome.eligible, skipReason: outcome.skipReason, proposedSavedTokens: outcome.proposedSavedTokens,
                estimatedCostUsd: outcome.estimatedCostUsd, modeledCostUsd: outcome.modeledCostUsd,
                attemptedCostUsd: outcome.attemptedCostUsd, actualCostUsd: outcome.actualCostUsd,
                protectedLines: outcome.protectedLines, tokenBudget: outcome.tokenBudget,
                at: Date.now(),
              });
              if (mode === "enforce" && outcome.changed && outcome.text) replaceToolText(event.result, outcome.text);
            });
            runtime.supervisors.relevance.succeed();
          }),
        );
      } catch (error) {
        runtime.warnings.push(`relevance hook unavailable: ${(error as Error).message}`);
        runtime.supervisors.relevance.setState("blocked", "hook_unavailable");
      }
    }

    // 4. Public event stream: turn boundaries, usage, tool calls, module health.
    const abort = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
          try {
            const data: any = (event as any).data ?? {};
            const sessionID: string | undefined = data.sessionID;
            if ((event as any).type === "session.execution.started" && sessionID) {
              const turnId = sessions.beginTurn(sessionID, (event as any).id);
              emit({ type: "turn.start", sessionId: sessionID, turnId, at: Date.now() });
            } else if ((event as any).type === "session.usage.updated" && sessionID) {
              const tokens = data.tokens;
              const usage = tokens
                ? { inputTokens: finiteNumber(tokens.input), outputTokens: finiteNumber(tokens.output), cachedTokens: finiteNumber(tokens.cache?.read), reasoningTokens: finiteNumber(tokens.reasoning) }
                : undefined;
              // Cumulative session snapshot: keep it for the turn boundary, never emit per update.
              sessions.recordUsage(sessionID, usage, finiteNumber(data.cost));
            } else if (((event as any).type === "session.execution.succeeded" || (event as any).type === "session.execution.failed" || (event as any).type === "session.execution.interrupted") && sessionID) {
              const end = sessions.endTurn(sessionID);
              if (!end.duplicate) {
                emit({ type: "turn.end", sessionId: sessionID, turnId: end.turnId, usage: end.usage, ...(end.costUsd !== undefined ? { costUsd: end.costUsd } : {}), usageScope: "session_cumulative", at: Date.now() });
              }
            } else if ((event as any).type === "session.tool.called" && sessionID) {
              const input = JSON.stringify(data.input ?? {});
              const turnId = sessions.recordCall(sessionID, data.id);
              emit({ type: "tool.call", sessionId: sessionID, turnId, callId: data.id, tool: data.name, inputRef: { sha256: sha256(input), bytes: Buffer.byteLength(input) }, at: Date.now() });
            }
          } catch { /* ignore one event */ }
        }
      } catch { /* subscription closed */ }
    })();

    // 5. User controls.
    try {
      registrations.push(
        await ctx.command.transform((editor) => {
          editor.add({
            name: "kestrel",
            description: "Kestrel: status | consent [storage] | revoke | restore <sha256> | config",
            execute: async (input) => {
              await executeKestrelCommand(input as CommandInput, {
                runtime,
                paths,
                capabilities,
                stateOf,
                emit,
                deliver: async (payload) => {
                  await (ctx.session as any).prompt(payload);
                },
              });
            },
          });
        }),
      );
    } catch (error) {
      const message = `commands unavailable: ${(error as Error).message}`;
      runtime.warnings.push(message);
      emit({ type: "error", module: "commands", code: "command_registration_failed", at: Date.now() });
    }

    runtime.warnings.push(`opencode ${ctx.app.version}; consent=${runtime.config.consent.granted}`);
    return async () => {
      if (disposed) return;
      disposed = true;
      abort.abort();
      for (const registration of registrations) {
        try { await registration.dispose(); } catch { /* ignore */ }
      }
      await runtime.dispose();
    };
  },
});

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function namedToolsSafe(tools: ReturnType<typeof toolSpecs>, task: string): string[] {
  const lower = task.toLowerCase();
  return tools.filter((t) => lower.includes(t.name.toLowerCase())).map((t) => t.name);
}

export { KestrelRuntime, currentTask, textOfToolResult, replaceToolText, decideAndRecord, SessionRegistry };
