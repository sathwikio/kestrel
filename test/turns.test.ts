import { describe, expect, it } from "vitest";
import { SessionRegistry } from "../src/opencode/runtime.js";
import { toRecord } from "../src/core/index.js";
import type { KestrelEvent } from "../src/core/types.js";

describe("turn tracking and event correlation", () => {
  it("advances turns and gives resume-safe identifiers", () => {
    const r = new SessionRegistry();
    const first = r.beginTurn("s", "event-a");
    const second = r.beginTurn("s", "event-b");
    expect(first).toMatch(/^turn-[0-9a-f]{12}$/);
    expect(second).not.toBe(first);
    expect(r.beginTurn("s", "event-a")).toBe(first);
  });

  it("correlates a tool call and its result with the turn that started it", () => {
    const r = new SessionRegistry();
    const first = r.beginTurn("s", "event-1");
    const callTurn = r.recordCall("s", "call-1");
    expect(callTurn).toBe(first);
    const second = r.beginTurn("s", "event-2");
    expect(second).not.toBe(first);
    expect(r.turnForCall("s", "call-1")).toBe(first);
    expect(r.turnForCall("s", "call-2")).toBe(second);
  });

  it("keeps concurrent sessions and subagent sessions independent", () => {
    const r = new SessionRegistry();
    const a = r.beginTurn("parent", "pa");
    const b = r.beginTurn("parent", "pb");
    const child = r.beginTurn("child", "ca");
    expect(new Set([a, b, child]).size).toBe(3);
    expect(r.turnForCall("child", "unknown")).toBe(child);
  });

  it("ends each turn once and never sums cumulative usage snapshots", () => {
    const r = new SessionRegistry();
    r.beginTurn("s", "e1");
    r.recordUsage("s", { inputTokens: 10, outputTokens: 2 }, 0.000123);
    r.recordUsage("s", { inputTokens: 15, outputTokens: 3 }, 0.000456);
    const end = r.endTurn("s");
    expect(end).toMatchObject({ duplicate: false, usage: { inputTokens: 15, outputTokens: 3 }, costUsd: 0.000456 });
    expect(r.endTurn("s").duplicate).toBe(true);
  });

  it("resumes numbering after a completed turn without reusing the prior identifier", () => {
    const r = new SessionRegistry();
    const first = r.beginTurn("s", "a");
    r.endTurn("s");
    const resumed = r.beginTurn("s", "b");
    expect(resumed).not.toBe(first);
    expect(r.endTurn("s").duplicate).toBe(false);
  });
});

describe("turn identifiers in telemetry records", () => {
  it("tags every turn-scoped record with the same turn id", () => {
    const id = "00000000-0000-4000-8000-000000000000";
    const events: KestrelEvent[] = [
      { type: "model.request", sessionId: "s", turnId: "turn-abc", model: { providerID: "p", modelID: "m" }, kind: "primary", tools: 1, tokensEstimated: 1, at: 1 },
      { type: "tool.call", sessionId: "s", turnId: "turn-abc", callId: "c", tool: "shell", inputRef: { sha256: "a".repeat(64), bytes: 1 }, at: 1 },
      { type: "tool.result", sessionId: "s", turnId: "turn-abc", callId: "c", tool: "shell", status: "ok", resultRef: { sha256: "b".repeat(64), bytes: 1 }, originalTokens: 1, at: 1 },
      { type: "turn.end", sessionId: "s", turnId: "turn-abc", usage: { inputTokens: 1 }, at: 1 },
    ];
    for (const event of events) {
      const record = toRecord(event, id);
      expect(record.attributes["kestrel.turn.id"]).toBe("turn-abc");
      expect(JSON.stringify(record)).not.toContain("sessionId");
    }
  });
});
