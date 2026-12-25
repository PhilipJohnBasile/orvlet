import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import {
  calculateDrift,
  compare,
  formatSummaryMarkdown,
  noiseFloor,
  withState,
} from "../scripts/local-host-perf-lib.ts";

test("paired noise gates slower candidates", () => {
  const noise = noiseFloor([[{ ms: 10 }, { ms: 12 }]]);
  assert.equal(noise.ms, 0.2);
  assert.equal(compare({ ms: 10 }, { ms: 12 }, noise).ms.regression, false);
  assert.equal(compare({ ms: 10 }, { ms: 13 }, noise).ms.regression, true);
});

test("calculateDrift compares first-half vs second-half averages", () => {
  assert.equal(calculateDrift([]), undefined);
  assert.equal(calculateDrift([{ rssBytes: 100, loopP95Ms: 5 }]), undefined);

  const runs = [
    { rssBytes: 100, loopP95Ms: 10 },
    { rssBytes: 120, loopP95Ms: 12 },
    { rssBytes: 130, loopP95Ms: 14 },
    { rssBytes: 150, loopP95Ms: 16 },
  ];
  const drift = calculateDrift(runs);
  assert.ok(drift);
  assert.equal(drift.rssBytes.firstHalf, 110);
  assert.equal(drift.rssBytes.secondHalf, 140);
  assert.equal(drift.rssBytes.delta, 30);
  assert.ok(Math.abs(drift.rssBytes.ratio - 30 / 110) < 1e-6);

  assert.equal(drift.loopP95Ms.firstHalf, 11);
  assert.equal(drift.loopP95Ms.secondHalf, 15);
  assert.equal(drift.loopP95Ms.delta, 4);
  assert.ok(Math.abs(drift.loopP95Ms.ratio - 4 / 11) < 1e-6);
});

test("formatSummaryMarkdown formats metrics, comparison, and soak drift tables", () => {
  const summary = formatSummaryMarkdown({
    machine: "test-box",
    mode: "soak",
    runs: [{ turnMs: 5 }, { turnMs: 6 }],
    metrics: { turnMs: 5.5, rssBytes: 1024 * 1024 * 50 },
    noise: { turnMs: 0.05 },
    soakDurationMs: 1234.5,
    drift: {
      rssBytes: { firstHalf: 50 * 1024 * 1024, secondHalf: 55 * 1024 * 1024, delta: 5 * 1024 * 1024, ratio: 0.1 },
      loopP95Ms: { firstHalf: 1.0, secondHalf: 1.2, delta: 0.2, ratio: 0.2 },
    },
  });
  assert.ok(summary.includes("# Local Host Benchmark Summary"));
  assert.ok(summary.includes("`test-box`"));
  assert.ok(summary.includes("Soak Drift (First Half vs Second Half)"));
  assert.ok(summary.includes("`rssBytes`"));
  assert.ok(summary.includes("`loopP95Ms`"));
});

test("copies state and runs the CLI with an isolated provider", async () =>
  withState(undefined, async (dir) => {
    await writeFile(join(dir, "fixture"), "original");
    await withState(dir, async (copy) => writeFile(join(copy, "fixture"), "changed"));
    assert.equal(await readFile(join(dir, "fixture"), "utf8"), "original");
    const { stdout } = await promisify(execFile)(process.execPath, [
      "scripts/local-host-perf-bench.ts",
      "--mode",
      "aa",
      "--iterations",
      "1",
      "--json",
      "--state",
      dir,
    ]);
    const report = JSON.parse(stdout);
    assert.equal(report.runs.length, 2);
    for (const key of [
      "rssBytes",
      "childRssBytes",
      "cpuMs",
      "loopP50Ms",
      "loopP95Ms",
      "loopP99Ms",
      "concurrentActiveTasksMs",
      "forgeChurnMs",
    ])
      assert.ok(report.metrics[key] > 0, key);
    assert.ok(report.metrics.gcMs >= 0);
    const baseline = join(dir, "base.json");
    const candidate = join(dir, "candidate.json");
    await writeFile(baseline, JSON.stringify(report));
    await writeFile(candidate, JSON.stringify(report));
    const args = [
      "scripts/local-host-perf-bench.ts",
      "--mode",
      "ab",
      "--baseline",
      baseline,
      "--candidate",
      candidate,
    ];
    const run = () => promisify(execFile)(process.execPath, args);
    assert.equal(JSON.parse((await run()).stdout).comparison.turnMs.regression, false);
    report.metrics.turnMs = report.metrics.turnMs * (2 + report.noise.turnMs) + 10;
    await writeFile(candidate, JSON.stringify(report));
    await assert.rejects(
      run(),
      (error: Error & { stdout?: string }) =>
        JSON.parse(error.stdout ?? "{}").comparison.turnMs.regression === true,
    );

    // Test --mode soak with --summary and --out
    const soakOut = join(dir, "soak-out");
    const soakRun = await promisify(execFile)(process.execPath, [
      "scripts/local-host-perf-bench.ts",
      "--mode",
      "soak",
      "--iterations",
      "2",
      "--summary",
      "--out",
      soakOut,
      "--state",
      dir,
    ]);
    assert.ok(soakRun.stdout.includes("# Local Host Benchmark Summary"));
    assert.ok(soakRun.stdout.includes("Soak Drift (First Half vs Second Half)"));

    const soakJson = JSON.parse(await readFile(join(soakOut, "benchmark.json"), "utf8"));
    assert.equal(soakJson.mode, "soak");
    assert.equal(soakJson.runs.length, 2);
    assert.ok(soakJson.soakDurationMs > 0);
    assert.ok(soakJson.drift);
    assert.ok(soakJson.drift.rssBytes.firstHalf > 0);
    assert.ok(soakJson.drift.rssBytes.secondHalf > 0);
    assert.ok(soakJson.drift.loopP95Ms.firstHalf >= 0);
    assert.ok(soakJson.drift.loopP95Ms.secondHalf >= 0);

    const soakSummary = await readFile(join(soakOut, "summary.md"), "utf8");
    assert.ok(soakSummary.includes("# Local Host Benchmark Summary"));
    assert.ok(soakSummary.includes("`rssBytes`"));
  }));
