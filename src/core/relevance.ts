import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LineRanker } from "./types.js";
import { clamp, estimateTokens, sha256 } from "./util.js";
import type { RelevanceConfig } from "./config.js";

export const MARKER = /\[\.\.\. \d+ lines elided by kestrel \(sha256:[0-9a-f]{8,}/;
export const isCompressed = (text: string): boolean => MARKER.test(text);

export interface BlobMeta {
  sha256: string;
  bytes: number;
  tokens: number;
  source: string;
  createdAt: number;
  tool: string;
}

export class ProvenanceStore {
  constructor(readonly dir: string) {}

  #ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  put(text: string, meta: Omit<BlobMeta, "sha256" | "bytes" | "tokens" | "createdAt">): BlobMeta {
    const ref: BlobMeta = { ...meta, sha256: sha256(text), bytes: Buffer.byteLength(text), tokens: estimateTokens(text), createdAt: Date.now() };
    this.#ensureDir();
    const file = this.pathFor(ref.sha256);
    if (!existsSync(file)) {
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, file);
    }
    const metaFile = `${file}.json`;
    if (!existsSync(metaFile)) writeFileSync(metaFile, `${JSON.stringify(ref)}\n`, { mode: 0o600 });
    return ref;
  }

  pathFor(sha: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error("invalid sha256");
    return join(this.dir, `${sha}.txt`);
  }

  get(sha: string): string | undefined {
    const file = this.pathFor(sha);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  }

  has(sha: string): boolean {
    return existsSync(this.pathFor(sha));
  }

  prune(retentionHours: number, now = Date.now()): number {
    if (!existsSync(this.dir)) return 0;
    let removed = 0;
    const cutoff = now - retentionHours * 3600_000;
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".txt")) continue;
      const file = join(this.dir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) {
          unlinkSync(file);
          const meta = `${file}.json`;
          if (existsSync(meta)) unlinkSync(meta);
          removed++;
        }
      } catch {
        /* ignore */
      }
    }
    return removed;
  }
}

export interface PackResult {
  text: string;
  keptLines: number;
  keptIndices: number[];
  keepBudget: number;
}

export function packLines(opts: {
  lines: readonly string[];
  scores: readonly number[];
  targetRatio: number;
  maxRatio: number;
  minKeep: number;
  neighbour: number;
  headTailGuard: number;
}): PackResult {
  const n = opts.lines.length;
  if (n === 0) return { text: "", keptLines: 0, keptIndices: [], keepBudget: 0 };
  const budget = clamp(Math.round(n * opts.targetRatio), Math.min(opts.minKeep, n), Math.floor(n * opts.maxRatio));
  const keep = new Set<number>();
  const guard = Math.min(opts.headTailGuard, Math.floor(budget / 4));
  for (let i = 0; i < guard && i < n; i++) keep.add(i);
  for (let i = Math.max(0, n - guard); i < n; i++) keep.add(i);
  const order = opts.lines.map((_, i) => i).sort((a, b) => (opts.scores[b] ?? 0) - (opts.scores[a] ?? 0) || a - b);
  for (const index of order) {
    if (keep.size >= budget) break;
    keep.add(index);
    for (let d = 1; d <= opts.neighbour && keep.size < budget; d++) {
      if (index - d >= 0) keep.add(index - d);
      if (index + d < n && keep.size < budget) keep.add(index + d);
    }
  }
  // Fill any remaining budget in document order, so small budgets do not produce holes.
  for (let i = 0; i < n && keep.size < budget; i++) keep.add(i);

  const keptIndices = [...keep].sort((a, b) => a - b);
  const parts: string[] = [];
  let cursor = 0;
  for (const index of keptIndices) {
    if (index > cursor) parts.push(elision(cursor, index, opts.lines.slice(cursor, index).join("\n").length));
    parts.push(opts.lines[index]!);
    cursor = index + 1;
  }
  if (cursor < n) parts.push(elision(cursor, n, opts.lines.slice(cursor).join("\n").length));
  return { text: parts.join("\n"), keptLines: keptIndices.length, keptIndices, keepBudget: budget };
}

function elision(from: number, to: number, chars: number): string {
  const lines = to - from;
  const tokens = Math.max(1, Math.ceil(chars / 4));
  return `[... ${lines} lines elided by kestrel (sha256:pending, ~${tokens} tokens saved; offset=${from} limit=${lines})]`;
}

export function buildMarker(input: { sha: string; elidedLines: number; tokensSaved: number; blobPath?: string; sourcePath?: string; offset?: number; limit?: number }): string {
  const loc = input.blobPath ? ` Original: ${input.blobPath}` : input.sourcePath ? ` Original: ${input.sourcePath}` : "";
  const reread = input.blobPath
    ? ` Re-read with: read "${input.blobPath}"`
    : input.sourcePath
      ? ` Re-read with: read "${input.sourcePath}" offset=${input.offset ?? 1} limit=${input.limit ?? input.elidedLines}`
      : "";
  return `[... ${input.elidedLines} lines elided by kestrel (sha256:${input.sha.slice(0, 12)}…, ${input.tokensSaved.toLocaleString("en-US")} tokens saved).${loc}${reread}]`;
}

export interface GateInput {
  tool: string;
  text: string;
  config: RelevanceConfig;
}
export interface GateResult {
  eligible: boolean;
  reason: string;
  lines: string[];
}

export function gate(input: GateInput): GateResult {
  const lines = input.text.split("\n");
  if (!input.config.tools.includes(input.tool)) return { eligible: false, reason: "tool_not_enabled", lines };
  if (isCompressed(input.text)) return { eligible: false, reason: "already_compressed", lines };
  if (lines.length < input.config.minLines) return { eligible: false, reason: "too_few_lines", lines };
  if (estimateTokens(input.text) < input.config.minTokens) return { eligible: false, reason: "too_few_tokens", lines };
  if (lines.length > input.config.maxInputLines) return { eligible: false, reason: "input_cap_head_tail_fallback", lines };
  const head = lines.slice(0, 40).join("\n");
  if (/^(?:Traceback \(most recent call last\)|.*\b(?:Error|Exception|FAILED)\b:)/m.test(head) && lines.length < 20) {
    return { eligible: false, reason: "error_output_guard", lines };
  }
  const diffish = lines.filter((l) => /^(?:\+|-|@@|diff --git|index )/.test(l)).length;
  if (diffish > lines.length * 0.3 && lines.length < 200) return { eligible: false, reason: "diff_guard", lines };
  if (/^\s*(\$ |PS )?\S*\s*>/.test(lines[0] ?? "") && lines.length < 20) return { eligible: false, reason: "short_shell_guard", lines };
  return { eligible: true, reason: "eligible", lines };
}

export interface RankOutcome {
  scores: readonly number[];
  ranker: string;
  cacheHit: boolean;
  fallback: boolean;
  error?: string;
}

export class RankerCascade {
  readonly #rankers = new Map<string, LineRanker>();
  readonly #cache = new Map<string, { scores: readonly number[]; at: number }>();
  readonly #failures = new Map<string, { count: number; openedAt?: number }>();
  readonly cacheTtlMs: number;
  readonly circuitAfter: number;
  readonly circuitCooldownMs: number;

  constructor(private readonly maxCacheEntries = 256, opts: { cacheTtlMs?: number; circuitAfter?: number; circuitCooldownMs?: number } = {}) {
    this.cacheTtlMs = opts.cacheTtlMs ?? 5 * 60_000;
    this.circuitAfter = opts.circuitAfter ?? 3;
    this.circuitCooldownMs = opts.circuitCooldownMs ?? 60_000;
  }

  register(ranker: LineRanker): void {
    this.#rankers.set(ranker.id, ranker);
  }

  get(id: string): LineRanker | undefined {
    return this.#rankers.get(id);
  }

  circuitOpen(id: string, now = Date.now()): boolean {
    const f = this.#failures.get(id);
    return !!f?.openedAt && now - f.openedAt < this.circuitCooldownMs;
  }

  async rank(req: {
    rankerId: string;
    task: string;
    source: string;
    items: readonly string[];
    questions: readonly string[];
    timeoutMs: number;
    now?: number;
  }): Promise<RankOutcome> {
    const at = req.now ?? Date.now();
    const key = sha256(`${req.rankerId}\u0000${req.task}\u0000${req.source}\u0000${req.items.join("\u0001")}`);
    const hit = this.#cache.get(key);
    if (hit && at - hit.at < this.cacheTtlMs) return { scores: hit.scores, ranker: req.rankerId, cacheHit: true, fallback: false };
    const ranker = this.#rankers.get(req.rankerId);
    if (!ranker) return { scores: [], ranker: req.rankerId, cacheHit: false, fallback: true, error: "ranker_missing" };
    if (this.circuitOpen(req.rankerId, at)) return { scores: [], ranker: req.rankerId, cacheHit: false, fallback: true, error: "circuit_open" };

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("ranker_timeout"));
        }, req.timeoutMs);
      });
      const scores = await Promise.race([
        ranker.score({ task: req.task, source: req.source, items: req.items, questions: req.questions, signal: controller.signal }),
        timeout,
      ]);
      if (scores.length !== req.items.length || scores.some((s) => !Number.isFinite(s) || s < 0 || s > 1)) {
        throw new Error("ranker_invalid_scores");
      }
      this.#failures.delete(req.rankerId);
      this.#cache.set(key, { scores, at });
      while (this.#cache.size > this.maxCacheEntries) this.#cache.delete(this.#cache.keys().next().value!);
      return { scores, ranker: req.rankerId, cacheHit: false, fallback: false };
    } catch (error) {
      const f = this.#failures.get(req.rankerId) ?? { count: 0 };
      f.count++;
      if (f.count >= this.circuitAfter) f.openedAt = at;
      this.#failures.set(req.rankerId, f);
      return { scores: [], ranker: req.rankerId, cacheHit: false, fallback: true, error: (error as Error).message };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export interface RelevanceOutcome {
  changed: boolean;
  reason: string;
  text?: string;
  sha256?: string;
  blobPath?: string;
  originalTokens: number;
  keptTokens: number;
  ratio: number;
  ranker: string;
  fallback: boolean;
  cacheHit: boolean;
  elapsedMs: number;
  shadow: boolean;
}

export class RelevanceEngine {
  readonly cascade: RankerCascade;
  allowStorage: boolean;
  constructor(
    readonly config: RelevanceConfig,
    readonly store: ProvenanceStore,
    rankers: LineRanker[] = [],
    public mode: "off" | "shadow" | "enforce" = config.mode,
    opts: { allowStorage?: boolean } = {},
  ) {
    this.cascade = new RankerCascade(config.maxCacheEntries);
    this.allowStorage = opts.allowStorage ?? false;
    for (const ranker of rankers) this.cascade.register(ranker);
  }

  /** Stop all processing and forbid new original-output writes. */
  forceOff(): void {
    this.mode = "off";
    this.allowStorage = false;
  }

  async process(input: { tool: string; text: string; task: string; source: string; sourcePath?: string }): Promise<RelevanceOutcome> {
    const start = Date.now();
    const originalTokens = estimateTokens(input.text);
    const base = { originalTokens, keptTokens: originalTokens, ratio: 1, ranker: this.config.ranker, fallback: false, cacheHit: false, elapsedMs: 0, shadow: this.mode === "shadow" };
    if (this.mode === "off") return { ...base, changed: false, reason: "mode_off" };
    const gated = gate({ tool: input.tool, text: input.text, config: this.config });
    if (!gated.eligible) return { ...base, changed: false, reason: gated.reason };
    if (gated.lines.length > this.config.maxInputLines) return { ...base, changed: false, reason: "input_cap" };

    const questions = deriveQuestions(input.task);
    const ranked = await this.cascade.rank({
      rankerId: this.config.ranker,
      task: input.task,
      source: input.source,
      items: gated.lines,
      questions,
      timeoutMs: this.config.timeoutMs,
    });
    if (ranked.fallback) return { ...base, changed: false, reason: "ranker_fallback", fallback: true, cacheHit: ranked.cacheHit, elapsedMs: Date.now() - start };

    const packed = packLines({
      lines: gated.lines,
      scores: ranked.scores,
      targetRatio: this.config.targetRatio,
      maxRatio: this.config.maxRatio,
      minKeep: this.config.minKeepLines,
      neighbour: this.config.neighbour,
      headTailGuard: this.config.headTailGuard,
    });

    const previewTokens = estimateTokens(packed.text);
    // Shadow is measurement only: never write the original, never return text.
    if (this.mode === "shadow") {
      if (previewTokens >= originalTokens) return { ...base, changed: false, reason: "no_expansion_guard", elapsedMs: Date.now() - start };
      return {
        changed: false, reason: "shadow_counterfactual", originalTokens, keptTokens: previewTokens, ratio: previewTokens / originalTokens,
        ranker: ranked.ranker, fallback: false, cacheHit: ranked.cacheHit, elapsedMs: Date.now() - start, shadow: true,
      };
    }
    // Enforce must be able to restore every elided line. Without explicit storage consent, fail open.
    if (!this.allowStorage) {
      return { ...base, changed: false, reason: "storage_consent_required", keptTokens: previewTokens, ratio: previewTokens / originalTokens, fallback: true, cacheHit: ranked.cacheHit, elapsedMs: Date.now() - start };
    }
    let ref;
    try {
      ref = this.store.put(input.text, { source: input.source, tool: input.tool });
    } catch {
      return { ...base, changed: false, reason: "storage_error", fallback: true, cacheHit: ranked.cacheHit, elapsedMs: Date.now() - start };
    }
    const text = packed.text
      .split("\n")
      .map((line) => {
        const m = line.match(/^\[\.\.\. (\d+) lines elided by kestrel \(sha256:pending, ~(\d+) tokens saved; offset=(\d+) limit=(\d+)\)\]$/);
        if (!m) return line;
        return buildMarker({
          sha: ref.sha256,
          elidedLines: Number(m[1]),
          tokensSaved: Number(m[2]),
          blobPath: input.sourcePath ? undefined : this.store.pathFor(ref.sha256),
          sourcePath: input.sourcePath,
          offset: Number(m[3]) + 1,
          limit: Number(m[4]),
        });
      })
      .join("\n");
    const keptTokens = estimateTokens(text);
    if (keptTokens >= originalTokens) return { ...base, changed: false, reason: "no_expansion_guard", elapsedMs: Date.now() - start };
    return {
      changed: true,
      reason: "compressed",
      text,
      sha256: ref.sha256,
      blobPath: this.store.pathFor(ref.sha256),
      originalTokens,
      keptTokens,
      ratio: keptTokens / originalTokens,
      ranker: ranked.ranker,
      fallback: false,
      cacheHit: ranked.cacheHit,
      elapsedMs: Date.now() - start,
      shadow: false,
    };
  }
}

export function deriveQuestions(task: string): string[] {
  const clean = task.replace(/\s+/g, " ").trim();
  if (!clean) return ["relevant output"];
  const questions = [clean.slice(0, 500)];
  if (/\b(error|fail|bug|fix|crash|exception)\b/i.test(clean)) questions.push("error message, stack trace, failing assertion, root cause");
  if (/\b(test|spec|assert)\b/i.test(clean)) questions.push("test names, pass/fail counts, assertion failures");
  if (/\b(file|path|find|grep|search|where)\b/i.test(clean)) questions.push("file names, paths, matching lines, definitions");
  return questions.slice(0, 4);
}
