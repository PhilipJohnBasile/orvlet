#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Summarizes perf-matrix.mjs receipts: <dir>/<model>/<runtime>.json → a Markdown table and a JSON
// summary, with greedy parity between runtimes that run the same weights (Orvlet MLX vs mlx-lm,
// Orvlet GGUF vs llama-server / Ollama). Medians only come from the receipts; nothing is estimated.
//
//   node perf-matrix-summary.mjs <dir> [--json <out.json>] [--md <out.md>]
import { readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const option = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const PAIRS = { "orvlet-mlx": ["mlx-lm"], "orvlet-gguf": ["llama-server", "ollama"] };
const ORDER = ["orvlet-mlx", "mlx-lm", "orvlet-gguf", "llama-server", "ollama", "lmstudio"];
const fmt = (v, d = 0) => (typeof v === "number" ? v.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }) : "–");
const gb = (b) => (typeof b === "number" ? (b / 1e9).toFixed(1) : "–");

function commonPrefix(a = "", b = "") { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; }
function firstMeasured(receipt, size) { return receipt.requests?.find((r) => r.size === size && !r.warmup); }

const models = readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory()).sort();
const summary = [];
const lines = ["| Model | Runtime | Cold start → 1st token (s) | Load phase (s) | TTFT 512 / 4K / 32K (ms) | Prefill 512 / 4K / 32K (tok/s) | Decode b1 @512 / @4K / @32K (tok/s) | Batch 4 aggregate (tok/s) | Peak single / batch (GB) | Greedy parity |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"];
for (const model of models) {
  const receipts = {};
  for (const file of readdirSync(join(dir, model)).filter((f) => f.endsWith(".json"))) {
    try { receipts[file.replace(/\.json$/u, "")] = JSON.parse(readFileSync(join(dir, model, file), "utf8")); } catch {}
  }
  for (const runtime of ORDER.filter((r) => receipts[r]).concat(Object.keys(receipts).filter((r) => !ORDER.includes(r)))) {
    const r = receipts[runtime];
    const sizes = r.sizes ?? [];
    const cell = (key, d = 0) => sizes.map((s) => fmt(r.summary?.[s]?.[key], d)).join(" / ");
    let parity = "";
    for (const reference of PAIRS[runtime] ?? []) {
      if (!receipts[reference]) continue;
      const parts = sizes.map((s) => {
        const a = firstMeasured(r, s), b = firstMeasured(receipts[reference], s);
        if (!a || !b) return "–";
        if (a.textSha256 === b.textSha256) return "=";
        return `≠@${commonPrefix(a.text, b.text)}ch`;
      });
      parity += `${parity ? "; " : ""}vs ${reference}: ${parts.join(" ")}`;
    }
    const row = {
      model, runtime, error: r.error ? String(r.error).split("\n")[0].slice(0, 160) : undefined, batchError: r.batchError,
      coldStartToFirstTokenSeconds: r.coldStartToFirstTokenSeconds, loadPhaseSeconds: r.loadPhase?.seconds,
      perSize: Object.fromEntries(sizes.map((s) => [s, r.summary?.[s]])), batch: r.summary?.batch,
      peakSingleBytes: r.summary?.peakFootprintSingleBytes ?? r.summary?.peakFootprintBytes, peakBatchBytes: r.summary?.peakFootprintBatchBytes, parity,
    };
    summary.push(row);
    lines.push(`| ${model} | ${runtime}${r.error ? " (error)" : ""} | ${fmt(r.coldStartToFirstTokenSeconds, 2)} | ${fmt(r.loadPhase?.seconds, 2)} | ${cell("ttftMs")} | ${cell("prefillTokensPerSecond")} | ${cell("decodeTokensPerSecond", 1)} | ${fmt(r.summary?.batch?.aggregateTokensPerSecond, 1)}${r.batchError ? " (serial)" : ""} | ${gb(row.peakSingleBytes)} / ${gb(row.peakBatchBytes)} | ${parity || "–"} |`);
  }
}
const md = lines.join("\n");
if (option("md")) writeFileSync(option("md"), `${md}\n`);
if (option("json")) writeFileSync(option("json"), `${JSON.stringify(summary, null, 1)}\n`);
console.log(md);
