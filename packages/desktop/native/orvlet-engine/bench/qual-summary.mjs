#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Summarizes qual-bench.mjs receipts in a directory: per engine and prompt size, the first request
// after load and the steady-state runs (median, min, max, every raw value), plus load time and
// memory (peak physical footprint, peak resident, minimum free pages, page-ins during the round).
//
//   node qual-summary.mjs <receipt directory> [--json]
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const directory = process.argv[2];
const asJson = process.argv.includes("--json");
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const stats = (values) => {
  const numbers = values.filter((value) => typeof value === "number");
  if (!numbers.length) return undefined;
  return { median: Number(median(numbers).toFixed(1)), min: Math.min(...numbers), max: Math.max(...numbers), n: numbers.length, raw: numbers };
};

// IOGPU wired collector signature: system wired falls by more than 5 GB within 2 s. Consecutive
// qualifying samples form one event, reported with its start time and the wired range it covered.
function wiredDrops(samples) {
  const events = [];
  let open;
  for (let i = 2; i < samples.length; i++) {
    const drop = samples[i - 2].wired - samples[i].wired > 5e9 || samples[i - 1].wired - samples[i].wired > 5e9;
    if (drop && !open) events.push((open = { t: Math.round(samples[i].t - samples[0].t), fromGB: Number((Math.max(samples[i - 2].wired, samples[i - 1].wired) / 1e9).toFixed(1)), toGB: 0 }));
    if (drop) open.toGB = Number((samples[i].wired / 1e9).toFixed(1));
    else open = undefined;
  }
  return { count: events.length, events };
}

// Decode over a fixed token window (the gaps after tokens 1..44, i.e. tokens 2..45), so engines that
// stop at different lengths compare like for like. Undefined when the receipt has no gaps or fewer.
const WINDOW = 44;
const windowDecode = (request) =>
  request.gapsMs?.length >= WINDOW
    ? Number((WINDOW / (request.gapsMs.slice(0, WINDOW).reduce((a, b) => a + b, 0) / 1000)).toFixed(2))
    : undefined;

const rows = [];
for (const name of readdirSync(directory).filter((file) => /-round\w+\.json$/u.test(file)).sort()) {
  const receipt = JSON.parse(readFileSync(join(directory, name), "utf8"));
  const memoryFile = join(directory, name.replace(/\.json$/u, "-memory.jsonl"));
  let memory;
  if (existsSync(memoryFile)) {
    const samples = readFileSync(memoryFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const alive = samples.filter((sample) => sample.alive);
    memory = {
      samples: samples.length,
      peakFootprintGB: Number((Math.max(...alive.map((s) => s.peakFootprint)) / 1e9).toFixed(2)),
      peakResidentGB: Number((Math.max(...alive.map((s) => s.resident)) / 1e9).toFixed(2)),
      minFreeGB: Number((Math.min(...samples.map((s) => s.free)) / 1e9).toFixed(2)),
      maxWiredGB: Number((Math.max(...samples.map((s) => s.wired)) / 1e9).toFixed(2)),
      pageinsGB: Number((((samples.at(-1).pageins - samples[0].pageins) * 16384) / 1e9).toFixed(2)),
      swapouts: samples.at(-1).swapouts - samples[0].swapouts,
      maxSwapUsedGB: samples[0].swapUsed === undefined ? undefined
        : Number((Math.max(...samples.map((s) => s.swapUsed)) / 1e9).toFixed(2)),
      maxCompressedGB: Number((Math.max(...samples.map((s) => s.compressed)) / 1e9).toFixed(2)),
      // IOGPU wired collector signature: system wired falls by more than 5 GB within 2 s.
      wiredDrops: wiredDrops(samples),
    };
  }
  const bySize = {};
  for (const request of receipt.requests ?? []) {
    const entry = (bySize[request.size] ??= { first: undefined, steady: [] });
    if (request.firstOfSize) entry.first = request;
    else entry.steady.push(request);
  }
  const sizes = {};
  for (const [size, entry] of Object.entries(bySize)) {
    sizes[size] = {
      promptTokens: entry.steady[0]?.promptTokens ?? entry.first?.promptTokens,
      first: entry.first && {
        ttftMs: entry.first.ttftMs, prefill: entry.first.promptTokensPerSecond, decode: entry.first.generationTokensPerSecond,
      },
      ttftMs: stats(entry.steady.map((r) => r.ttftMs)),
      prefillTokS: stats(entry.steady.map((r) => r.promptTokensPerSecond)),
      decodeTokS: stats(entry.steady.map((r) => r.generationTokensPerSecond)),
      decodeWindowTokS: stats(entry.steady.map(windowDecode)),
      totalMs: stats(entry.steady.map((r) => r.totalMs)),
      outputTokens: stats(entry.steady.map((r) => r.outputTokens)),
      cachedTokens: stats(entry.steady.map((r) => r.cachedTokens)),
      stallCount: stats([...(entry.first ? [entry.first] : []), ...entry.steady].map((r) => r.stallCount)),
      stallSeconds: stats([...(entry.first ? [entry.first] : []), ...entry.steady].map((r) => r.stallSeconds)),
    };
  }
  rows.push({
    file: name, label: receipt.label, round: receipt.round, error: receipt.error,
    loadSeconds: receipt.loadSeconds, loadRequestMs: receipt.loadRequest?.totalMs, steadyOneTokenMs: receipt.steadyOneToken?.totalMs,
    freeDiskDeltaGB: receipt.freeDiskStartBytes && receipt.freeDiskEndBytes
      ? Number(((receipt.freeDiskEndBytes - receipt.freeDiskStartBytes) / 1e9).toFixed(2)) : undefined,
    memory, sizes,
  });
}
if (asJson) {
  console.log(JSON.stringify(rows, null, 1));
} else {
  for (const row of rows) {
    console.log(`${row.file}: ${row.label} round ${row.round}${row.error ? ` ERROR ${row.error}` : ""}: load ${row.loadSeconds ?? "-"} s, ` +
      `load request ${row.loadRequestMs} ms (steady 1-token ${row.steadyOneTokenMs} ms), disk delta ${row.freeDiskDeltaGB} GB`);
    if (row.memory) console.log(`  memory ${JSON.stringify(row.memory)}`);
    for (const [size, s] of Object.entries(row.sizes)) {
      const fmt = (x) => (x ? `${x.median} [${x.min}-${x.max}]` : "-");
      console.log(`  ${size} (${s.promptTokens} tok): first ttft ${s.first?.ttftMs} ms prefill ${s.first?.prefill} decode ${s.first?.decode} | ` +
        `steady ttft ${fmt(s.ttftMs)} ms prefill ${fmt(s.prefillTokS)} decode ${fmt(s.decodeTokS)} decode[2-45] ${fmt(s.decodeWindowTokS)} out ${fmt(s.outputTokens)} cached ${fmt(s.cachedTokens)} stalls>300ms ${s.stallCount?.raw?.join(",") ?? "-"} (${s.stallSeconds?.raw?.join(",") ?? "-"} s)`);
    }
  }
}
