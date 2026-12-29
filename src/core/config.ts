import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { TelemetryMode } from "./types.js";

export const CONFIG_VERSION = 1;
export const CONSENT_VERSION = 1;

const mode = z.enum(["off", "shadow", "enforce"]);
const telemetryMode = z.enum(["off", "metadata", "redacted", "full"]);
const rankerId = z.enum(["local-bm25"]);

export const ConsentSchema = z.object({
  granted: z.boolean().default(false),
  /** Separate, explicit consent for storing original tool output in the blob store. */
  originalOutput: z.boolean().default(false),
  originalOutputAt: z.string().optional(),
  grantedAt: z.string().optional(),
  version: z.number().default(CONSENT_VERSION),
});

export const TelemetryConfigSchema = z.object({
  mode: telemetryMode.default("metadata"),
  sink: z.object({ type: z.enum(["local", "memory", "none"]).default("local") }).default({ type: "local" }),
  local: z
    .object({
      dir: z.string().optional(),
      maxBytes: z.number().int().positive().default(100 * 1024 * 1024),
      batchRecords: z.number().int().positive().default(100),
      flushMs: z.number().int().positive().default(1000),
    })
    .default({ maxBytes: 100 * 1024 * 1024, batchRecords: 100, flushMs: 1000 }),
  retentionDays: z.number().int().positive().default(7),
  installationId: z.string().optional(),
  headers: z.record(z.string(), z.string()).default({}),
});

export const DecisionsConfigSchema = z.object({
  mode: mode.default("off"),
  maxTools: z.number().int().min(1).default(24),
  maxToolTokens: z.number().int().min(200).default(6000),
  confidenceThreshold: z.number().min(0).max(1).default(0.15),
  priorMax: z.number().min(0).max(0.05).default(0.05),
  coreTools: z
    .array(z.string())
    .default(["read", "edit", "write", "bash", "shell", "grep", "glob", "task", "todowrite"]),
  denyTools: z.array(z.string()).default([]),
  /** Active catalog shaping requires this explicit opt-in; shadow remains advisory. */
  allowPruning: z.boolean().default(false),
  modelRouting: z.enum(["off", "shadow", "enforce"]).default("off"),
});

export const RelevanceConfigSchema = z.object({
  mode: mode.default("off"),
  ranker: rankerId.default("local-bm25"),
  tools: z.array(z.string()).default(["shell", "bash", "grep"]),
  targetRatio: z.number().min(0.1).max(0.9).default(0.4),
  maxRatio: z.number().min(0.1).max(1).default(0.6),
  minTokens: z.number().int().positive().default(1500),
  minLines: z.number().int().positive().default(80),
  minKeepLines: z.number().int().positive().default(20),
  neighbour: z.number().int().min(0).max(3).default(1),
  headTailGuard: z.number().int().min(0).max(50).default(5),
  timeoutMs: z.number().int().positive().default(250),
  maxInputLines: z.number().int().positive().default(20000),
  retentionHours: z.number().positive().default(24),
  maxCacheEntries: z.number().int().positive().default(256),
});

export const KestrelConfigSchema = z.object({
  version: z.number().default(CONFIG_VERSION),
  consent: ConsentSchema.default(() => ConsentSchema.parse({})),
  telemetry: TelemetryConfigSchema.default(() => TelemetryConfigSchema.parse({})),
  decisions: DecisionsConfigSchema.default(() => DecisionsConfigSchema.parse({})),
  relevance: RelevanceConfigSchema.default(() => RelevanceConfigSchema.parse({})),
});

export const ManagedPolicySchema = z.object({
  version: z.number().default(1),
  forceOff: z.array(z.enum(["telemetry", "decisions", "relevance"])).default([]),
  telemetry: z
    .object({
      allowedModes: z.array(telemetryMode).default(["off", "metadata"]),
      requireConsent: z.boolean().default(true),
      sink: z.enum(["local", "none"]).optional(),
    })
    .optional(),
  forbidContentCapture: z.boolean().default(true),
  forbidExternalRankers: z.boolean().default(true),
  auditConfigChanges: z.boolean().default(true),
});

export type KestrelConfig = z.infer<typeof KestrelConfigSchema>;
export type TelemetryConfig = z.infer<typeof TelemetryConfigSchema>;
export type DecisionsConfig = z.infer<typeof DecisionsConfigSchema>;
export type RelevanceConfig = z.infer<typeof RelevanceConfigSchema>;
export type ManagedPolicy = z.infer<typeof ManagedPolicySchema>;
export type Consent = z.infer<typeof ConsentSchema>;

export interface ConfigLoadResult {
  config: KestrelConfig;
  managed: ManagedPolicy;
  warnings: string[];
  sources: Record<"defaults" | "user" | "project" | "options" | "managed", boolean>;
  consentRequired: boolean;
  telemetryOnly: boolean;
}

export interface ConfigPaths {
  userConfig: string;
  projectConfig: string;
  managed: string;
  stateDir: string;
  blobDir: string;
}

export function configPaths(projectDir = process.cwd()): ConfigPaths {
  const userDir = process.env.KESTREL_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
  const stateDir = process.env.KESTREL_STATE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kestrel");
  return {
    userConfig: join(userDir, "kestrel.json"),
    projectConfig: join(resolve(projectDir), ".opencode", "kestrel.json"),
    managed: process.env.KESTREL_MANAGED_FILE || "/etc/kestrel/policy.json",
    stateDir,
    blobDir: join(stateDir, "blobs"),
  };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function defaultConfig(): KestrelConfig {
  return KestrelConfigSchema.parse({});
}

/** Deep merge for plain objects; arrays and scalars replace. */
export function mergeConfig(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? mergeConfig(out[key], value) : value;
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validate(raw: unknown, label: string, warnings: string[]): Partial<KestrelConfig> | undefined {
  const parsed = KestrelConfigSchema.safeParse(raw);
  if (!parsed.success) {
    warnings.push(`${label}: invalid config (${parsed.error.issues.map((i) => i.path.join(".") || "root").join(", ")}); ignored`);
    return undefined;
  }
  // Keep only keys the layer actually set, so defaults never override lower layers.
  return pruneTo(raw, parsed.data) as Partial<KestrelConfig>;
}

function pruneTo(raw: unknown, parsed: unknown): unknown {
  if (!isPlainObject(raw) || !isPlainObject(parsed)) return parsed;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (key in parsed) out[key] = pruneTo(raw[key], (parsed as Record<string, unknown>)[key]);
  }
  return out;
}

export function applyManaged(input: KestrelConfig, rawManaged: unknown, warnings: string[]): { config: KestrelConfig; managed: ManagedPolicy; valid: boolean } {
  const parsed = ManagedPolicySchema.safeParse(rawManaged ?? {});
  if (!parsed.success) {
    warnings.push("managed policy invalid; failing closed (all modules off)");
    const managed = ManagedPolicySchema.parse({ forceOff: ["telemetry", "decisions", "relevance"] });
    return { config: failClosed(input), managed, valid: false };
  }
  const managed = parsed.data;
  const config = structuredClone(input);
  for (const name of managed.forceOff) config[name].mode = "off";
  if (managed.telemetry) {
    if (!managed.telemetry.allowedModes.includes(config.telemetry.mode)) {
      config.telemetry.mode = managed.telemetry.allowedModes[0] ?? "off";
      warnings.push(`managed policy downgraded telemetry to ${config.telemetry.mode}`);
    }
    if (managed.telemetry.sink && managed.telemetry.sink !== config.telemetry.sink.type) {
      config.telemetry.sink.type = managed.telemetry.sink;
    }
  }
  if (managed.forbidContentCapture && (config.telemetry.mode === "redacted" || config.telemetry.mode === "full")) {
    config.telemetry.mode = "metadata";
    warnings.push("managed policy forbids content capture; telemetry downgraded to metadata");
  }
  if (managed.forbidContentCapture && config.consent.originalOutput) {
    config.consent.originalOutput = false;
    warnings.push("managed policy forbids content capture; original-output storage consent revoked");
  }
  if (managed.forbidExternalRankers && config.relevance.ranker !== "local-bm25") {
    config.relevance.ranker = "local-bm25";
    warnings.push("managed policy forbids external rankers; using local-bm25");
  }
  return { config, managed, valid: true };
}

function failClosed(config: KestrelConfig): KestrelConfig {
  const next = structuredClone(config);
  next.telemetry.mode = "off";
  next.decisions.mode = "off";
  next.relevance.mode = "off";
  return next;
}

export function loadConfig(opts: { projectDir?: string; options?: Record<string, unknown>; paths?: ConfigPaths } = {}): ConfigLoadResult {
  const warnings: string[] = [];
  const paths = opts.paths ?? configPaths(opts.projectDir);
  const sources = { defaults: true, user: false, project: false, options: false, managed: false };
  let raw: unknown = defaultConfig();

  const readLayer = (path: string, label: "user" | "project") => {
    if (!existsSync(path)) return;
    try {
      const validated = validate(readJson(path), label, warnings);
      if (validated) {
        raw = mergeConfig(raw, validated);
        sources[label] = true;
      }
    } catch (error) {
      warnings.push(`${label}: cannot read ${path} (${(error as Error).message}); ignored`);
    }
  };

  readLayer(paths.userConfig, "user");
  readLayer(paths.projectConfig, "project");
  if (opts.options && Object.keys(opts.options).length > 0) {
    const validated = validate(opts.options, "plugin options", warnings);
    if (validated) {
      raw = mergeConfig(raw, validated);
      sources.options = true;
    }
  }

  const parsed = KestrelConfigSchema.parse(raw);
  let managed: ManagedPolicy = ManagedPolicySchema.parse({});
  let config = parsed;
  if (existsSync(paths.managed)) {
    try {
      const result = applyManaged(parsed, readJson(paths.managed), warnings);
      config = result.config;
      managed = result.managed;
      // managed.*.requireConsent=false is an explicit organisational instruction.
      if (managed.telemetry && managed.telemetry.requireConsent === false) config.consent.granted = true;
      sources.managed = true;
    } catch (error) {
      warnings.push(`managed: cannot read ${paths.managed} (${(error as Error).message}); failing closed`);
      config = failClosed(parsed);
      managed = ManagedPolicySchema.parse({ forceOff: ["telemetry", "decisions", "relevance"] });
    }
  }

  const consentRequired = managed.telemetry?.requireConsent ?? true;
  // Consent gates every module that could observe or mutate a session.
  if (consentRequired && !config.consent.granted) {
    config = failClosed(config);
    config.consent.granted = false;
  }
  if (config.telemetry.mode === "redacted" || config.telemetry.mode === "full") {
    warnings.push(`telemetry.mode=${config.telemetry.mode} is not implemented; using metadata-only telemetry`);
    config.telemetry.mode = "metadata";
  }
  if (!config.consent.granted) {
    config.consent.originalOutput = false;
  }
  if (config.telemetry.mode !== "off" && config.telemetry.sink.type === "local") {
    config.telemetry.local.dir ??= paths.stateDir;
  }

  return {
    config,
    managed,
    warnings,
    sources,
    consentRequired,
    telemetryOnly: config.telemetry.mode !== "off" && config.decisions.mode === "off" && config.relevance.mode === "off",
  };
}

export function grantConsent(paths: ConfigPaths, at = new Date(), opts: { originalOutput?: boolean } = {}): Consent {
  const current: Record<string, unknown> = existsSync(paths.userConfig) ? (readJsonOrThrow(paths.userConfig) as Record<string, unknown>) : {};
  const previous = isPlainObject(current.consent) ? current.consent : {};
  const consent: Consent = {
    granted: true,
    grantedAt: at.toISOString(),
    originalOutput: opts.originalOutput ?? (typeof previous.originalOutput === "boolean" ? previous.originalOutput : false),
    originalOutputAt: opts.originalOutput ? at.toISOString() : (typeof previous.originalOutputAt === "string" ? previous.originalOutputAt : undefined),
    version: CONSENT_VERSION,
  };
  const next = { ...current, version: CONFIG_VERSION, consent: { ...previous, ...consent } };
  mkdirSync(dirname(paths.userConfig), { recursive: true });
  const tmp = `${paths.userConfig}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, paths.userConfig);
  return consent;
}

export function revokeConsent(paths: ConfigPaths): Consent {
  const current: Record<string, unknown> = existsSync(paths.userConfig) ? (readJsonOrThrow(paths.userConfig) as Record<string, unknown>) : {};
  const consent: Consent = { granted: false, originalOutput: false, version: CONSENT_VERSION };
  const next = { ...current, version: CONFIG_VERSION, consent: { ...(isPlainObject(current.consent) ? current.consent : {}), ...consent } };
  mkdirSync(dirname(paths.userConfig), { recursive: true });
  writeFileSync(`${paths.userConfig}.tmp-${process.pid}`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${paths.userConfig}.tmp-${process.pid}`, paths.userConfig);
  return consent;
}

function readJsonOrThrow(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`refusing to overwrite unreadable config ${path}: ${(error as Error).message}`);
  }
}

export function effectiveTelemetryMode(config: KestrelConfig): TelemetryMode {
  return config.telemetry.mode;
}
