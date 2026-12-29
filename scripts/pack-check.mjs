#!/usr/bin/env node
/** Clean-room package verification: pack, install the tarball, import both exports. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok, detail });
  if (!ok) process.exitCode = 1;
};
const run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 180000, maxBuffer: 10 * 1024 * 1024 });

const pack = JSON.parse(execFileSync("npm", ["pack", "--json"], { cwd: ROOT, encoding: "utf8" }));
const entry = Array.isArray(pack) ? pack[0] : (pack["@kestrel/opencode"] ?? Object.values(pack)[0]);
const tarball = join(ROOT, entry.filename);
const files = entry.files.map((f) => f.path);
check("tarball produced", !!entry.filename, entry.filename);
check("dist included", files.some((f) => f.startsWith("dist/core/")) && files.some((f) => f.startsWith("dist/opencode/")), files.length);
check("docs/readme/license included", ["README.md", "LICENSE", "NOTICE"].every((f) => files.includes(f)), files.filter((f) => !f.startsWith("dist/")));
check("no node_modules packed", !files.some((f) => f.includes("node_modules")), files.length);

const dir = mkdtempSync(join(tmpdir(), "kestrel-pack-"));
writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "kestrel-pack-check", private: true, type: "module" }));
const install = run("npm", ["install", "--no-audit", "--no-fund", tarball], dir);
check("clean install succeeds", install.status === 0, install.stderr?.slice(-500));
// Link the already-installed peer from this repository. This avoids re-resolving
// the peer package's large transitive tree from the registry in a throwaway dir.
const peer = join(ROOT, "node_modules", "@opencode", "plugin");
if (existsSync(peer)) {
  mkdirSync(join(dir, "node_modules", "@opencode"), { recursive: true });
  try { symlinkSync(peer, join(dir, "node_modules", "@opencode", "plugin"), "dir"); } catch { /* already linked */ }
}
check("peer @opencode/plugin linked", existsSync(join(dir, "node_modules", "@opencode", "plugin", "package.json")), peer);
const probe = run(
  "node",
  [
    "--input-type=module",
    "-e",
    `import plugin from "@kestrel/opencode";
import { loadConfig, RelevanceEngine, LocalBm25LineRanker, DecisionEngine } from "@kestrel/opencode/core";
if (plugin.id !== "kestrel") throw new Error("bad plugin id " + plugin.id);
if (typeof plugin.setup !== "function") throw new Error("missing setup");
if (typeof loadConfig !== "function" || typeof RelevanceEngine !== "function" || typeof DecisionEngine !== "function" || typeof LocalBm25LineRanker !== "function") throw new Error("missing core exports");
console.log("PACK_OK", plugin.id);`,
  ],
  dir,
);
check("imports from installed tarball", probe.status === 0 && probe.stdout.includes("PACK_OK kestrel"), probe.stderr?.slice(-800));

const pkg = JSON.parse(readFileSync(join(dir, "node_modules", "@kestrel", "opencode", "package.json"), "utf8"));
const configBefore = JSON.stringify({ model: "native-provider/native-model", permission: { bash: "ask" } });
writeFileSync(join(dir, "opencode.json"), configBefore);
const remove = run("npm", ["uninstall", "--no-audit", "--no-fund", "@kestrel/opencode"], dir);
check("clean removal succeeds", remove.status === 0, remove.stderr?.slice(-500));
check("removal deletes the package", !existsSync(join(dir, "node_modules", "@kestrel", "opencode")), "node_modules/@kestrel/opencode");
check("removal leaves opencode config byte-identical", readFileSync(join(dir, "opencode.json"), "utf8") === configBefore, "opencode.json");
check("harness is peer-only, not bundled", !pkg.dependencies?.["@opencode/plugin"] && !!pkg.peerDependencies?.["@opencode/plugin"], pkg.dependencies);
check("runtime dependency is zod only", Object.keys(pkg.dependencies ?? {}).join(",") === "zod", pkg.dependencies);
const coreFiles = readdirSync(join(ROOT, "dist", "core")).filter((f) => f.endsWith(".js"));
const coreText = coreFiles.map((f) => readFileSync(join(ROOT, "dist", "core", f), "utf8")).join("\n");
check("built core has no harness import", !coreText.includes("@opencode/"), coreFiles.length);

const summary = { generatedAt: new Date().toISOString(), tarball: entry.filename, size: entry.size, files: files.length, checks };
writeFileSync(join(ROOT, "pack-check-results.json"), `${JSON.stringify(summary, null, 2)}\n`);
for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}`);
console.log(`${checks.filter((c) => c.ok).length}/${checks.length} checks passed`);
