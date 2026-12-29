#!/usr/bin/env node
/**
 * Native evaluation: packs Kestrel, installs the tarball into a throwaway OpenCode
 * project, and drives real OpenCode 2.6.7 sessions. Asserts observable behaviour from
 * telemetry JSONL, a downstream probe plugin, and the blob store.
 */
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const PROJECT = process.env.KESTREL_NATIVE_DIR || join(tmpdir(), "kestrel-native-eval");
const PROMPT = "Run the shell tool exactly once with the command: seq 1 400\nThen reply with exactly: DONE";
const PROBE_LOG = join(PROJECT, ".probe.jsonl");
const results = [];
let failures = 0;

function sh(cmd, args, cwd, env = {}, timeout = 240000) {
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: "utf8", timeout, maxBuffer: 20 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", signal: r.signal };
}
function must(label, r) {
  if (r.status !== 0) {
    console.error(`\n[${label}] exit=${r.status} signal=${r.signal}\nSTDOUT:\n${r.stdout.slice(-3000)}\nSTDERR:\n${r.stderr.slice(-3000)}`);
    throw new Error(`${label} failed`);
  }
  return r;
}
function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
function check(name, condition, detail) {
  results.push({ check: name, ok: !!condition, detail });
  if (!condition) failures++;
}

console.log("== pack ==");
const pack = JSON.parse(must("npm pack", sh("npm", ["pack", "--json"], ROOT)).stdout);
const entry = pack["@kestrel/opencode"];
const tarball = join(ROOT, entry.filename);
console.log("tarball", tarball, `${(entry.size / 1024).toFixed(1)} KiB`);

console.log("== scaffold ==", PROJECT);
rmSync(PROJECT, { recursive: true, force: true });
mkdirSync(join(PROJECT, ".opencode", "plugins"), { recursive: true });
writeFileSync(join(PROJECT, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", model: "nexus-fireworks/auto" }, null, 2));
writeFileSync(
  join(PROJECT, ".opencode", "plugins", "package.json"),
  JSON.stringify({ name: "kestrel-native-eval", private: true, type: "module", dependencies: { "@opencode/plugin": "2.6.7", "@kestrel/opencode": `file:${tarball}` } }, null, 2),
);
writeFileSync(join(PROJECT, ".opencode", "plugins", "kestrel.ts"), 'export { default } from "@kestrel/opencode";\n');
writeFileSync(
  join(PROJECT, ".opencode", "plugins", "zzz-probe.ts"),
  `import { Plugin } from "@opencode/plugin";
import { appendFileSync } from "node:fs";
const log = (o) => { try { appendFileSync(${JSON.stringify(PROBE_LOG)}, JSON.stringify(o) + "\\n"); } catch {} };
export default Plugin.define({
  id: "kestrel-native-probe",
  async setup(ctx) {
    log({ hook: "setup", version: ctx.app.version });
    await ctx.session.hook("context", (e) => {
      const names = Object.keys(e.tools ?? {});
      log({ hook: "context", count: names.length, names });
    });
    await ctx.tool.hook("execute.after", (e) => {
      if (e.status !== "completed") return;
      const r = e.result;
      let text = "";
      if (typeof r?.content === "string") text = r.content;
      else if (Array.isArray(r?.content)) text = r.content.filter((p) => p?.type === "text").map((p) => p.text).join("\\n");
      else if (typeof r?.output?.output === "string") text = r.output.output;
      log({ hook: "after", tool: e.tool, length: text.length, marker: /elided by kestrel/.test(text), head: text.slice(0, 60) });
    });
  },
});
`,
);
must("npm install", sh("npm", ["install", "--no-audit", "--no-fund"], join(PROJECT, ".opencode", "plugins")));

function configure(config) {
  writeFileSync(join(PROJECT, ".opencode", "kestrel.json"), JSON.stringify(config, null, 2));
}
function runScenario(name, config, opts = {}) {
  const stateDir = join(PROJECT, `.state-${name}`);
  const probeLog = PROBE_LOG;
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(probeLog, { force: true });
  configure({ ...config, telemetry: { ...(config.telemetry ?? {}), local: { dir: stateDir, batchRecords: 1, flushMs: 10 } } });
  const r = sh("opencode", ["run", "--standalone", "--auto", PROMPT], PROJECT, { KESTREL_CONFIG_DIR: join(PROJECT, `.config-${name}`), KESTREL_STATE_DIR: stateDir }, 300000);
  const telemetry = readJsonl(join(stateDir, "events.jsonl"));
  const probe = readJsonl(probeLog);
  return { name, exit: r.status, stdout: r.stdout, stderr: r.stderr, telemetry, probe, stateDir, probeLog };
}

const base = { version: 1, consent: { granted: true } };

console.log("== native scenario: no consent ==");
{
  const run = runScenario("consent", { version: 1, consent: { granted: false }, telemetry: { mode: "metadata" }, decisions: { mode: "off" }, relevance: { mode: "off" } });
  check("no-consent: opencode completed", run.exit === 0, run.exit);
  check("no-consent: plugin loaded", run.probe.some((p) => p.hook === "setup"), run.probe[0]);
  check("no-consent: zero telemetry records", run.telemetry.length === 0, run.telemetry.length);
  writeFileSync(join(PROJECT, "result-consent.json"), JSON.stringify(run, null, 2));
}

console.log("== native scenario: telemetry-only ==");
{
  const run = runScenario("telemetry", { ...base, telemetry: { mode: "metadata" }, decisions: { mode: "off" }, relevance: { mode: "off" } });
  const types = run.telemetry.map((r) => r.type);
  const toolResult = run.telemetry.find((r) => r.type === "tool.result" && r.attributes["gen_ai.tool.name"] === "shell");
  const raw = JSON.stringify(run.telemetry);
  check("telemetry: opencode completed", run.exit === 0, run.exit);
  check("telemetry: records emitted", run.telemetry.length >= 3, run.telemetry.length);
  check("telemetry: tool.result recorded", !!toolResult, types);
  check("telemetry: no prompt/tool text stored", !raw.includes("seq 1 400") && !raw.includes("DONE"), raw.slice(0, 200));
  writeFileSync(join(PROJECT, "result-telemetry.json"), JSON.stringify(run, null, 2));
}

const relevance = { mode: "shadow", tools: ["shell"], minTokens: 50, minLines: 20, targetRatio: 0.4, maxRatio: 0.6, timeoutMs: 250 };
console.log("== native scenario: relevance shadow ==");
let shadowRun;
{
  const run = runScenario("shadow", { ...base, telemetry: { mode: "metadata" }, decisions: { mode: "off" }, relevance });
  shadowRun = run;
  const rel = run.telemetry.filter((r) => r.type === "relevance");
  const after = run.probe.filter((p) => p.hook === "after" && p.tool === "shell");
  check("shadow: opencode completed", run.exit === 0, run.exit);
  check("shadow: relevance counterfactual recorded", rel.some((r) => r.attributes["kestrel.relevance.shadow"] === true && r.attributes["kestrel.relevance.ratio"] < 1), rel.map((r) => r.attributes));
  check("shadow: result NOT replaced", after.length > 0 && after.every((p) => p.marker === false), after);
  const shadowBlobs = existsSync(join(run.stateDir, "blobs")) ? readdirSync(join(run.stateDir, "blobs")).filter((f) => f.endsWith(".txt")) : [];
  check("shadow: no original output stored", shadowBlobs.length === 0, shadowBlobs);
  writeFileSync(join(PROJECT, "result-shadow.json"), JSON.stringify(run, null, 2));
}

console.log("== native scenario: relevance enforce ==");
{
  const run = runScenario("enforce", { ...base, consent: { granted: true, originalOutput: true }, telemetry: { mode: "metadata" }, decisions: { mode: "off" }, relevance: { ...relevance, mode: "enforce" } });
  const rel = run.telemetry.filter((r) => r.type === "relevance");
  const after = run.probe.filter((p) => p.hook === "after" && p.tool === "shell");
  const enforced = rel.find((r) => r.attributes["kestrel.relevance.shadow"] === false);
  const blob = enforced ? join(run.stateDir, "blobs", `${enforced.attributes["kestrel.relevance.sha256"]}.txt`) : "";
  const shadowAfter = shadowRun.probe.find((p) => p.hook === "after" && p.tool === "shell");
  check("enforce: opencode completed", run.exit === 0, run.exit);
  check("enforce: relevance record is enforcing", !!enforced, rel.map((r) => r.attributes));
  check("enforce: downstream hook sees the elision marker", after.some((p) => p.marker === true), after);
  check("enforce: result shrank", after.length > 0 && shadowAfter && after[0].length < shadowAfter.length, { enforced: after[0]?.length, shadow: shadowAfter?.length });
  check("enforce: original bytes retrievable", blob && existsSync(blob), blob);
  writeFileSync(join(PROJECT, "result-enforce.json"), JSON.stringify(run, null, 2));
}

console.log("== native scenario: advisory decisions enforce ==");
{
  const run = runScenario("decisions", {
    ...base,
    telemetry: { mode: "metadata" },
    decisions: { mode: "enforce", allowPruning: true, maxTools: 8, maxToolTokens: 6000, coreTools: ["shell", "read"], confidenceThreshold: 0.001 },
    relevance: { mode: "off" },
  });
  const decision = run.telemetry.find((r) => r.type === "decision");
  const contexts = run.probe.filter((p) => p.hook === "context");
  const last = contexts[contexts.length - 1];
  check("decisions: opencode completed", run.exit === 0, run.exit);
  check("decisions: advisory decision recorded", !!decision, decision?.attributes);
  check("decisions: pruned below baseline (12 tools)", last && last.count <= 10, last?.count);
  check("decisions: dropped tools not visible downstream", last && !last.names.includes("glob") && !last.names.includes("grep"), last?.names);
  writeFileSync(join(PROJECT, "result-decisions.json"), JSON.stringify(run, null, 2));
}

const summary = { generatedAt: new Date().toISOString(), project: PROJECT, tarball, checks: results, failures };
writeFileSync(join(ROOT, "native-eval-results.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log("\n== summary ==");
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.check}`);
console.log(`${results.length - failures}/${results.length} checks passed`);
process.exit(failures ? 1 : 0);
