#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2135 (specs/flint-model-library.md, "Three-engine speed receipt"): runs `orvlet bench compare`
// at 1K, 16K, 64K and 128K prompt tokens (or --sizes) against the loopback engines that are running,
// and writes one Markdown receipt with decode tokens/s per engine and size beside the Kapitsa M4 Pro
// baseline (124, 106, 66 and 46 tok/s). It starts nothing: start Orvlet's engine, rec (with the key in
// an environment variable named by --key) and llama.cpp yourself, through the machine lane, first.
//
//   node scripts/flint-speed-receipt.mjs --cli apps/orvlet-cli/packages/cli/dist/orvlet.cjs \
//     --out docs/parity-workstreams/receipts/flint-20261026/row2135/speed.md \
//     [--sizes 1024,16384,65536,131072] [--max-tokens 256] [--runs 3] [--key rec=REC_API_KEY] [--engine name=URL]...
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { promisify } from "node:util";

const run = promisify(execFile);
const KAPITSA_M4_PRO_BASELINE = new Map([[1024, 124], [16384, 106], [65536, 66], [131072, 46]]);

const { values } = parseArgs({
  options: {
    cli: { type: "string" },
    out: { type: "string" },
    sizes: { type: "string" },
    "max-tokens": { type: "string" },
    runs: { type: "string" },
    key: { type: "string", multiple: true },
    engine: { type: "string", multiple: true },
    model: { type: "string", multiple: true },
  },
});
if (!values.cli || !values.out) throw new Error("Usage: flint-speed-receipt.mjs --cli <orvlet.cjs> --out <speed.md> [--sizes 1024,...] [--max-tokens N] [--runs N] [--key name=ENVVAR] [--engine name=URL] [--model name=id]");
const sizes = (values.sizes ?? "1024,16384,65536,131072").split(",").map((entry) => Number(entry.trim()));
if (sizes.some((size) => !Number.isInteger(size) || size < 1)) throw new Error("--sizes takes whole numbers.");

const table = new Map(); // engine -> Map(size -> {decode, prefill, memory, model})
const skipped = new Map();
for (const size of sizes) {
  const args = [resolve(values.cli), "bench", "compare", "--json", "--prompt-tokens", String(size), "--max-tokens", values["max-tokens"] ?? "256", "--runs", values.runs ?? "3"];
  for (const flag of ["key", "engine", "model"]) for (const entry of values[flag] ?? []) args.push(`--${flag}`, entry);
  // The child inherits the environment, so a --key variable reaches it; it is never printed here.
  const { stdout } = await run(process.execPath, args, { maxBuffer: 64 << 20, timeout: 3 * 60 * 60_000 }).catch((error) => ({ stdout: error.stdout ?? "" }));
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    continue;
  }
  for (const engine of report.engines) {
    if (engine.status !== "measured") {
      skipped.set(engine.name, engine.detail ?? engine.status);
      continue;
    }
    if (!table.has(engine.name)) table.set(engine.name, new Map());
    table.get(engine.name).set(size, { decode: engine.summary.decodeTokensPerSecond, prefill: engine.summary.prefillTokensPerSecond, memory: engine.summary.peakMemoryBytes, model: engine.model });
  }
}

const fixed = (value) => (typeof value === "number" ? value.toFixed(1) : "n/a");
const gib = (value) => (typeof value === "number" ? `${(value / 1024 ** 3).toFixed(1)} GiB` : "n/a");
const lines = [
  "# Flint decode speed across engines",
  "",
  `Recorded ${new Date().toISOString()} by scripts/flint-speed-receipt.mjs through \`orvlet bench compare\` (prompt tokens ${sizes.join(", ")}; ${values["max-tokens"] ?? "256"} new tokens; ${values.runs ?? "3"} runs; medians). Decode tok/s, prefill excluded.`,
  "",
  `| Engine (model) | ${sizes.map((size) => `${size >= 1024 ? `${size / 1024}K` : size}`).join(" | ")} | Peak memory at the largest size |`,
  `| --- | ${sizes.map(() => "---:").join(" | ")} | ---: |`,
];
for (const [name, bySize] of table) {
  const model = [...bySize.values()][0]?.model ?? "";
  lines.push(`| ${name} (${model}) | ${sizes.map((size) => fixed(bySize.get(size)?.decode)).join(" | ")} | ${gib(bySize.get(sizes.at(-1))?.memory)} |`);
}
if (table.size === 0) lines.push(`| none measured | ${sizes.map(() => "n/a").join(" | ")} | n/a |`);
lines.push(`| Kapitsa baseline, M4 Pro 48 GB (nace-ai/kapitsa PR 290) | ${sizes.map((size) => (KAPITSA_M4_PRO_BASELINE.has(size) ? String(KAPITSA_M4_PRO_BASELINE.get(size)) : "n/a")).join(" | ")} | n/a |`);
if (skipped.size > 0) {
  lines.push("", "## Not measured", "");
  for (const [name, detail] of skipped) lines.push(`- ${name}: ${detail}`);
}
lines.push("");
await mkdir(dirname(resolve(values.out)), { recursive: true });
await writeFile(resolve(values.out), lines.join("\n"));
console.log(`Wrote ${resolve(values.out)}`);
