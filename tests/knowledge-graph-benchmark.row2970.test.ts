// Row 2970 (specs/graph-memory.md): the knowledge-graph benchmark's calibration/holdout split.
// Run with: pnpm exec tsx --test tests/knowledge-graph-benchmark.row2970.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { contextEfficiencySuite, regressionSuite, soulEvaluationSuite, storageScaleSuite } from "../packages/shared/src/graph-memory-evals.ts";
// @ts-expect-error plain .mjs helper
import { BUNDLE_CHARS_HARD_MAX, deriveCalibration, judgeHoldout, validateCalibration } from "../scripts/lib/knowledge-graph-benchmark.mjs";

const runFile = promisify(execFile);

function calibrationSuites() {
  return [regressionSuite(), contextEfficiencySuite(0), storageScaleSuite(150)];
}

test("calibration freezes observed numbers into thresholds with the stated margins", () => {
  const suites = calibrationSuites();
  const artifact = deriveCalibration(suites, { scaleCount: 150, when: "2026-11-03T00:00:00.000Z" });
  const observedReduction = suites[1].numbers.reduction as number;
  const observedBundleChars = suites[2].numbers.bundleChars as number;
  assert.equal(artifact.kind, "knowledge-graph-benchmark-calibration");
  assert.equal(artifact.inputs.observed.reduction, observedReduction);
  assert.equal(artifact.thresholds.minReduction, Number(Math.min(0.99, Math.max(0.5, observedReduction - 0.02)).toFixed(4)));
  assert.equal(artifact.thresholds.maxBundleChars, Math.min(BUNDLE_CHARS_HARD_MAX, Math.ceil(observedBundleChars * 1.25)));
  assert.equal(artifact.thresholds.regressionCasesRequired, suites[0].cases.length);
  assert.deepEqual(validateCalibration(artifact), artifact.thresholds);
});

test("calibration refuses a failing regression suite and malformed artifacts", () => {
  const broken = calibrationSuites();
  broken[0] = { ...broken[0], passed: false, cases: [{ name: "exact_head_validation", passed: false }] };
  assert.throws(() => deriveCalibration(broken, { scaleCount: 150 }), /refusing to calibrate/);
  assert.throws(() => validateCalibration(null), /must be an object/);
  assert.throws(() => validateCalibration({ kind: "other", version: 1, thresholds: {} }), /unknown calibration kind/);
  assert.throws(() => validateCalibration({ kind: "knowledge-graph-benchmark-calibration", version: 1, thresholds: { regressionCasesRequired: 5, minReduction: 0.1, maxBundleChars: 100 } }), /minReduction/);
  assert.throws(() => validateCalibration({ kind: "knowledge-graph-benchmark-calibration", version: 1, thresholds: { regressionCasesRequired: 5, minReduction: 0.9, maxBundleChars: BUNDLE_CHARS_HARD_MAX + 1 } }), /maxBundleChars/);
});

test("holdout at an unseen scale passes under frozen thresholds and reports margins", () => {
  const artifact = deriveCalibration(calibrationSuites(), { scaleCount: 150 });
  const holdout = [storageScaleSuite(200), contextEfficiencySuite(artifact.thresholds.minReduction), soulEvaluationSuite()];
  const verdict = judgeHoldout(artifact.thresholds, holdout);
  assert.equal(verdict.passed, true, JSON.stringify(verdict.metrics));
  assert.ok(verdict.metrics.contextEfficiency.reduction.margin >= 0);
  assert.deepEqual(verdict.metrics.soulEvaluation.failedCases, []);
});

test("holdout fails when a frozen threshold is stricter than the measured behavior", () => {
  const holdout = [storageScaleSuite(200), contextEfficiencySuite(0), soulEvaluationSuite()];
  const strict = { regressionCasesRequired: 5, minReduction: 0.99, maxBundleChars: 10 };
  const verdict = judgeHoldout(strict, holdout);
  assert.equal(verdict.passed, false);
  assert.equal(verdict.metrics.storageScale.bundleChars.passed, false);
  assert.ok(verdict.metrics.contextEfficiency.reduction.margin < 0);
});

test("the benchmark script writes a calibration artifact and a passing holdout report", async () => {
  const dir = await mkdtemp(join(tmpdir(), "knowledge-graph-benchmark-"));
  const out = join(dir, "report.json");
  const { stdout } = await runFile(process.execPath, ["--import", "tsx", "scripts/run-knowledge-graph-benchmark.mjs", out], { cwd: join(import.meta.dirname, "..") });
  const printed = JSON.parse(stdout);
  assert.equal(printed.passed, true);
  const report = JSON.parse(await readFile(out, "utf8"));
  assert.equal(report.passed, true);
  assert.equal(report.calibrationSuites.length, 3);
  assert.equal(report.holdoutSuites.length, 3);
  assert.equal(report.holdoutMetrics.storageScale.nodesWritten, 2001);
  const calibration = JSON.parse(await readFile(join(dir, "calibration.json"), "utf8"));
  assert.deepEqual(validateCalibration(calibration), calibration.thresholds);
});

test("frozen mode judges the holdout against an earlier artifact and refuses a malformed one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "knowledge-graph-benchmark-frozen-"));
  const first = join(dir, "first.json");
  await runFile(process.execPath, ["--import", "tsx", "scripts/run-knowledge-graph-benchmark.mjs", first], { cwd: join(import.meta.dirname, "..") });
  const frozenOut = join(dir, "frozen.json");
  const { stdout } = await runFile(process.execPath, ["--import", "tsx", "scripts/run-knowledge-graph-benchmark.mjs", frozenOut, "--calibration-in", join(dir, "calibration.json")], { cwd: join(import.meta.dirname, "..") });
  assert.equal(JSON.parse(stdout).passed, true);
  assert.match(JSON.parse(await readFile(frozenOut, "utf8")).calibrationSource, /^frozen:/);

  const bad = join(dir, "bad-calibration.json");
  await writeFile(bad, JSON.stringify({ kind: "nope" }));
  await assert.rejects(
    runFile(process.execPath, ["--import", "tsx", "scripts/run-knowledge-graph-benchmark.mjs", join(dir, "bad.json"), "--calibration-in", bad], { cwd: join(import.meta.dirname, "..") }),
    /unknown calibration kind/,
  );
});
