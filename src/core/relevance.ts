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

export function normalizeLines(text: string): string[] {
  if (text === "") return [];
  const lines = String(text).split("\n");
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function gate(input: GateInput): GateResult {
  const lines = normalizeLines(input.text);
  const normalizedText = lines.join("\n");
  if (!input.config.tools.includes(input.tool)) return { eligible: false, reason: "tool_not_enabled", lines };
  if (isCompressed(input.text)) return { eligible: false, reason: "already_compressed", lines };
  if (lines.length < input.config.minLines) return { eligible: false, reason: "too_few_lines", lines };
  if (estimateTokens(normalizedText) < input.config.minTokens) return { eligible: false, reason: "too_few_tokens", lines };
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

const STRUCTURAL_LINE_RE = /^(?:\s*(?:import|export|function|class|def|return|assert)\b|diff --git|index [0-9a-f]{7,}|@@|\+\+\+|---|Traceback|File "|(?:\s+)?(?:File "|at\s+\S)|Error:|Exception:|AssertionError|FAILED|not ok|panic:|fatal:|\s*(?:ERROR|FATAL|CRITICAL|WARN(?:ING)?)\b)/i;
const COMMAND_STATUS_LINE_RE = /^(?:exit[ _]?(?:code|status)\s*[:=]|stdout\s*:|stderr\s*:)/i;

/** Lines that must survive deterministic packing regardless of ranker score. */
export function protectedLineIndices(lines: readonly string[], headTailGuard = 5): number[] {
  const keep = new Set<number>();
  const n = lines.length;
  for (let i = 0; i < Math.min(headTailGuard, n); i++) keep.add(i);
  for (let i = Math.max(0, n - headTailGuard); i < n; i++) keep.add(i);
  for (let i = 0; i < n; i++) {
    if (COMMAND_STATUS_LINE_RE.test(lines[i]!) || STRUCTURAL_LINE_RE.test(lines[i]!)) keep.add(i);
  }
  return [...keep].sort((a, b) => a - b);
}

export interface TokenPackResult extends PackResult {
  protectedIndices: number[];
  tokenBudget: number;
  protectedBudgetExceeded: boolean;
}

function renderPackedLines(lines: readonly string[], keptIndices: readonly number[]): string {
  if (lines.length === 0 || keptIndices.length === 0) return "";
  const parts: string[] = [];
  let cursor = 0;
  for (const index of keptIndices) {
    if (index > cursor) parts.push(elision(cursor, index, lines.slice(cursor, index).join("\n").length));
    parts.push(lines[index]!);
    cursor = index + 1;
  }
  if (cursor < lines.length) parts.push(elision(cursor, lines.length, lines.slice(cursor).join("\n").length));
  return parts.join("\n");
}

function charsToTokens(chars: number): number {
  return chars === 0 ? 0 : Math.max(1, Math.ceil(chars / 4));
}

function gapChars(prefix: readonly number[], from: number, to: number): number {
  if (to <= from) return 0;
  return prefix[to]! - prefix[from]! + Math.max(0, to - from - 1);
}

function gapMarkerLength(prefix: readonly number[], from: number, to: number): number {
  if (to <= from) return 0;
  return elision(from, to, gapChars(prefix, from, to)).length;
}

function renderedChars(prefix: readonly number[], keptIndices: readonly number[], n: number): number {
  if (keptIndices.length === 0) return 0;
  let chars = 0;
  let parts = 0;
  let cursor = 0;
  for (const index of keptIndices) {
    if (index > cursor) { chars += gapMarkerLength(prefix, cursor, index); parts++; }
    chars += prefix[index + 1]! - prefix[index]!;
    parts++;
    cursor = index + 1;
  }
  if (cursor < n) { chars += gapMarkerLength(prefix, cursor, n); parts++; }
  if (parts > 1) chars += parts - 1;
  return chars;
}

function neighbourAdjustedScores(scores: readonly number[], neighbour: number, n: number): number[] {
  const base = Array.from({ length: n }, (_, i) => (Number.isFinite(scores[i]) ? scores[i]! : 0));
  if (neighbour <= 0) return base;
  return base.map((score, i) => {
    let bestNeighbour = 0;
    for (let d = 1; d <= neighbour; d++) {
      if (i - d >= 0) bestNeighbour = Math.max(bestNeighbour, base[i - d]!);
      if (i + d < n) bestNeighbour = Math.max(bestNeighbour, base[i + d]!);
    }
    return score + 0.25 * bestNeighbour;
  });
}

class FenwickSet {
  readonly #tree: Int32Array;
  constructor(readonly size: number) { this.#tree = new Int32Array(size + 1); }
  add(index: number, delta: number): void {
    for (let i = index + 1; i <= this.size; i += i & -i) this.#tree[i]! += delta;
  }
  /** Number of selected indices strictly less than `index`. */
  sum(index: number): number {
    let total = 0;
    for (let i = index; i > 0; i -= i & -i) total += this.#tree[i]!;
    return total;
  }
  /** Zero-based index of the k-th selected element (k is 1-based). */
  kth(k: number): number {
    let idx = 0;
    let step = 1;
    while ((step << 1) <= this.size) step <<= 1;
    for (; step > 0; step >>= 1) {
      const next = idx + step;
      if (next <= this.size && this.#tree[next]! < k) {
        idx = next;
        k -= this.#tree[next]!;
      }
    }
    return idx;
  }
}

/**
 * Shadow-only deterministic token-budget packer.
 * Budgets are measured on the rendered proposal, including newline separators
 * and pending elision markers. Protected lines are always included. Selection
 * is greedy by effective score (with optional neighbour preference), checking
 * the exact rendered token cost of every addition. `minKeep` raises the cap up
 * to `maxRatio` when needed, mirroring legacy minimum-line intent.
 */
export function packLinesByTokenBudget(opts: {
  lines: readonly string[];
  scores: readonly number[];
  targetRatio: number;
  maxRatio: number;
  minKeep: number;
  neighbour: number;
  headTailGuard: number;
}): TokenPackResult {
  const lines = opts.lines.length === 0 ? [] : normalizeLines(opts.lines.join("\n"));
  const n = lines.length;
  if (n === 0) return { text: "", keptLines: 0, keptIndices: [], keepBudget: 0, protectedIndices: [], tokenBudget: 0, protectedBudgetExceeded: false };

  const originalTokens = estimateTokens(lines.join("\n"));
  const protectedIndices = protectedLineIndices(lines, opts.headTailGuard);
  const protectedSet = new Set(protectedIndices);
  const protectedText = renderPackedLines(lines, protectedIndices);
  const protectedTokens = estimateTokens(protectedText);
  const maxRatioBudget = Math.floor(originalTokens * opts.maxRatio);
  const targetBudget = Math.floor(originalTokens * opts.targetRatio);
  const protectedBudgetExceeded = protectedTokens > maxRatioBudget;
  if (protectedBudgetExceeded) {
    return {
      text: protectedText,
      keptLines: protectedIndices.length,
      keptIndices: protectedIndices,
      keepBudget: protectedIndices.length,
      protectedIndices,
      tokenBudget: maxRatioBudget,
      protectedBudgetExceeded: true,
    };
  }

  let tokenBudget = clamp(targetBudget, protectedTokens, Math.max(protectedTokens, maxRatioBudget));
  const lineLengths = lines.map((line) => line.length);
  const prefix = new Array<number>(n + 1).fill(0);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i]! + lineLengths[i]!;
  const scores = neighbourAdjustedScores(opts.scores, opts.neighbour, n);
  const candidates = lines
    .map((_, i) => i)
    .filter((i) => !protectedSet.has(i))
    .sort((a, b) => (scores[b] ?? 0) - (scores[a] ?? 0) || a - b);
  const selected = new Uint8Array(n);
  const fenwick = new FenwickSet(n);
  for (const index of protectedIndices) {
    selected[index] = 1;
    fenwick.add(index, 1);
  }
  let selectedCount = protectedIndices.length;
  let currentChars = renderedChars(prefix, protectedIndices, n);

  const trialChars = (index: number): number => {
    const lineChars = lineLengths[index]!;
    const totalSelected = fenwick.sum(n);
    if (totalSelected === 0) {
      let chars = lineChars;
      let parts = 1;
      if (index > 0) { chars += gapMarkerLength(prefix, 0, index); parts++; }
      if (index + 1 < n) { chars += gapMarkerLength(prefix, index + 1, n); parts++; }
      if (parts > 1) chars += parts - 1;
      return chars;
    }
    const before = fenwick.sum(index);
    const prev = before > 0 ? fenwick.kth(before) : -1;
    const next = before < totalSelected ? fenwick.kth(before + 1) : n;
    const oldGap = next > prev + 1;
    const oldMarker = oldGap ? gapMarkerLength(prefix, prev + 1, next) : 0;
    const leftGap = index > prev + 1;
    const rightGap = next > index + 1;
    const leftMarker = leftGap ? gapMarkerLength(prefix, prev + 1, index) : 0;
    const rightMarker = rightGap ? gapMarkerLength(prefix, index + 1, next) : 0;
    const partsDelta = 1 + (leftGap ? 1 : 0) + (rightGap ? 1 : 0) - (oldGap ? 1 : 0);
    return currentChars + lineChars + leftMarker + rightMarker - oldMarker + partsDelta;
  };

  const addIfFits = (index: number, budget: number): boolean => {
    const chars = trialChars(index);
    if (charsToTokens(chars) > budget) return false;
    selected[index] = 1;
    fenwick.add(index, 1);
    selectedCount++;
    currentChars = chars;
    return true;
  };

  for (const index of candidates) addIfFits(index, tokenBudget);

  const minKeep = Math.min(opts.minKeep, n);
  if (selectedCount < minKeep) {
    for (const index of candidates) {
      if (selectedCount >= minKeep) break;
      if (selected[index]) continue;
      if (addIfFits(index, maxRatioBudget)) tokenBudget = Math.max(tokenBudget, charsToTokens(currentChars));
    }
  }

  const keptIndices: number[] = [];
  for (let i = 0; i < n; i++) if (selected[i]) keptIndices.push(i);
  const text = renderPackedLines(lines, keptIndices);
  return {
    text,
    keptLines: keptIndices.length,
    keptIndices,
    keepBudget: keptIndices.length,
    protectedIndices,
    tokenBudget,
    protectedBudgetExceeded: false,
  };
}

export interface RankOutcome {
  scores: readonly number[];
  ranker: string;
  cacheHit: boolean;
  fallback: boolean;
  /** True only when the ranker invocation was actually attempted. */
  attempted?: boolean;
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
    if (hit && at - hit.at < this.cacheTtlMs) return { scores: hit.scores, ranker: req.rankerId, cacheHit: true, fallback: false, attempted: false };
    const ranker = this.#rankers.get(req.rankerId);
    if (!ranker) return { scores: [], ranker: req.rankerId, cacheHit: false, fallback: true, attempted: false, error: "ranker_missing" };
    if (this.circuitOpen(req.rankerId, at)) return { scores: [], ranker: req.rankerId, cacheHit: false, fallback: true, attempted: false, error: "circuit_open" };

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
      return { scores, ranker: req.rankerId, cacheHit: false, fallback: false, attempted: true };
    } catch (error) {
      const f = this.#failures.get(req.rankerId) ?? { count: 0 };
      f.count++;
      if (f.count >= this.circuitAfter) f.openedAt = at;
      this.#failures.set(req.rankerId, f);
      return { scores: [], ranker: req.rankerId, cacheHit: false, fallback: true, attempted: true, error: (error as Error).message };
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
  /** Additive Phase 3.1 observability fields; optional for v0.1.1 TypeScript compatibility. */
  eligible?: boolean;
  skipReason?: string;
  proposedSavedTokens?: number;
  /** Backward-compatible alias for attemptedCostUsd (cost of calls actually attempted). */
  estimatedCostUsd?: number;
  /** Modeled cost if the ranker were called for this input. */
  modeledCostUsd?: number;
  /** Modeled cost for ranker invocations actually attempted. */
  attemptedCostUsd?: number;
  /** Actual cost reported by the ranker; 0 when no paid call occurred, undefined when unavailable. */
  actualCostUsd?: number;
  protectedLines?: number;
  tokenBudget?: number;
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
    const normalizedLines = normalizeLines(input.text);
    const rawOriginalTokens = estimateTokens(input.text);
    const normalizedOriginalTokens = estimateTokens(normalizedLines.join("\n"));
    const originalTokens = this.mode === "shadow" ? normalizedOriginalTokens : rawOriginalTokens;
    const base: RelevanceOutcome = {
      changed: false,
      reason: "mode_off",
      originalTokens,
      keptTokens: originalTokens,
      ratio: 1,
      ranker: this.config.ranker,
      fallback: false,
      cacheHit: false,
      elapsedMs: 0,
      shadow: this.mode === "shadow",
      eligible: false,
      proposedSavedTokens: 0,
      estimatedCostUsd: 0,
      modeledCostUsd: 0,
      attemptedCostUsd: 0,
      actualCostUsd: 0,
      protectedLines: 0,
      tokenBudget: 0,
    };
    if (this.mode === "off") return { ...base, reason: "mode_off", skipReason: "mode_off" };
    const gated = gate({ tool: input.tool, text: input.text, config: this.config });
    if (!gated.eligible) return { ...base, reason: gated.reason, skipReason: gated.reason };
    if (gated.lines.length > this.config.maxInputLines) return { ...base, reason: "input_cap", skipReason: "input_cap" };

    const ranker = this.cascade.get(this.config.ranker);
    const modeledCostUsd = (originalTokens * (ranker?.costModel.usdPerMillionInputTokens ?? 0)) / 1_000_000;
    const questions = deriveQuestions(input.task);
    const ranked = await this.cascade.rank({
      rankerId: this.config.ranker,
      task: input.task,
      source: input.source,
      items: gated.lines,
      questions,
      timeoutMs: this.config.timeoutMs,
    });
    const attempted = ranked.attempted === true;
    const attemptedCostUsd = attempted ? modeledCostUsd : 0;
    const actualCostUsd = !attempted || modeledCostUsd === 0 ? 0 : undefined;
    const costFields = { modeledCostUsd, attemptedCostUsd, actualCostUsd, estimatedCostUsd: attemptedCostUsd };
    if (ranked.fallback) {
      return {
        ...base,
        ...costFields,
        eligible: true,
        reason: "ranker_fallback",
        skipReason: "ranker_fallback",
        fallback: true,
        cacheHit: ranked.cacheHit,
        elapsedMs: Date.now() - start,
      };
    }

    // Shadow evaluation uses the new rendered-token-budget packer and never mutates results or stores originals.
    if (this.mode === "shadow") {
      const packed = packLinesByTokenBudget({
        lines: gated.lines,
        scores: ranked.scores,
        targetRatio: this.config.targetRatio,
        maxRatio: this.config.maxRatio,
        minKeep: this.config.minKeepLines,
        neighbour: this.config.neighbour,
        headTailGuard: this.config.headTailGuard,
      });
      const renderedTokens = estimateTokens(packed.text);
      const common: RelevanceOutcome = {
        ...base,
        ...costFields,
        eligible: true,
        cacheHit: ranked.cacheHit,
        protectedLines: packed.protectedIndices.length,
        tokenBudget: packed.tokenBudget,
        keptTokens: renderedTokens,
        ratio: renderedTokens / originalTokens,
        elapsedMs: Date.now() - start,
      };
      if (packed.protectedBudgetExceeded) {
        return {
          ...common,
          changed: false,
          reason: "protected_budget_exceeded",
          skipReason: "protected_budget_exceeded",
          keptTokens: originalTokens,
          ratio: 1,
          proposedSavedTokens: 0,
        };
      }
      if (renderedTokens >= originalTokens) {
        return { ...common, changed: false, reason: "no_expansion_guard", skipReason: "no_expansion_guard", proposedSavedTokens: 0 };
      }
      return {
        ...common,
        changed: false,
        reason: "shadow_counterfactual",
        proposedSavedTokens: originalTokens - renderedTokens,
        shadow: true,
      };
    }

    // Enforce preserves v0.1.1 packing semantics (line-count budget, minKeepLines, neighbour, head/tail guard).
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
    const protectedCount = protectedLineIndices(gated.lines, this.config.headTailGuard).length;
    const common = {
      ...base,
      ...costFields,
      eligible: true,
      cacheHit: ranked.cacheHit,
      protectedLines: protectedCount,
      elapsedMs: Date.now() - start,
    };
    // Enforce must be able to restore every elided line. Without explicit storage consent, fail open.
    if (!this.allowStorage) {
      return {
        ...common,
        changed: false,
        reason: "storage_consent_required",
        skipReason: "storage_consent_required",
        keptTokens: previewTokens,
        ratio: previewTokens / originalTokens,
        fallback: true,
        proposedSavedTokens: 0,
      };
    }
    let ref;
    try {
      ref = this.store.put(input.text, { source: input.source, tool: input.tool });
    } catch {
      return {
        ...common,
        changed: false,
        reason: "storage_error",
        skipReason: "storage_error",
        fallback: true,
        proposedSavedTokens: 0,
      };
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
    if (keptTokens >= originalTokens) {
      return {
        ...common,
        changed: false,
        reason: "no_expansion_guard",
        skipReason: "no_expansion_guard",
        proposedSavedTokens: 0,
      };
    }
    return {
      ...common,
      changed: true,
      reason: "compressed",
      text,
      sha256: ref.sha256,
      blobPath: this.store.pathFor(ref.sha256),
      originalTokens,
      keptTokens,
      ratio: keptTokens / originalTokens,
      fallback: false,
      shadow: false,
      proposedSavedTokens: originalTokens - keptTokens,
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
