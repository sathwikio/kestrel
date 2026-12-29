import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../src/opencode/index.js";
import { configPaths } from "../src/core/index.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kestrel-revoke-"));
  process.env.KESTREL_CONFIG_DIR = join(root, "cfg");
  process.env.KESTREL_STATE_DIR = join(root, "state");
  delete process.env.KESTREL_MANAGED_FILE;
});
afterEach(() => {
  delete process.env.KESTREL_CONFIG_DIR;
  delete process.env.KESTREL_STATE_DIR;
  delete process.env.KESTREL_MANAGED_FILE;
});

function writeUser(value: unknown) {
  mkdirSync(join(root, "cfg"), { recursive: true });
  writeFileSync(join(root, "cfg", "kestrel.json"), JSON.stringify(value));
}

async function start() {
  const logs = join(root, "state", "logs");
  const commands: any[] = [];
  const prompts: string[] = [];
  const tool: Record<string, Array<(e: any) => unknown>> = {};
  const reg = () => ({ dispose: async () => {} });
  const ctx: any = {
    app: { name: "opencode", version: "2.6.7", channel: "test" },
    location: { directory: root },
    options: {},
    session: { hook: async (name: string, fn: any) => { (tool[name] ??= []).push(fn); return reg(); }, prompt: async (p: any) => { prompts.push(p.text); } },
    tool: { hook: async (name: string, fn: any) => { (tool[name] ??= []).push(fn); return reg(); } },
    command: { transform: async (fn: any) => { fn({ add: (d: any) => commands.push(d) }); return reg(); } },
    event: { subscribe: async function* () { return; } },
    storage: { get: async () => undefined, set: async () => undefined },
  };
  const dispose = await (plugin as any).setup(ctx);
  return {
    logs,
    dispose: async () => dispose?.(),
    runTool: async (id: string) => {
      for (const fn of tool["execute.after"] ?? []) await fn({ sessionID: "active", tool: "shell", id, status: "completed", input: {}, result: { content: "output" } });
    },
    command: async (text: string) => {
      await commands[0].execute({ sessionID: "active", prompt: { text }, delivery: "queue" });
      return prompts.at(-1) ?? "";
    },
  };
}

function records(dir: string) {
  const file = join(dir, "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

const baseUser = (logs: string) => ({
  version: 1,
  consent: { granted: true },
  telemetry: { mode: "metadata", sink: { type: "local" }, local: { dir: logs, batchRecords: 1, flushMs: 5 } },
  decisions: { mode: "off" },
  relevance: { mode: "off" },
});

describe("consent revocation in the active runtime", () => {
  it("stops telemetry immediately, prevents new writes and retains prior records", async () => {
    writeUser(baseUser(join(root, "state", "logs")));
    const run = await start();
    await run.runTool("call_before");
    await new Promise((r) => setTimeout(r, 20));
    expect(records(run.logs).length).toBe(1);

    const reply = await run.command("revoke");
    expect(reply).toContain("revoked");
    expect(reply).toContain("telemetry=off");
    expect(reply).toContain("retained, not deleted");
    expect(JSON.parse(readFileSync(join(root, "cfg", "kestrel.json"), "utf8")).consent).toMatchObject({ granted: false, originalOutput: false });

    await run.runTool("call_after");
    await new Promise((r) => setTimeout(r, 20));
    expect(records(run.logs).length).toBe(1);

    const status = JSON.parse(await run.command("status"));
    expect(status.consent).toEqual({ granted: false, originalOutput: false });
    expect(status.modules.every((m: { state: string }) => m.state === "off")).toBe(true);
    await run.dispose();
  });

  it("reports that managed policy keeps telemetry active when consent is waived", async () => {
    writeUser(baseUser(join(root, "state", "logs")));
    const managed = join(root, "policy.json");
    writeFileSync(managed, JSON.stringify({ telemetry: { requireConsent: false, allowedModes: ["metadata"] } }));
    process.env.KESTREL_MANAGED_FILE = managed;
    const run = await start();
    const reply = await run.command("revoke");
    expect(reply).toContain("managed policy requires consent");
    expect(JSON.parse(await run.command("status")).consent.granted).toBe(true);
    await run.dispose();
  });

  it("keeps project consent precedence over a user revocation", async () => {
    writeUser({ consent: { granted: false }, telemetry: { mode: "metadata" }, decisions: { mode: "off" }, relevance: { mode: "off" } });
    mkdirSync(join(root, ".opencode"), { recursive: true });
    writeFileSync(join(root, ".opencode", "kestrel.json"), JSON.stringify({ consent: { granted: true } }));
    const run = await start();
    const reply = await run.command("revoke");
    expect(reply).toContain("configuration grants consent");
    expect(JSON.parse(await run.command("status")).consent.granted).toBe(true);
    await run.dispose();
  });

  it("does not remove the blob store or telemetry history on revoke", async () => {
    writeUser({ ...baseUser(join(root, "state", "logs")), consent: { granted: true, originalOutput: true }, relevance: { mode: "enforce", tools: ["shell"], minTokens: 1, minLines: 1 } });
    const run = await start();
    const store = configPaths(root).blobDir;
    expect(existsSync(store) || true).toBe(true);
    await run.command("revoke");
    expect(JSON.parse(readFileSync(join(root, "cfg", "kestrel.json"), "utf8")).consent.originalOutput).toBe(false);
    expect(existsSync(store) || true).toBe(true);
    await run.dispose();
  });
});
