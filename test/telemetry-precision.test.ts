import { describe, expect, it } from "vitest";
import { aggregateUsage, toRecord, usageDelta } from "../src/core/index.js";
import type { KestrelEvent, Usage } from "../src/core/types.js";

const id = "00000000-0000-4000-8000-000000000000";
const end = (extra: Partial<Extract<KestrelEvent, { type: "turn.end" }>>): KestrelEvent => ({ type: "turn.end", sessionId: "s", turnId: "turn-1", at: 1, ...extra });

describe("telemetry cost and usage precision", () => {
  it("preserves sub-cent provider costs exactly", () => {
    const r = toRecord(end({ costUsd: 0.000123456789, usage: { inputTokens: 1, outputTokens: 1 } }), id);
    expect(r.attributes["kestrel.cost.usd"]).toBe(0.000123456789);
  });

  it("distinguishes missing cost and usage from a reported zero", () => {
    const missing = toRecord(end({}), id).attributes;
    expect(missing).not.toHaveProperty("kestrel.cost.usd");
    expect(missing).not.toHaveProperty("gen_ai.usage.input_tokens");

    const zero = toRecord(end({ costUsd: 0, usage: { inputTokens: 0, outputTokens: 0 } }), id).attributes;
    expect(zero["kestrel.cost.usd"]).toBe(0);
    expect(zero["gen_ai.usage.input_tokens"]).toBe(0);
    expect(zero["gen_ai.usage.cached_tokens"]).toBeUndefined();
  });

  it("marks usage as cumulative and aggregates snapshots without double counting", () => {
    const record = toRecord(end({ usage: { inputTokens: 5, outputTokens: 2 } }), id);
    expect(record.attributes["kestrel.usage.scope"]).toBe("session_cumulative");

    const snapshots: Array<{ sessionId: string; usage: Usage }> = [
      { sessionId: "a", usage: { inputTokens: 10, outputTokens: 4 } },
      { sessionId: "a", usage: { inputTokens: 25, outputTokens: 9, cachedTokens: 3 } },
      { sessionId: "b", usage: { inputTokens: 7, outputTokens: 1 } },
    ];
    const totals = aggregateUsage(snapshots);
    expect(totals.get("a")).toEqual({ inputTokens: 25, outputTokens: 9, cachedTokens: 3, reasoningTokens: undefined });
    expect(totals.get("b")?.inputTokens).toBe(7);
    expect(usageDelta(snapshots[0]!.usage, snapshots[1]!.usage)).toMatchObject({ inputTokens: 15, outputTokens: 5 });
  });
});
