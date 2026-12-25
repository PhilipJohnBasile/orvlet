// Negative controls for row 3323. The separate live run uses the real Vite bundle and Chromium.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  CDP_METRIC_NAMES, SCENARIO_REGISTRY, compareAggregatedMetrics, parseCliArgs, runDryRunBenchmark, validateLiveBaseline,
} from "../scripts/perf/ui-cdp-render-benchmark.mjs";
import { readCounters, renderIteration, validateRenderedIteration } from "../scripts/perf/ui-cdp-render-pass.mjs";

test("the default scenario has a real entry and every named Git-baseline module exists", async () => {
  const scenario = SCENARIO_REGISTRY[parseCliArgs([]).scenario];
  for (const file of [scenario.fixture, ...scenario.baselineFiles]) {
    assert.ok((await readFile(new URL("../" + file, import.meta.url))).length);
  }
  assert.ok(scenario.baselineFiles.includes("packages/ui/src/v4/ConversationTurnGroup.tsx"));
  assert.equal(scenario.stepsPerIteration, 40);
});

test("faster outliers between identical sources fail the reproducibility check", () => {
  const before = { TaskDuration: { median: 10, p95: 12 } };
  const after = { TaskDuration: { median: 10, p95: 5 } };
  const control = compareAggregatedMetrics(before, after, { identicalSources: true });
  assert.equal(control.passed, false);
  assert.deepEqual(control.regressions, []);
  assert.deepEqual(control.unstable, ["TaskDuration"]);
  assert.equal(compareAggregatedMetrics(before, after).passed, true);
  assert.equal(compareAggregatedMetrics(before, before, { identicalSources: true }).passed, true);
});

test("missing fixtures, incomplete fold traces and unavailable counters cannot pass", async () => {
  await assert.rejects(renderIteration(40), /did not register/);
  assert.throws(() => readCounters([{ name: "LayoutCount", value: 4 }], CDP_METRIC_NAMES), /unavailable/);
  assert.deepEqual(readCounters([{ name: "LayoutCount", value: 0 }], ["LayoutCount"]), { LayoutCount: 0 });
  const trace = { steps: 40, phases: { stream: 20, expand: 10, collapse: 10 } };
  validateRenderedIteration(trace, true);
  assert.throws(() => validateRenderedIteration({ ...trace, phases: { ...trace.phases, expand: 9 } }, true),
    /Incomplete reasoning/);
});

test("a step must finish and change the rendered tree", async () => {
  const original = Object.getOwnPropertyDescriptors(globalThis);
  const names = ["document", "MutationObserver", "requestAnimationFrame", "__orvletPerfBench"];
  try {
    let timestamp = 0;
    let note;
    let finished = 0;
    globalThis.document = { getElementById: () => ({ childElementCount: 1 }) };
    globalThis.MutationObserver = class {
      constructor(record) { note = record; }
      observe() {}
      disconnect() {}
    };
    globalThis.requestAnimationFrame = (run) => run(++timestamp);
    globalThis.__orvletPerfBench = { step() {} };
    await assert.rejects(renderIteration(2), /no rendered DOM activity/);
    globalThis.__orvletPerfBench.step = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      finished++;
      note(["change"]);
      return "stream";
    };
    const result = await renderIteration(3);
    assert.equal(finished, 3);
    assert.equal(result.evidence.mutations, 3);
    assert.equal(result.evidence.phases.stream, 3);
    assert.deepEqual(result.frames, [1, 1, 1]);
  } finally {
    for (const name of names) {
      if (original[name]) Object.defineProperty(globalThis, name, original[name]);
      else delete globalThis[name];
    }
  }
});

test("dry-run, missing and mismatched data cannot stand in for live comparisons", async () => {
  const options = parseCliArgs(["--dry-run", "--cpu-only"]);
  const dry = await runDryRunBenchmark(options);
  assert.throws(() => validateLiveBaseline(dry, options), /live CDP baseline/);
  const fixture = SCENARIO_REGISTRY[options.scenario].fixture;
  options.fixture = fixture;
  const control = { ...dry, config: options, mode: "live-cdp", browserLaunched: true };
  assert.throws(() => validateLiveBaseline(control, options), /render evidence/);
  control.candidate = {
    ...control.candidate, browserVersion: "158.1", modules: Object.fromEntries([fixture, ...SCENARIO_REGISTRY[options.scenario].baselineFiles]
      .map((path) => [path, "1".repeat(64)])),
    evidence: Array.from({ length: options.iterations }, () => ({
      mutations: 42, steps: 40, phases: { stream: 20, collapse: 10, expand: 10 },
    })),
  };
  const wrong = structuredClone(control);
  wrong.candidate.samples[0].TaskDuration += 0.25;
  assert.throws(() => validateLiveBaseline(wrong, options), /TaskDuration/);
  wrong.candidate.evidence[1].mutations = 0;
  assert.throws(() => validateLiveBaseline(wrong, options), /DOM activity/);
  assert.throws(() => validateLiveBaseline(control, { ...options, theme: "light" }), /mismatch/);
  const alias = structuredClone(control);
  alias.config.fixture = "./" + fixture;
  alias.candidate.evidence[0].phases.collapse = 9;
  assert.throws(() => validateLiveBaseline(alias, alias.config), /Incomplete reasoning/);
  const missing = structuredClone(control);
  delete missing.candidate.modules["packages/ui/src/v4/ConversationTurnGroup.tsx"];
  assert.throws(() => validateLiveBaseline(missing, options), /render evidence/);
  const metrics = validateLiveBaseline(control, options);
  assert.ok(metrics.TaskDuration);
  delete metrics.Nodes;
  assert.throws(() => validateLiveBaseline(control, options), /Incomplete baseline metric: Nodes/);
});
