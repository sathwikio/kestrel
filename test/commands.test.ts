import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../src/opencode/index.js";
import { KestrelConfigSchema, configPaths } from "../src/core/index.js";
import { KestrelRuntime } from "../src/opencode/runtime.js";
import {
  COMMAND_USAGE,
  executeKestrelCommand,
  handleKestrelCommand,
  parseKestrelCommand,
  promptText,
  type CommandDeps,
} from "../src/opencode/commands.js";
import type { KestrelEvent } from "../src/core/types.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kestrel-cmd-"));
  process.env.KESTREL_CONFIG_DIR = join(root, "cfg");
  process.env.KESTREL_STATE_DIR = join(root, "state");
  delete process.env.KESTREL_MANAGED_FILE;
});
afterEach(() => {
  delete process.env.KESTREL_CONFIG_DIR;
  delete process.env.KESTREL_STATE_DIR;
  delete process.env.KESTREL_MANAGED_FILE;
});

function runtime(consent = true) {
  const config = KestrelConfigSchema.parse({ consent: { granted: consent }, telemetry: { mode: "metadata" }, decisions: { mode: "off" }, relevance: { mode: "off" } });
  return new KestrelRuntime({ config, managed: { forceOff: [], forbidContentCapture: true, forbidExternalRankers: true, auditConfigChanges: true, version: 1 } });
}

function deps(rt: KestrelRuntime): CommandDeps & { events: KestrelEvent[]; delivered: Array<{ input: unknown; reply: string }> } {
  const events: KestrelEvent[] = [];
  const delivered: Array<{ payload: { sessionID: string; text: string; delivery?: unknown }; reply: string }> = [];
  return {
    runtime: rt,
    paths: configPaths(root),
    capabilities: { opencodeVersion: "2.6.7" },
    stateOf: () => ({ turnId: "turn-1", task: "", usage: new Map(), rejected: new Set(), restores: 0 }),
    emit: (event) => events.push(event),
    deliver: async (payload) => {
      delivered.push({ payload, reply: payload.text });
    },
    events,
    delivered,
  };
}

describe("OpenCode 2.6.7 command payloads", () => {
  it("reads PromptInput.Prompt.text and keeps legacy shapes working", () => {
    expect(promptText({ text: "status" })).toBe("status");
    expect(promptText({ content: "consent" })).toBe("consent");
    expect(promptText({ parts: [{ type: "text", text: "config" }] })).toBe("config");
    expect(parseKestrelCommand("/kestrel restore abc")).toEqual({ action: "restore", args: ["abc"] });
    expect(parseKestrelCommand("consent storage")).toEqual({ action: "consent", args: ["storage"] });
  });

  it("delivers via { sessionID, text, delivery }, not the legacy prompt array", async () => {
    const rt = runtime();
    const d = deps(rt);
    const input = { sessionID: "cmd-session", prompt: { text: "status" }, delivery: "queue" as const };
    await executeKestrelCommand(input, d);
    expect(d.delivered).toHaveLength(1);
    const payload = d.delivered[0]!.payload;
    expect(payload.sessionID).toBe("cmd-session");
    expect(typeof payload.text).toBe("string");
    expect(payload.delivery).toBe("queue");
    expect(payload).not.toHaveProperty("prompt");
    expect(JSON.parse(d.delivered[0]!.reply as string).modules).toHaveLength(3);
  });
});

describe("command regression: status, consent, revoke, restore, config", () => {
  it("status reports all module states and consent", async () => {
    const reply = await handleKestrelCommand({ sessionID: "s", prompt: { text: "status" } }, deps(runtime()));
    const status = JSON.parse(reply);
    expect(status.modules.map((m: { module: string }) => m.module)).toEqual(["telemetry", "decisions", "relevance"]);
    expect(status.consent).toEqual({ granted: true, originalOutput: false });
    expect(status.telemetryOnly).toBe(true);
  });

  it("consent grants telemetry without storage, and storage is a separate grant", async () => {
    const rt = runtime(false);
    const d = deps(rt);
    const first = await handleKestrelCommand({ sessionID: "s", prompt: { text: "consent" } }, d);
    expect(first).toContain("Original-output storage remains off");
    let saved = JSON.parse(readFileSync(join(root, "cfg", "kestrel.json"), "utf8"));
    expect(saved.consent).toMatchObject({ granted: true, originalOutput: false });

    const second = await handleKestrelCommand({ sessionID: "s", prompt: { text: "consent storage" } }, d);
    expect(second).toContain("original-output storage is enabled");
    saved = JSON.parse(readFileSync(join(root, "cfg", "kestrel.json"), "utf8"));
    expect(saved.consent).toMatchObject({ granted: true, originalOutput: true });
  });

  it("revoke clears both grants", async () => {
    const d = deps(runtime());
    await handleKestrelCommand({ sessionID: "s", prompt: { text: "consent storage" } }, d);
    const reply = await handleKestrelCommand({ sessionID: "s", prompt: { text: "revoke" } }, d);
    expect(reply).toContain("revoked");
    const saved = JSON.parse(readFileSync(join(root, "cfg", "kestrel.json"), "utf8"));
    expect(saved.consent).toMatchObject({ granted: false, originalOutput: false });
  });

  it("restore returns exact stored bytes and emits a restore event", async () => {
    const rt = runtime();
    const d = deps(rt);
    const ref = rt.store.put("critical original line\n", { source: "test", tool: "shell" });
    const reply = await handleKestrelCommand({ sessionID: "s", prompt: { text: `restore ${ref.sha256}` } }, d);
    expect(reply).toBe("critical original line\n");
    expect(d.events.some((e) => e.type === "relevance.restore" && e.sha256 === ref.sha256)).toBe(true);
  });

  it("config returns the effective configuration", async () => {
    const reply = await handleKestrelCommand({ sessionID: "s", prompt: { text: "config" } }, deps(runtime()));
    const config = JSON.parse(reply);
    expect(config.telemetry.mode).toBe("metadata");
    expect(config.decisions.mode).toBe("off");
    expect(config.relevance.mode).toBe("off");
    expect(config.consent.originalOutput).toBe(false);
  });
});

describe("command diagnostics", () => {
  it("reports unknown actions and missing restore arguments instead of silently defaulting", async () => {
    const d = deps(runtime());
    expect(await handleKestrelCommand({ sessionID: "s", prompt: { text: "bogus" } }, d)).toContain(`Unknown /kestrel action "bogus"`);
    expect(await handleKestrelCommand({ sessionID: "s", prompt: { text: "restore" } }, d)).toContain("Invalid or missing sha256");
    expect(COMMAND_USAGE).toContain("restore");
  });

  it("surfaces delivery failures with a diagnostic and telemetry error", async () => {
    const rt = runtime();
    const d = deps(rt);
    d.deliver = async () => {
      throw new Error("session inbox unavailable");
    };
    await expect(executeKestrelCommand({ sessionID: "s", prompt: { text: "status" } }, d)).rejects.toThrow("Kestrel could not deliver command response: session inbox unavailable");
    expect(rt.warnings.join(" ")).toContain("could not deliver");
    expect(d.events.some((e) => e.type === "error" && e.code === "command_delivery_failed")).toBe(true);
  });

  it("returns diagnostics for operational failures instead of swallowing them", async () => {
    const rt = runtime(true);
    const d = deps(rt);
    d.paths = { ...d.paths, userConfig: join(root, "missing-parent", "file.json") };
    // grantConsent creates parents, so use an unwritable existing directory path.
    mkdirSync(join(root, "cfg"), { recursive: true });
    d.paths = { ...d.paths, userConfig: join(root, "cfg", "blocked", "kestrel.json") };
    writeFileSync(join(root, "cfg", "blocked"), "not a directory");
    const reply = await handleKestrelCommand({ sessionID: "s", prompt: { text: "consent" } }, d);
    expect(reply).toContain("Kestrel consent failed:");
    expect(rt.warnings.join(" ")).toContain("consent failed");
    expect(d.events.some((e) => e.type === "error")).toBe(true);
  });
});

describe("adapter command integration", () => {
  it("passes PromptInput.Prompt.text through and sends the 2.6.7 prompt payload", async () => {
    const dir = mkdtempSync(join(root, "proj-"));
    const config = KestrelConfigSchema.parse({ consent: { granted: true }, telemetry: { mode: "metadata" }, decisions: { mode: "off" }, relevance: { mode: "off" } });
    const commands: any[] = [];
    const prompts: any[] = [];
    const hook = async () => ({ dispose: async () => {} });
    const ctx: any = {
      app: { name: "opencode", version: "2.6.7", channel: "test" },
      location: { directory: dir },
      options: config,
      session: { hook, prompt: async (payload: any) => { prompts.push(payload); } },
      tool: { hook },
      command: { transform: async (fn: any) => { fn({ add: (d: any) => commands.push(d) }); return { dispose: async () => {} }; } },
      event: { subscribe: async function* () { return; } },
      permission: { hook: async () => { throw new Error("no permission hook"); } },
      storage: { get: async () => undefined, set: async () => undefined },
    };
    const dispose = await (plugin as any).setup(ctx);
    await commands[0].execute({ sessionID: "native-session", prompt: { text: "config" }, delivery: "queue" });
    await commands[0].execute({ sessionID: "native-session", prompt: { text: "status" }, delivery: "queue" });
    await dispose?.();

    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toMatchObject({ sessionID: "native-session", delivery: "queue" });
    expect(prompts[0]).not.toHaveProperty("prompt");
    expect(typeof prompts[0].text).toBe("string");
    expect(JSON.parse(prompts[0].text).telemetry.mode).toBe("metadata");
    expect(JSON.parse(prompts[1].text).modules).toHaveLength(3);
  });
});
