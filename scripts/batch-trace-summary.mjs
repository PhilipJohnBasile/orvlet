#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2298: summarizes `ORVLET_ENGINE_BATCH_TRACE=1` lines from an engine log. Per forward kind and row
// count: steps, median wait/build/eval in milliseconds and the median gap between consecutive steps of
// that width (the step cycle). The first `--skip` steps of each width are left out (first-use compiles).
//   node scripts/batch-trace-summary.mjs <engine.log> [--skip 3]
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) throw new Error("usage: batch-trace-summary.mjs <engine.log> [--skip N]");
const skipIndex = process.argv.indexOf("--skip");
const skip = skipIndex > 0 ? Number(process.argv[skipIndex + 1]) : 3;
const median = (values) => { const s = [...values].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
const groups = new Map();
let previous = null;
for (const line of readFileSync(file, "utf8").split("\n")) {
  const match = /batch-trace t=([\d.]+) (\w+) rows=(\d+) tokens=(\d+) wait=([\d.]+) build=([\d.]+) eval=([\d.]+)/.exec(line);
  if (!match) continue;
  const [, t, kind, rows, tokens, wait, build, evaluated] = match;
  const key = `${kind} rows=${rows} tokens=${tokens}`;
  const group = groups.get(key) ?? { seen: 0, wait: [], build: [], eval: [], cycle: [] };
  group.seen += 1;
  if (group.seen > skip) {
    group.wait.push(Number(wait));
    group.build.push(Number(build));
    group.eval.push(Number(evaluated));
    if (previous && previous.key === key) group.cycle.push(Number(t) - previous.t);
  }
  groups.set(key, group);
  previous = { key, t: Number(t) };
}
const rows = [...groups.entries()].sort().map(([key, g]) => ({ key, steps: g.wait.length, wait: median(g.wait), build: median(g.build),
  eval: median(g.eval), cycle: median(g.cycle) }));
for (const row of rows) {
  const f = (x) => (x === null ? "-" : x.toFixed(2));
  process.stdout.write(`${row.key}: steps ${row.steps}, median wait ${f(row.wait)} ms, build ${f(row.build)} ms, eval ${f(row.eval)} ms, cycle ${f(row.cycle)} ms\n`);
}
