import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";
import {
  calculateDrift,
  compare,
  formatSummaryMarkdown,
  machine,
  noiseFloor,
  scriptedIteration,
  withState,
  type Metrics,
} from "./local-host-perf-lib.ts";

const { values } = parseArgs({
  options: {
    mode: { type: "string", default: "aa" },
    iterations: { type: "string", default: "3" },
    json: { type: "boolean" },
    summary: { type: "boolean" },
    out: { type: "string" },
    baseline: { type: "string" },
    candidate: { type: "string" },
    state: { type: "string" },
  },
});
const count = Number(values.iterations);
if (!Number.isSafeInteger(count) || count < 1 || !["aa", "ab", "soak"].includes(values.mode!))
  throw new Error("Invalid benchmark arguments.");
let report;
if (values.mode === "ab") {
  const load = async (path: string) => JSON.parse(await readFile(path, "utf8"));
  const base = await load(values.baseline!);
  const candidate = await load(values.candidate!);
  if (base.machine !== machine || candidate.machine !== machine)
    throw new Error("Benchmark machine mismatch.");
  const comparison = compare(base.metrics, candidate.metrics, base.noise);
  report = { machine, comparison };
  if (Object.values(comparison).some((result) => result.regression)) process.exitCode = 1;
} else {
  const runs: Metrics[] = [];
  const pairs: [Metrics, Metrics][] = [];
  const soakStart = performance.now();
  for (let i = 0; i < count; i++) {
    const a = await withState(values.state, scriptedIteration);
    runs.push(a);
    if (values.mode === "aa") {
      const b = await withState(values.state, scriptedIteration);
      pairs.push([a, b]);
      runs.push(b);
    }
  }
  const soakDurationMs = performance.now() - soakStart;
  const metrics = Object.fromEntries(
    Object.keys(runs[0]!).map((key) => [
      key,
      runs.reduce((sum, run) => sum + run[key], 0) / runs.length,
    ]),
  );
  if (values.mode === "soak") {
    metrics.soakDurationMs = soakDurationMs;
  }
  const drift = values.mode === "soak" ? calculateDrift(runs) : undefined;
  report = {
    machine,
    mode: values.mode,
    metrics,
    noise: noiseFloor(pairs),
    runs,
    ...(values.mode === "soak" ? { soakDurationMs } : {}),
    ...(drift ? { drift } : {}),
  };
}
const json = JSON.stringify(report, null, values.json ? undefined : 2);
const summaryMarkdown = formatSummaryMarkdown(report);
if (values.out) {
  await mkdir(values.out, { recursive: true });
  await writeFile(join(values.out, "benchmark.json"), json);
  if (values.summary) {
    await writeFile(join(values.out, "summary.md"), summaryMarkdown);
  }
}
if (values.summary && !values.json) {
  process.stdout.write(summaryMarkdown + "\n");
} else {
  process.stdout.write(json + "\n");
}
