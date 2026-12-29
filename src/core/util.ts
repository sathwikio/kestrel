import { createHash, randomUUID } from "node:crypto";

export const now = (): number => Date.now();

export function sha256(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Cheap, deterministic estimate used for budgets. Never sent to a model. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function installationId(existing?: string): string {
  return existing && /^[0-9a-f-]{36}$/i.test(existing) ? existing : randomUUID();
}

export function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);
  for (const key of Object.keys(value as object)) {
    deepFreeze((value as Record<string, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

export function clonePlain<T>(value: T): T {
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      /* fall through */
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Guard a hot-path function: failures never escape into the harness. */
export async function safeAsync<T>(fn: () => Promise<T>|T, onError?: (error: unknown) => void): Promise<T | undefined> {
  try {
    return await fn();
  } catch (error) {
    onError?.(error);
    return undefined;
  }
}

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

export function firstLines(text: string, count: number): string {
  return text.split("\n").slice(0, count).join("\n");
}

export function lastLines(text: string, count: number): string {
  const lines = text.split("\n");
  return lines.slice(Math.max(0, lines.length - count)).join("\n");
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export function errorCode(error: unknown): string {
  if (error instanceof Error) return error.name || "Error";
  return typeof error === "string" ? error.slice(0, 80) : "UnknownError";
}

export function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export class FixedClock {
  constructor(private value = Date.now()) {}
  now(): number {
    return this.value;
  }
  advance(ms: number): number {
    this.value += ms;
    return this.value;
  }
}
