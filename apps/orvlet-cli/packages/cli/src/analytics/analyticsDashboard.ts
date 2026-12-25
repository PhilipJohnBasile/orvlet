// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Self-contained dashboard HTML (specs/local-semantic-analytics.md, "Dashboards"): no scripts and
// no network references; a table and a bar chart per analysis and a lineage footer.
import type { RunResult } from "./analyticsWorkspace.js";

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/gu, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v: unknown) => (typeof v === "number" ? (Number.isInteger(v) ? v.toLocaleString("en-US") : v.toLocaleString("en-US", { maximumFractionDigits: 4 })) : String(v ?? "—"));

function bars(result: RunResult): string {
  const dim = result.analysis.dimensions[0];
  const metric = result.analysis.metrics[0]!;
  if (!dim || result.rows.length === 0) return "";
  const rows = result.rows.slice(0, 24);
  const max = Math.max(...rows.map((r) => Math.abs(Number(r[metric]) || 0)), 1e-9);
  const h = rows.length * 22 + 8;
  const items = rows.map((r, i) => {
    const w = Math.round((Math.abs(Number(r[metric]) || 0) / max) * 360);
    return `<text x="0" y="${i * 22 + 18}" class="l">${esc(r[dim])}</text><rect x="150" y="${i * 22 + 6}" width="${w}" height="16" rx="3"/><text x="${156 + w}" y="${i * 22 + 18}" class="v">${esc(fmt(r[metric]))}</text>`;
  });
  return `<svg viewBox="0 0 640 ${h}" role="img" aria-label="${esc(metric)} by ${esc(dim)}">${items.join("")}</svg>`;
}

export function renderDashboard(input: { name: string; modelVersion: number; generatedAt: string; results: { name: string; result: RunResult }[]; changes: string[] }): string {
  const sections = input.results.map(({ name, result }) => {
    const cols = [...result.analysis.dimensions, ...result.analysis.metrics];
    const table = `<table><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${result.rows
      .map((r) => `<tr>${cols.map((c) => `<td>${esc(fmt(r[c]))}</td>`).join("")}</tr>`)
      .join("")}</tbody></table>`;
    return `<section><h2>${esc(name)}</h2>${bars(result)}${table}<details><summary>SQL</summary><pre>${esc(result.sql)}</pre></details></section>`;
  });
  const lineage = new Map<string, RunResult["lineage"][number]>();
  for (const { result } of input.results) for (const l of result.lineage) lineage.set(`${l.source}/${l.table}`, l);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(input.name)}</title>
<style>
:root{--bg:#fbfaf7;--fg:#1d1d1b;--muted:#6b6a65;--line:#e4e1d9;--bar:#3b6ea5}
@media (prefers-color-scheme: dark){:root{--bg:#171716;--fg:#ecebe6;--muted:#a3a29b;--line:#34332f;--bar:#7aa7d8}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,system-ui,sans-serif}
main{max-width:880px;margin:0 auto;padding:24px 16px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:28px 0 8px}
table{border-collapse:collapse;width:100%;margin-top:8px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line)}
td{font-variant-numeric:tabular-nums}svg{width:100%;height:auto}svg rect{fill:var(--bar)}svg text{fill:var(--fg);font-size:12px}svg .v{fill:var(--muted)}
footer,.meta{color:var(--muted);font-size:13px}pre{white-space:pre-wrap;font-size:12px}
</style></head><body><main>
<h1>${esc(input.name)}</h1>
<p class="meta">Semantic model version ${input.modelVersion}. Refreshed ${esc(input.generatedAt)} on this Mac from local files.</p>
${input.changes.length ? `<p class="meta">Changed since the last refresh: ${input.changes.map(esc).join("; ")}</p>` : ""}
${sections.join("\n")}
<footer><h2>Lineage</h2><ul>${[...lineage.values()].map((l) => `<li>${esc(l.source)} (${esc(l.table)}): ${esc(l.path)}, ${l.rows} rows, SHA-256 ${esc(l.sha256)}</li>`).join("")}</ul></footer>
</main></body></html>
`;
}
