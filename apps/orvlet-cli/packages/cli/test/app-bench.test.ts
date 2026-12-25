// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/app-bench.test.ts
// `orvlet engine app-bench` (specs/orvlet-engine-runtime-parity.md, "Benchmark stages"): the pinned
// prompt mirrors `EngineBenchmark.prompt`, hashes follow the engine's `promptSHA256` rule, and the
// driver records app-observed clocks, pairs cells and cancel/error samples over a stub control.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APP_BENCH_FOLLOW_UP_LINE,
  appBenchPrompt,
  appBenchPromptSHA256,
  buildAppBenchReceipt,
  engineRequestsServed,
  firstTurnResidency,
  runAppBenchCancel,
  runAppBenchTurns,
  resolveAppBenchModel,
  type AppBenchControl,
  type AppBenchRun,
} from "../src/engine-daemon/app-bench.js";
import { parseEngineDaemonArgs } from "../src/engine-daemon/args.js";

const STATUS = {
  state: "ready",
  model: {
    id: "bench-model",
    name: "bench-model",
    format: "mlx",
    contextTokens: 4096,
    weightsBytes: 100,
    loadedAt: 1,
    loadSeconds: 1,
    supportsTools: false,
  },
  memory: {
    budgetBytes: 100,
    availableBytes: 80,
    reservedBytes: 6,
    mlxActiveBytes: 0,
    mlxCacheBytes: 0,
    mlxPeakBytes: 0,
    physicalBytes: 128,
  },
  conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
  requestsServed: 3,
  requestsWaiting: 0,
  promptReuse: true,
  retainedPromptTokens: 0,
  lastReusedPromptTokens: 0,
  idleUnloadSeconds: 900,
};

interface ChatScript {
  deltas: number;
  usage: { promptTokens: number; cachedPromptTokens: number; completionTokens: number };
  text?: string;
  finishReason?: string;
  fail?: string;
}

/** A stub keeper relay: emits `deltas` text events, then answers (or fails) the chat. */
function stubControl(scripts: ChatScript[], seen: unknown[] = []): AppBenchControl & { seen: unknown[] } {
  let calls = 0;
  return {
    seen,
    async request(method: string, params?: Record<string, unknown>, _timeoutMs?: number, onEvent?: (event: Record<string, unknown>) => void) {
      seen.push({ method, params });
      if (method === "status") return STATUS;
      assert.equal(method, "chat");
      const script = scripts[Math.min(calls, scripts.length - 1)] ?? { deltas: 1, usage: { promptTokens: 10, cachedPromptTokens: 0, completionTokens: 2 } };
      calls += 1;
      for (let index = 0; index < script.deltas; index += 1) {
        onEvent?.({ event: "delta", text: `part-${index} ` });
      }
      if (script.fail) throw new Error(script.fail);
      return {
        text: script.text ?? "an answer",
        finishReason: script.finishReason ?? "stop",
        usage: script.usage,
      };
    },
    close() {},
  };
}

function bacon(clock: { now: number }, step = 10): () => number {
  return () => {
    const value = clock.now;
    clock.now += step;
    return value;
  };
}

test("the pinned prompt mirrors EngineBenchmark.prompt exactly", () => {
  assert.equal(
    appBenchPrompt(16, "n", "summarize"),
    "Benchmark n.\nThe engine measures how \nSummarize the text above in a few sentences.",
  );
  assert.equal(
    appBenchPrompt(16, "n", "copy"),
    "Benchmark n.\nThe engine measures how \nRepeat the text above word for word.",
  );
  // tokens=512: budget floor(488*10/14) = 348 body words; header and trailer add their own words.
  const body = appBenchPrompt(512, "wf1541 run 1").split("Benchmark wf1541 run 1.\n")[1]?.split("\nSummarize")[0] ?? "";
  assert.equal(body.split(" ").filter((word) => word.length > 0).length, 348);
  assert.ok(appBenchPrompt(512, "a").startsWith("Benchmark a.\nThe engine measures"));
});

test("the workload hash follows the engine promptSHA256 rule, pinned by an engine vector", () => {
  // Engine receipt row1541/engine-mlx-pairs-before-chunk-alignment.json run 0: workload "wf1541-mlx-a", task summarize,
  // promptTokens 512, nonce "wf1541-mlx-a run 1". The same messages must hash identically here.
  const prompt = appBenchPrompt(512, "wf1541-mlx-a run 1", "summarize");
  assert.equal(
    appBenchPromptSHA256([{ role: "user", content: prompt }]),
    "7c78f6d224a37d97f2164ebffadc9ae041db0a5f23aaf28e9215727917cb409f",
  );
  assert.equal(appBenchPromptSHA256([{ role: "user", content: prompt }]).length, 64);
  assert.notEqual(
    appBenchPromptSHA256([{ role: "user", content: appBenchPrompt(512, "wf1541-mlx-a run 2", "summarize") }]),
    appBenchPromptSHA256([{ role: "user", content: prompt }]),
  );
  assert.notEqual(
    appBenchPromptSHA256([{ role: "assistant", content: prompt }]),
    appBenchPromptSHA256([{ role: "user", content: prompt }]),
  );
});

test("measured turns record residency, cache policy, clocks and follow-up reuse", async () => {
  const control = stubControl([
    { deltas: 3, usage: { promptTokens: 446, cachedPromptTokens: 0, completionTokens: 32 } },
    { deltas: 2, usage: { promptTokens: 513, cachedPromptTokens: 440, completionTokens: 20 } },
    { deltas: 1, usage: { promptTokens: 446, cachedPromptTokens: 0, completionTokens: 8 }, text: "" },
  ]);
  const clock = { now: 1_000 };
  const { runs, scenarioRuns } = await runAppBenchTurns({
    control,
    model: "bench-model",
    options: { promptTokens: 512, maxTokens: 64, runs: 2, task: "summarize", workload: "w", pairs: true },
    requestsServedBefore: 0,
    clock: bacon(clock),
  });
  assert.equal(scenarioRuns.length, 0);
  assert.equal(runs.length, 4);
  const [cold, follow, resident, follow2] = runs as [AppBenchRun, AppBenchRun, AppBenchRun, AppBenchRun];
  assert.equal(cold.residency, "cold");
  assert.equal(cold.cachePolicy, "fresh_kv");
  assert.equal(cold.cachePolicyMismatch, undefined);
  assert.equal(cold.promptTokens, 446);
  assert.equal(cold.cachedTokens, 0);
  assert.equal(cold.outputTokens, 32);
  assert.equal(cold.promptSHA256, appBenchPromptSHA256([{ role: "user", content: appBenchPrompt(512, "w run 1", "summarize") }]));
  assert.ok((cold.appFirstTextMs ?? -1) > 0);
  assert.ok(cold.appTotalMs >= (cold.appFirstTextMs ?? 0));
  assert.ok((cold.appDecodeTokensPerSecond ?? 0) > 0);
  assert.equal(follow.followUp, true);
  assert.equal(follow.residency, "resident");
  assert.equal(follow.cachePolicy, "reused_kv");
  assert.equal(follow.cachedTokens, 440);
  assert.equal(follow.cachePolicyMismatch, undefined);
  assert.equal(resident.residency, "resident");
  assert.equal(resident.cachePolicy, "fresh_kv");
  assert.equal(follow2.followUp, true);
  assert.equal(follow2.residency, "resident");
  // A repeated prompt that reuses nothing is a mismatch, kept and flagged, never re-labeled.
  const stale = await runAppBenchTurns({
    control: stubControl([{ deltas: 1, usage: { promptTokens: 100, cachedPromptTokens: 0, completionTokens: 2 } }]),
    model: "bench-model",
    options: { promptTokens: 512, maxTokens: 64, runs: 1, pairs: true },
    requestsServedBefore: 0,
    clock: bacon({ now: 5_000 }),
  });
  assert.equal(stale.runs[1]?.cachePolicy, "fresh_kv");
  assert.equal(stale.runs[1]?.cachePolicyMismatch, true);
});

test("the first turn is cold only when the engine had served nothing; otherwise the cold cell is declared unavailable", async () => {
  assert.equal(firstTurnResidency(0), "cold");
  assert.equal(firstTurnResidency(3), "resident");
  assert.equal(firstTurnResidency(undefined), "resident");
  // The stub status reports 3 served requests: the bench reads the count before its first turn.
  assert.equal(await engineRequestsServed(stubControl([])), 3);
  const options = { promptTokens: 512, maxTokens: 64, runs: 2, workload: "w", pairs: true };
  const served = await runAppBenchTurns({
    control: stubControl([{ deltas: 2, usage: { promptTokens: 446, cachedPromptTokens: 0, completionTokens: 8 } }]),
    model: "bench-model",
    options,
    requestsServedBefore: 3,
    clock: bacon({ now: 100 }),
  });
  assert.equal(served.runs[0]?.residency, "resident");
  assert.equal(served.runs.filter((run) => run.residency === "cold").length, 0);
  const receipt = buildAppBenchReceipt({ model: "bench-model", options, runs: served.runs, scenarioRuns: [], requestsServedBefore: 3 });
  assert.equal(receipt.engineRequestsServedBefore, 3);
  const cold = receipt.pairCells?.find((cell) => cell.label === "cold_fresh_kv");
  assert.deepEqual(cold?.runIndices, []);
  assert.ok((cold?.note ?? "").includes("already served 3 request(s)"));
  const unknown = buildAppBenchReceipt({ model: "bench-model", options, runs: served.runs, scenarioRuns: [] });
  assert.equal(unknown.engineRequestsServedBefore, undefined);
  assert.ok((unknown.pairCells?.find((cell) => cell.label === "cold_fresh_kv")?.note ?? "").includes("did not report"));
});

test("a relay failure becomes an engine_error sample and the bench continues", async () => {
  const { runs, scenarioRuns } = await runAppBenchTurns({
    control: stubControl([
      { deltas: 0, usage: { promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0 }, fail: "boom" },
      { deltas: 1, usage: { promptTokens: 446, cachedPromptTokens: 0, completionTokens: 4 } },
    ]),
    model: "bench-model",
    options: { promptTokens: 512, maxTokens: 64, runs: 2 },
    requestsServedBefore: 0,
    clock: bacon({ now: 9_000 }),
  });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.residency, "resident");
  assert.equal(scenarioRuns.length, 1);
  assert.equal(scenarioRuns[0]?.scenario, "engine_error");
  assert.ok((scenarioRuns[0]?.note ?? "").includes("boom"));
});

test("cancellation closes its own connection and keeps the observed deltas", async () => {
  let closed = 0;
  const connect = async (): Promise<AppBenchControl> => ({
    async request(_method: string, _params?: Record<string, unknown>, _timeoutMs?: number, onEvent?: (event: Record<string, unknown>) => void) {
      for (let index = 0; index < 5; index += 1) {
        onEvent?.({ event: "delta", text: `part-${index} ` });
        if (closed > 0) throw new Error("The engine daemon ended before it answered.");
      }
      return { text: "too late", finishReason: "stop", usage: { promptTokens: 1, cachedPromptTokens: 0, completionTokens: 1 } };
    },
    close() {
      closed += 1;
    },
  });
  const clock = { now: 20_000 };
  const scenario = await runAppBenchCancel({
    connect,
    model: "bench-model",
    options: { promptTokens: 512, maxTokens: 64, cancelAfterDeltas: 2 },
    clock: bacon(clock),
  });
  assert.equal(scenario.scenario, "cancellation");
  assert.equal(scenario.outcome, "cancelled");
  assert.equal(scenario.deltasObserved, 2);
  assert.equal(closed, 1);
  assert.ok(scenario.appElapsedMs >= 0);
  assert.ok((scenario.note ?? "").includes("keeper aborts"));
});

test("a request that completes past the cancel threshold is not a cancellation sample", async () => {
  const scenario = await runAppBenchCancel({
    connect: async () => stubControl([{ deltas: 1, usage: { promptTokens: 1, cachedPromptTokens: 0, completionTokens: 1 } }]),
    model: "bench-model",
    options: { promptTokens: 512, maxTokens: 64, cancelAfterDeltas: 4 },
    clock: bacon({ now: 30_000 }),
  });
  assert.equal(scenario.outcome, "completed_unexpectedly");
  assert.equal(scenario.deltasObserved, 1);
  assert.ok((scenario.note ?? "").includes("before reaching the cancel threshold (4 deltas)"));
  assert.ok(!(scenario.note ?? "").includes("completed after the cancel threshold"));
});

test("the receipt carries pair cells, medians and the workload disclosure", () => {
  const runs: AppBenchRun[] = [
    { label: "w run 1", residency: "cold", cachePolicy: "fresh_kv", promptSHA256: "a".repeat(64), appFirstTextMs: 30, appTotalMs: 100 },
    { label: "w follow-up 1", residency: "resident", cachePolicy: "reused_kv", followUp: true, promptSHA256: "b".repeat(64), appFirstTextMs: 20, appTotalMs: 80 },
    { label: "w run 2", residency: "resident", cachePolicy: "fresh_kv", promptSHA256: "c".repeat(64), appFirstTextMs: 40, appTotalMs: 120 },
  ];
  const receipt = buildAppBenchReceipt({
    model: "bench-model",
    options: { promptTokens: 512, maxTokens: 64, runs: 2, task: "summarize", workload: "w", pairs: true },
    runs,
    scenarioRuns: [],
    requestsServedBefore: 0,
    createdAt: "2026-10-12T00:00:00.000Z",
  });
  assert.equal(receipt.object, "orvlet.appBenchmark");
  assert.equal(receipt.engineRequestsServedBefore, 0);
  assert.ok((receipt.pairCells?.[0]?.note ?? "").includes("0 served requests"));
  assert.equal(receipt.summary?.medianAppFirstTextMs, 35);
  assert.equal(receipt.summary?.medianAppTotalMs, 110);
  assert.deepEqual(receipt.pairCells?.map((cell) => [cell.label, cell.runIndices]), [
    ["cold_fresh_kv", [0]],
    ["resident_fresh_kv", [2]],
    ["resident_reused_kv", [1]],
    ["cold_reused_kv", []],
  ]);
  assert.equal(receipt.workload.temperature, "0");
  assert.ok((receipt.workload.nonceScheme ?? "").includes("w run <n>"));
  assert.equal(receipt.scenarioRuns, undefined);
});

test("the model resolves from the loaded slot, and app-bench args parse", async () => {
  assert.equal(await resolveAppBenchModel(stubControl([]), "named-model"), "named-model");
  assert.equal(await resolveAppBenchModel(stubControl([])), "bench-model");
  const parsed = parseEngineDaemonArgs(["app-bench", "m", "--workload", "w", "--prompt-tokens", "512", "--max-tokens", "64", "--runs", "3", "--task", "copy", "--pairs", "--cancel-after-deltas", "4", "--output", "r.json"]);
  assert.ok(!("error" in parsed));
  if (!("error" in parsed)) {
    assert.equal(parsed.model, "m");
    assert.equal(parsed.workload, "w");
    assert.equal(parsed.promptTokens, 512);
    assert.equal(parsed.task, "copy");
    assert.equal(parsed.pairs, true);
    assert.equal(parsed.cancelAfterDeltas, 4);
    assert.equal(parsed.output, "r.json");
  }
  assert.ok("error" in parseEngineDaemonArgs(["app-bench", "--prompt-tokens", "15"]));
  assert.ok("error" in parseEngineDaemonArgs(["app-bench", "--task", "translate"]));
  assert.ok("error" in parseEngineDaemonArgs(["ls", "--pairs"]));
  assert.ok(APP_BENCH_FOLLOW_UP_LINE.length > 0);
});
