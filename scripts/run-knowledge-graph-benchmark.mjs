#!/usr/bin/env node
// Row 2970 (specs/graph-memory.md): knowledge-graph benchmark with a calibration artifact and a holdout.
// Mirrors scripts/run-graph-memory-evals.mjs: one JSON report, exit 1 on any failure, no network, no app.
// Usage: node --import tsx scripts/run-knowledge-graph-benchmark.mjs <out.json>
//          [--calibration-out <path>] [--calibration-in <path>]
// Without --calibration-in, thresholds are derived from the calibration phase of this run and the artifact
// is written (default: calibration.json next to the report). With --calibration-in, the holdout is judged
// against that earlier frozen artifact instead.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { contextEfficiencySuite, regressionSuite, soulEvaluationSuite, storageScaleSuite } from "../packages/shared/src/graph-memory-evals.ts";
import { CALIBRATION_SCALE_COUNT, HOLDOUT_SCALE_COUNT, deriveCalibration, judgeHoldout, validateCalibration } from "./lib/knowledge-graph-benchmark.mjs";

const args = process.argv.slice(2);
const out = args[0];
if (!out || out.startsWith("--")) throw new Error("usage: run-knowledge-graph-benchmark.mjs <out.json> [--calibration-out <path>] [--calibration-in <path>]");
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const calibrationIn = flag("--calibration-in");
const calibrationOut = flag("--calibration-out") ?? join(dirname(out), "calibration.json");

// Calibration phase: context efficiency runs with no reduction floor so the observed value is measured,
// not pre-judged. These suites never judge the holdout.
const calibrationSuites = [
  regressionSuite(),
  contextEfficiencySuite(0),
  storageScaleSuite(CALIBRATION_SCALE_COUNT),
];

let calibration;
let calibrationSource;
if (calibrationIn) {
  calibration = JSON.parse(await readFile(calibrationIn, "utf8"));
  calibrationSource = `frozen:${calibrationIn}`;
} else {
  calibration = deriveCalibration(calibrationSuites, { scaleCount: CALIBRATION_SCALE_COUNT, when: new Date().toISOString() });
  await writeFile(calibrationOut, `${JSON.stringify(calibration, null, 2)}\n`);
  calibrationSource = `derived:${calibrationOut}`;
}
const thresholds = validateCalibration(calibration);

// Holdout phase: a scale size calibration never saw, efficiency judged by the frozen floor, and the soul
// suite, which is not part of calibration at all.
const holdoutSuites = [
  storageScaleSuite(HOLDOUT_SCALE_COUNT),
  contextEfficiencySuite(thresholds.minReduction),
  soulEvaluationSuite(),
];
const holdout = judgeHoldout(thresholds, holdoutSuites);

const report = {
  when: new Date().toISOString(),
  node: process.version,
  passed: holdout.passed,
  calibrationSource,
  calibration,
  calibrationSuites,
  holdoutSuites,
  holdoutMetrics: holdout.metrics,
};
await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({
  passed: report.passed,
  calibrationSource,
  thresholds,
  holdout: holdout.metrics,
}, null, 1));
process.exitCode = report.passed ? 0 : 1;
