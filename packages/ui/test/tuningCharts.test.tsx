// Pure view-models and component tests for the 7 interactive Auto-tune explainability charts.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/tuningCharts.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineTuningProfile, OrvletEngineTuningView } from "@orvlet/shared/orvlet-engine-tuning";

Object.assign(globalThis, { React, localStorage: testDom.window.localStorage });

const chartModel = await import("../src/settings/local-models/tuning-charts/tuningChartsModel.js");
const taskChartModel = await import("../src/settings/local-models/tuning-charts/taskTuneChartModel.js");
const { TuningExplainabilitySuite } = await import("../src/settings/local-models/tuning-charts/TuningExplainabilitySuite.js");
const { TaskTuneSweepChart } = await import("../src/settings/local-models/tuning-charts/TaskTuneSweepChart.js");

const GIB = 1024 ** 3;

const RICH_V2_PROFILE: OrvletEngineTuningProfile = {
  key: { modelIdentity: "mlx/qwen3-8b", chip: "Apple M4 Max", engineVersion: "2026.11" },
  goal: "fastest",
  chosen: { prefillChunk: 1024, kvPrecision: "int8", compiledGraphs: true },
  baseline: {
    shortPrefillTokensPerSecond: 620,
    shortDecodeTokensPerSecond: 72,
    longPrefillTokensPerSecond: 380,
    longDecodeTokensPerSecond: 48,
    editDecodeTokensPerSecond: 95,
    chatDecodeTokensPerSecond: 68,
    peakMemoryBytes: 8.4 * GIB,
    tokens: [[1, 2, 3]],
    points: [
      { context: 1024, prefillTokensPerSecond: 620, decodeTokensPerSecond: 72, firstTokenMs: 145, tokens: [1] },
      { context: 16384, prefillTokensPerSecond: 380, decodeTokensPerSecond: 48, firstTokenMs: 1210, tokens: [1] },
      { context: 65536, prefillTokensPerSecond: 210, decodeTokensPerSecond: 29, firstTokenMs: 4100, tokens: [1] },
    ],
  },
  result: {
    shortPrefillTokensPerSecond: 810,
    shortDecodeTokensPerSecond: 92,
    longPrefillTokensPerSecond: 510,
    longDecodeTokensPerSecond: 64,
    editDecodeTokensPerSecond: 124,
    chatDecodeTokensPerSecond: 82,
    peakMemoryBytes: 6.2 * GIB,
    tokens: [[1, 2, 3]],
    points: [
      { context: 1024, prefillTokensPerSecond: 810, decodeTokensPerSecond: 92, firstTokenMs: 112, tokens: [1] },
      { context: 16384, prefillTokensPerSecond: 510, decodeTokensPerSecond: 64, firstTokenMs: 890, tokens: [1] },
      { context: 65536, prefillTokensPerSecond: 290, decodeTokensPerSecond: 41, firstTokenMs: 2850, tokens: [1] },
    ],
  },
  candidates: [
    {
      knobs: {},
      status: "baseline",
      stage: "coarse",
      peakMemoryBytes: 8.4 * GIB,
      firstTokenMs: 1210,
      qualityScore: 0.9,
      measurement: {
        shortPrefillTokensPerSecond: 620,
        shortDecodeTokensPerSecond: 72,
        longPrefillTokensPerSecond: 380,
        longDecodeTokensPerSecond: 48,
        tokens: [[1]],
      },
    },
    {
      knobs: { kvPrecision: "int8" },
      status: "passed",
      stage: "coarse",
      peakMemoryBytes: 6.3 * GIB,
      firstTokenMs: 1050,
      qualityScore: 0.9,
      measurement: {
        shortPrefillTokensPerSecond: 640,
        shortDecodeTokensPerSecond: 81,
        longPrefillTokensPerSecond: 410,
        longDecodeTokensPerSecond: 56,
        tokens: [[1]],
      },
    },
    {
      knobs: { kvPrecision: "int4" },
      status: "rejected",
      stage: "coarse",
      reason: "greedy token mismatch at 16K",
      peakMemoryBytes: 5.1 * GIB,
    },
    {
      knobs: { parallel: 2 },
      status: "unsupported",
      stage: "coarse",
      reason: "serial literal path active",
    },
    {
      knobs: { prefillChunk: 1024, kvPrecision: "int8" },
      status: "passed",
      stage: "descent",
      peakMemoryBytes: 6.25 * GIB,
      firstTokenMs: 920,
      qualityScore: 0.92,
      measurement: {
        shortPrefillTokensPerSecond: 780,
        shortDecodeTokensPerSecond: 88,
        longPrefillTokensPerSecond: 495,
        longDecodeTokensPerSecond: 60,
        tokens: [[1]],
      },
    },
    {
      knobs: { prefillChunk: 1024, kvPrecision: "int8", compiledGraphs: true },
      status: "passed",
      stage: "confirm",
      peakMemoryBytes: 6.2 * GIB,
      firstTokenMs: 890,
      qualityScore: 0.92,
      measurement: {
        shortPrefillTokensPerSecond: 810,
        shortDecodeTokensPerSecond: 92,
        longPrefillTokensPerSecond: 510,
        longDecodeTokensPerSecond: 64,
        tokens: [[1]],
      },
    },
  ],
  changes: [
    { knob: "KV cache precision", from: "fp16", to: "int8", gainPercent: 16.7, reason: "Cuts KV bandwidth and RAM" },
    { knob: "Prompt chunk size", from: "512", to: "1024", gainPercent: 8.3, reason: "Faster prefill saturation" },
    { knob: "Compiled graphs", from: "off", to: "on", gainPercent: 8.3, reason: "Lower sampling overhead" },
  ],
  pareto: [1, 4, 5],
  perGoal: { fastest: 5, balanced: 4, bestQuality: 0 },
  noiseBand: 0.022,
  significant: true,
  budget: "standard",
  createdAt: "2026-11-22T12:00:00.000Z",
};

const SPARSE_V1_PROFILE: OrvletEngineTuningProfile = {
  key: { modelIdentity: "gguf/llama-8b", chip: "Apple M2 Pro", engineVersion: "1" },
  goal: "fastest",
  chosen: { prefillChunk: 2048 },
  baseline: {
    shortPrefillTokensPerSecond: 200,
    shortDecodeTokensPerSecond: 30,
    longPrefillTokensPerSecond: 140,
    longDecodeTokensPerSecond: 22,
    tokens: [[1]],
  },
  result: {
    shortPrefillTokensPerSecond: 260,
    shortDecodeTokensPerSecond: 34,
    longPrefillTokensPerSecond: 185,
    longDecodeTokensPerSecond: 25,
    tokens: [[1]],
  },
  candidates: [
    { knobs: {}, status: "baseline", measurement: { shortDecodeTokensPerSecond: 30, longDecodeTokensPerSecond: 22, longPrefillTokensPerSecond: 140, tokens: [[1]] } },
    { knobs: { prefillChunk: 2048 }, status: "passed", measurement: { shortDecodeTokensPerSecond: 34, longDecodeTokensPerSecond: 25, longPrefillTokensPerSecond: 185, tokens: [[1]] } },
    { knobs: { flashAttention: "off" }, status: "rejected", reason: "different output" },
  ],
  createdAt: "2026-10-01T10:00:00.000Z",
};

const TASK_TUNE_SAMPLE: NonNullable<OrvletEngineTuningView["taskTune"]> = {
  task: "coding",
  saved: true,
  reason: "quality",
  suiteTasks: 8,
  noiseBand: 0.05,
  secondsUsed: 142,
  baseline: { knobs: { temperature: 0.6 }, passRate: 0.75, tokensPerSecond: 44.2, peakMemoryBytes: 6.4 * GIB },
  candidates: [
    { knobs: { temperature: 0.2 }, passRate: 0.875, tokensPerSecond: 45.1, peakMemoryBytes: 6.4 * GIB },
    { knobs: { temperature: 0.0, topK: 20 }, passRate: 0.625, tokensPerSecond: 46.0, peakMemoryBytes: 6.4 * GIB },
  ],
  confirmed: { knobs: { temperature: 0.2, minP: 0.05 }, passRate: 0.875, tokensPerSecond: 45.4, peakMemoryBytes: 6.4 * GIB },
};

test("pure view-models handle rich v2 profiles accurately", () => {
  const wf = chartModel.buildWaterfallModel(RICH_V2_PROFILE)!;
  assert.equal(wf.baselineSpeed, 48);
  assert.equal(wf.finalSpeed, 64);
  assert.equal(wf.totalDeltaPercent, 33.3);
  assert.equal(wf.noiseBandPercent, 2.2);
  assert.equal(wf.significant, true);
  assert.ok(wf.steps.some((s) => s.kind === "gain"));

  const rows = chartModel.buildBeforeAfterRows(RICH_V2_PROFILE);
  assert.equal(rows.length, 6);
  assert.equal(rows.find((r) => r.id === "editDecode")?.after, 124);

  const ctx = chartModel.buildContextScalingModel(RICH_V2_PROFILE);
  assert.equal(ctx.isFallbackTwoPoint, false);
  assert.equal(ctx.hasTtft, true);
  assert.deepEqual(ctx.points.map((p) => p.label), ["1K", "16K", "64K"]);

  const mem = chartModel.buildMemorySpeedModel(RICH_V2_PROFILE);
  assert.equal(mem.points.length, 4);
  assert.ok(mem.memoryDeltaGiB! < 0, "int8 KV cache reduces peak memory");

  const audit = chartModel.buildSearchAuditModel(RICH_V2_PROFILE);
  assert.equal(audit.totals.total, 6);
  assert.equal(audit.totals.rejected, 1);
  assert.equal(audit.totals.unsupported, 1);
  assert.deepEqual(audit.stages.map((s) => s.stage), ["Coarse", "Descent", "Confirm"]);

  const taskSweep = taskChartModel.buildTaskSweepChartModel(TASK_TUNE_SAMPLE);
  assert.equal(taskSweep.points.length, 4);
  assert.equal(taskSweep.noiseFloorPercent, 70);
  assert.match(taskSweep.decisionHeadline, /higher quality pass rate/i);
});

test("pure view-models fall back cleanly on sparse v1 profiles", () => {
  const wf = chartModel.buildWaterfallModel(SPARSE_V1_PROFILE)!;
  assert.equal(wf.baselineSpeed, 22);
  assert.equal(wf.finalSpeed, 25);

  const ctx = chartModel.buildContextScalingModel(SPARSE_V1_PROFILE);
  assert.equal(ctx.isFallbackTwoPoint, true);
  assert.equal(ctx.hasTtft, false);
  assert.deepEqual(ctx.points.map((p) => p.label), ["512", "16K"]);

  const mem = chartModel.buildMemorySpeedModel(SPARSE_V1_PROFILE);
  assert.equal(mem.points.length, 0);

  const audit = chartModel.buildSearchAuditModel(SPARSE_V1_PROFILE);
  assert.deepEqual(audit.stages.map((s) => s.stage), ["Search"]);
  assert.equal(audit.totals.total, 3);
});

test("explainability suite renders all charts, candidate filtering, Pareto selection, and TaskTuneSweepChart", async () => {
  const applied: string[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <div>
          <TuningExplainabilitySuite
            profile={RICH_V2_PROFILE}
            disabled={false}
            onApply={(goal) => applied.push(goal)}
          />
          <TaskTuneSweepChart result={TASK_TUNE_SAMPLE} />
        </div>,
      );
    });

    assert.ok(container.querySelector('[data-testid="tuning-waterfall-chart"]'));
    assert.ok(container.querySelector('[data-testid="orvlet-engine-tuning-chart"]'));
    assert.ok(container.querySelector('[data-testid="tuning-before-after-chart"]'));
    assert.ok(container.querySelector('[data-testid="tuning-context-scaling-chart"]'));
    assert.ok(container.querySelector('[data-testid="tuning-memory-speed-chart"]'));
    assert.ok(container.querySelector('[data-testid="tuning-decision-audit-panel"]'));
    assert.ok(container.querySelector('[data-testid="task-tune-sweep-chart"]'));
    assert.ok(container.querySelector('[data-testid="task-tune-noise-band"]'));

    // 4 passing/baseline points in Pareto
    const paretoPoints = container.querySelectorAll('[data-testid="orvlet-engine-tuning-point"]');
    assert.equal(paretoPoints.length, 4);

    // Clicking a Pareto point opens the inline inspector
    await act(async () => {
      paretoPoints[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.match(container.querySelector('[data-testid="tuning-pareto-inspector"]')?.textContent ?? "", /KV cache int8/u);

    // Filter candidate ledger to Rejected only
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="tuning-ledger-filter-rejected"]')!.click();
    });
    const rows = container.querySelectorAll('[data-testid="tuning-ledger-row"]');
    assert.equal(rows.length, 1);
    assert.match(rows[0]!.textContent ?? "", /greedy token mismatch at 16K/u);

    // Render v1 sparse fallback without crashing
    await act(async () => {
      root.render(
        <TuningExplainabilitySuite
          profile={SPARSE_V1_PROFILE}
          disabled={false}
          onApply={(goal) => applied.push(goal)}
        />,
      );
    });
    assert.match(container.querySelector('[data-testid="tuning-memory-speed-chart"]')?.textContent ?? "", /not recorded/i);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
