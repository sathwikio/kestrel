#!/usr/bin/env node
/**
 * Generate repository-hosted SVG charts from the sanitized evaluation JSON files.
 * Run from the repository root: node docs/assets/generate-charts.mjs
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const pilot = JSON.parse(readFileSync(join(root, "docs/evaluations/nexus-auto-pilot-results.json"), "utf8"));
const ds = JSON.parse(readFileSync(join(root, "docs/evaluations/deepseek-fixed-eval-results.json"), "utf8"));
const outDir = join(root, "docs/assets");
mkdirSync(outDir, { recursive: true });

const themes = {
  light: {
    bg: "#ffffff", panel: "#f8fafc", border: "#e2e8f0", text: "#0f172a", muted: "#475569",
    grid: "#e2e8f0", native: "#64748b", decisions: "#2563eb", relevance: "#dc2626", both: "#7c3aed",
    kestrel: "#2563eb", good: "#047857", bad: "#b91c1c",
  },
  dark: {
    bg: "#0d1117", panel: "#161b22", border: "#30363d", text: "#e6edf3", muted: "#8b949e",
    grid: "#30363d", native: "#94a3b8", decisions: "#60a5fa", relevance: "#f87171", both: "#a78bfa",
    kestrel: "#60a5fa", good: "#34d399", bad: "#f87171",
  },
};

const fmt = (n) => n.toLocaleString("en-US");
const pct = (n) => `${n > 0 ? "+" : ""}${n.toFixed(1)}%`;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const font = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif`;

function svgFrame({ width, height, title, desc, theme, body }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc">
  <title id="title">${esc(title)}</title>
  <desc id="desc">${esc(desc)}</desc>
  <style>
    text { font-family: ${font}; fill: ${theme.text}; }
    .muted { fill: ${theme.muted}; }
  </style>
  <rect width="${width}" height="${height}" rx="12" fill="${theme.bg}"/>
  ${body}
</svg>
`;
}

function pilotChart(theme) {
  const w = 920, h = 420;
  const p = pilot.aggregate;
  const keys = ["A", "B", "C", "D"];
  const names = { A: "Native", B: "Decisions", C: "Relevance", D: "Both" };
  const colors = { A: theme.native, B: theme.decisions, C: theme.relevance, D: theme.both };
  const tokenDelta = { A: 0, B: pilot.change_vs_native_percent.B.tokens_total, C: pilot.change_vs_native_percent.C.tokens_total, D: pilot.change_vs_native_percent.D.tokens_total };
  const callDelta = { A: 0, B: pilot.change_vs_native_percent.B.tool_calls, C: pilot.change_vs_native_percent.C.tool_calls, D: pilot.change_vs_native_percent.D.tool_calls };
  const parts = [];
  parts.push(`<text x="24" y="34" font-size="20" font-weight="700">Nexus Auto pilot: total tokens and tool calls</text>`);
  parts.push(`<text x="24" y="55" font-size="12" class="muted">5 synthetic tasks · sums of final task cells · lower is better</text>`);

  const panel = (x, width, title, values, max, deltas) => {
    const top = 110, bottom = 315;
    const plotH = bottom - top;
    const n = keys.length;
    const gap = 16;
    const leftPad = 64, rightPad = 16;
    const barW = (width - leftPad - rightPad - gap * (n - 1)) / n;
    parts.push(`<rect x="${x}" y="70" width="${width}" height="300" rx="10" fill="${theme.panel}" stroke="${theme.border}"/>`);
    parts.push(`<text x="${x + 16}" y="94" font-size="13" font-weight="600">${esc(title)}</text>`);
    for (let g = 0; g <= 4; g++) {
      const y = bottom - (plotH * g) / 4;
      parts.push(`<line x1="${x + 58}" y1="${y}" x2="${x + width - 16}" y2="${y}" stroke="${theme.grid}" stroke-width="1"/>`);
      parts.push(`<text x="${x + 52}" y="${y + 4}" font-size="10" text-anchor="end" class="muted">${esc(fmt(Math.round((max * g) / 4)))}</text>`);
    }
    keys.forEach((key, i) => {
      const value = values[key];
      const bh = Math.max(2, (value / max) * plotH);
      const bx = x + leftPad + i * (barW + gap);
      const by = bottom - bh;
      parts.push(`<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="5" fill="${colors[key]}"/>`);
      parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(by - 6).toFixed(1)}" font-size="11" font-weight="600" text-anchor="middle">${esc(fmt(value))}</text>`);
      parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${bottom + 18}" font-size="11" text-anchor="middle">${esc(names[key])}</text>`);
      const d = deltas[key];
      const dText = d === 0 ? "baseline" : pct(d);
      const dColor = d === 0 ? theme.muted : d < 0 ? theme.good : theme.bad;
      parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${bottom + 34}" font-size="11" font-weight="600" text-anchor="middle" fill="${dColor}">${esc(dText)}</text>`);
    });
  };

  panel(24, 430, "Total tokens", { A: p.A.tokens_total, B: p.B.tokens_total, C: p.C.tokens_total, D: p.D.tokens_total }, 420000, tokenDelta);
  panel(474, 422, "Tool calls", { A: p.A.tool_calls, B: p.B.tool_calls, C: p.C.tool_calls, D: p.D.tool_calls }, 32, callDelta);
  parts.push(`<text x="24" y="394" font-size="11" class="muted">Pilot only: one final cell per task/configuration after repeats. Relevance-only was negative (+1.5% tokens, +20% tool calls).</text>`);
  parts.push(`<text x="24" y="410" font-size="11" class="muted">Directional evidence, not a savings guarantee. Recorded pilot cost varied sharply and is not shown as a savings claim.</text>`);
  return svgFrame({ width: w, height: h, title: "Nexus Auto pilot: total tokens and tool calls", desc: "Bar charts comparing native, decisions, relevance and both configurations on five synthetic tasks. Decisions reduced tokens by 18.8 percent. Relevance-only increased tokens by 1.5 percent and tool calls by 20 percent.", theme, body: parts.join("\n  ") });
}

function deepseekChart(theme) {
  const w = 920, h = 425;
  const a = ds.aggregate_medians.A, b = ds.aggregate_medians.B;
  const rows = [
    { label: "Total tokens", av: a.tokens_total, bv: b.tokens_total, aText: fmt(a.tokens_total), bText: fmt(b.tokens_total), delta: ds.change_percent.tokens_total.median_sum },
    { label: "Recorded cost", av: a.cost_usd, bv: b.cost_usd, aText: `$${a.cost_usd.toFixed(5)}`, bText: `$${b.cost_usd.toFixed(5)}`, delta: ds.change_percent.cost_usd.median_sum },
    { label: "Wall time", av: a.wall_s, bv: b.wall_s, aText: `${a.wall_s.toFixed(2)} s`, bText: `${b.wall_s.toFixed(2)} s`, delta: ds.change_percent.wall_s.median_sum },
    { label: "Tool calls", av: a.tool_calls, bv: b.tool_calls, aText: fmt(a.tool_calls), bText: fmt(b.tool_calls), delta: ds.change_percent.tool_calls.median_sum },
  ];
  const parts = [];
  parts.push(`<text x="24" y="34" font-size="20" font-weight="700">Fixed DeepSeek evaluation: Kestrel vs native</text>`);
  parts.push(`<text x="24" y="55" font-size="12" class="muted">30 runs · 30/30 correct · 5 synthetic tasks x 3 repetitions per arm · sums of per-task medians</text>`);
  parts.push(`<rect x="24" y="74" width="872" height="286" rx="10" fill="${theme.panel}" stroke="${theme.border}"/>`);
  // legend
  parts.push(`<rect x="600" y="88" width="12" height="12" rx="2" fill="${theme.native}"/><text x="618" y="98" font-size="11" class="muted">Native</text>`);
  parts.push(`<rect x="682" y="88" width="12" height="12" rx="2" fill="${theme.kestrel}"/><text x="700" y="98" font-size="11" class="muted">Kestrel</text>`);
  const x0 = 270, maxW = 430;
  rows.forEach((row, i) => {
    const y = 122 + i * 58;
    const nativeW = maxW;
    const kestrelW = (row.bv / row.av) * maxW;
    parts.push(`<text x="42" y="${y + 12}" font-size="13" font-weight="600">${esc(row.label)}</text>`);
    parts.push(`<text x="42" y="${y + 29}" font-size="11" class="muted">${esc(row.aText)} to ${esc(row.bText)}</text>`);
    parts.push(`<rect x="${x0}" y="${y}" width="${nativeW}" height="12" rx="3" fill="${theme.native}"/>`);
    parts.push(`<rect x="${x0}" y="${y + 17}" width="${kestrelW.toFixed(1)}" height="12" rx="3" fill="${theme.kestrel}"/>`);
    parts.push(`<text x="${x0 + nativeW + 10}" y="${y + 10}" font-size="11" class="muted">${esc(row.aText)}</text>`);
    parts.push(`<text x="${x0 + kestrelW + 10}" y="${y + 27}" font-size="11" class="muted">${esc(row.bText)}</text>`);
    const d = row.delta;
    parts.push(`<text x="852" y="${y + 18}" font-size="14" font-weight="700" text-anchor="end" fill="${d < 0 ? theme.good : theme.bad}">${esc(pct(d))}</text>`);
  });
  parts.push(`<text x="24" y="382" font-size="11" class="muted">Balanced alternating order, not full randomization. Recorded cost is usage metadata, not an invoice.</text>`);
  parts.push(`<text x="24" y="396" font-size="11" class="muted">Headline uses sums of per-task medians; total-sum cost change is -24.0%. Relevance was off.</text>`);
  parts.push(`<text x="24" y="410" font-size="11" class="muted">Directional evidence on five synthetic tasks; it does not validate relevance savings.</text>`);
  return svgFrame({ width: w, height: h, title: "Fixed DeepSeek evaluation: Kestrel vs native", desc: "Grouped bars comparing native OpenCode with Kestrel decisions enforce across 30 runs. Total tokens fell 19.6 percent, recorded cost 9.4 percent, wall time 12.8 percent and tool calls 12.5 percent, using sums of per-task medians.", theme, body: parts.join("\n  ") });
}

for (const [name, theme] of Object.entries(themes)) {
  writeFileSync(join(outDir, `nexus-auto-pilot-${name}.svg`), pilotChart(theme));
  writeFileSync(join(outDir, `deepseek-fixed-${name}.svg`), deepseekChart(theme));
}
console.log("Generated 4 SVG charts in docs/assets/");
