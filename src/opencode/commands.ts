import type { KestrelRuntime, SessionState } from "./runtime.js";
import type { ConfigPaths } from "../core/config.js";
import { grantConsent, revokeConsent } from "../core/config.js";
import type { KestrelEvent } from "../core/types.js";

export const COMMAND_USAGE = "Usage: /kestrel status | consent [storage] | revoke | restore <sha256> | config";

export interface CommandInput {
  readonly sessionID: string;
  readonly prompt: { readonly text?: string } & Record<string, unknown>;
  readonly delivery?: unknown;
}

export interface CommandDeps {
  runtime: KestrelRuntime;
  paths: ConfigPaths;
  capabilities: Record<string, string>;
  stateOf: (sessionID: string) => SessionState;
  emit: (event: KestrelEvent) => void;
  deliver: (payload: { sessionID: string; text: string; delivery?: unknown }) => Promise<void>;
}

/** OpenCode 2.6.7 command payloads carry `PromptInput.Prompt.text`, not `content`/`parts`. */
export function promptText(prompt: unknown): string {
  if (typeof prompt === "string") return prompt;
  if (!prompt || typeof prompt !== "object") return "";
  const p = prompt as { text?: unknown; content?: unknown; parts?: unknown };
  if (typeof p.text === "string") return p.text;
  for (const value of [p.content, p.parts]) {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      const text = value.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("\n");
      if (text) return text;
    }
  }
  return "";
}

export function parseKestrelCommand(text: string): { action: string; args: string[] } {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens[0] === "kestrel" || tokens[0] === "/kestrel") tokens.shift();
  const action = (tokens.shift() ?? "status").toLowerCase();
  return { action, args: tokens };
}

/**
 * Produce the user-visible reply. Operational failures become a diagnostic string
 * (and a telemetry error), never a silent no-op.
 */
export async function handleKestrelCommand(input: CommandInput, deps: CommandDeps): Promise<string> {
  let action = "status";
  try {
    const parsed = parseKestrelCommand(promptText(input.prompt));
    action = parsed.action;
    switch (action) {
      case "status":
        return JSON.stringify(deps.runtime.status(deps.capabilities), null, 2);
      case "config":
        return JSON.stringify(deps.runtime.config, null, 2);
      case "consent": {
        const storage = parsed.args[0] === "storage";
        grantConsent(deps.paths, new Date(), storage ? { originalOutput: true } : {});
        await deps.runtime.reload("consent_granted");
        const status = deps.runtime.status();
        const effective = status.modules.map((m) => `${m.module}=${m.state}`).join(", ");
        if (!storage) {
          return `Kestrel consent recorded: metadata-only telemetry is available on the next session. Original-output storage remains off. Effective now: ${effective}.`;
        }
        if (!status.consent.originalOutput) {
          return `Kestrel consent recorded, but original-output storage is not enabled because managed policy forbids content capture. Effective now: ${effective}.`;
        }
        return `Kestrel consent recorded: original-output storage is enabled for relevance enforcement. Takes effect on the next session. Effective now: ${effective}.`;
      }
      case "revoke": {
        revokeConsent(deps.paths);
        await deps.runtime.reload("consent_revoked");
        const status = deps.runtime.status();
        const effective = status.modules.map((m) => `${m.module}=${m.state}`).join(", ");
        const retained = "Previously recorded telemetry and stored originals are retained, not deleted.";
        if (status.consent.granted) {
          const source = deps.runtime.managed.telemetry?.requireConsent === false ? "managed policy requires consent" : "project or plugin configuration grants consent";
          return `Kestrel consent recorded as revoked, but ${source}, so telemetry remains active. Effective: ${effective}. ${retained}`;
        }
        return `Kestrel consent revoked. All modules and original-output storage are off. Effective: ${effective}. ${retained}`;
      }
      case "restore": {
        const sha = (parsed.args[0] ?? "").toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(sha)) return `Invalid or missing sha256. ${COMMAND_USAGE}`;
        const blob = deps.runtime.store.get(sha);
        if (blob === undefined) return "No such blob, or it has expired.";
        const state = deps.stateOf(input.sessionID);
        deps.emit({ type: "relevance.restore", sessionId: input.sessionID, turnId: state.turnId, sha256: sha, at: Date.now() });
        return blob;
      }
      default:
        return `Unknown /kestrel action "${action}". ${COMMAND_USAGE}`;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const diagnostic = `Kestrel ${action} failed: ${message}`;
    deps.runtime.warnings.push(diagnostic);
    deps.emit({ type: "error", module: "commands", code: "command_failed", at: Date.now() });
    return diagnostic;
  }
}

/**
 * Handle a command and deliver the reply through the OpenCode 2.6.7 prompt payload:
 * `{ sessionID, text, delivery }`. A delivery failure is surfaced, not swallowed.
 */
export async function executeKestrelCommand(input: CommandInput, deps: CommandDeps): Promise<string> {
  const reply = await handleKestrelCommand(input, deps);
  try {
    await deps.deliver({ sessionID: input.sessionID, text: reply, delivery: input.delivery });
  } catch (error) {
    const message = `Kestrel could not deliver command response: ${error instanceof Error ? error.message : String(error)}`;
    deps.runtime.warnings.push(message);
    deps.emit({ type: "error", module: "commands", code: "command_delivery_failed", at: Date.now() });
    throw new Error(message);
  }
  return reply;
}
