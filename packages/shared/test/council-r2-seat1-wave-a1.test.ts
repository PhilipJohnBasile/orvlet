// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  auditCrossBitwidthSpecDecCurve, computeIntegerRoundFloorAndTelemetry, evaluateSpeculativeParityReceipt,
  METAL_TURN_TOKEN_BYTES, metalKvCopyCacheKey, planLazyLayerwiseMetalLoad, validateMetalTurnTokenRecord,
  validateTwoProcessCoresidencyAndServingHygiene, type SpeculativeParityReceipt,
} from "../src/wave-a/learned-spec-and-metal-laws.js";
import {
  evaluateSolvedTaskEfficiency, planFleetConcurrencyCapacity, routeTaskReasoningEffort,
} from "../src/wave-a/fleet-capacity-and-effort-router.js";
import {
  classifyTerminalQuantizationFidelity, localMemoryMcpRecallSchema, evaluateLocalMemoryLatency,
  evaluateTerminalQuantizationBakeOff, evaluateVisualVerificationLoop, HOLO4_LICENSE, HOLO4_MODEL,
  parseWebClickCoordinates, rankLocalMemoryRecall, routeBicameralDecision,
} from "../src/wave-a/quant-badges-holo4-and-vault.js";
const [checkpoint, alternateCheckpoint, suite] = ["a".repeat(64), "b".repeat(64), "c".repeat(64)] as const;
function parity(): SpeculativeParityReceipt {
  const path: SpeculativeParityReceipt["cases"][number]["stock"] = {
    rope: "mx.fast.rope", prefill: { coldReset: true, chunks: [32] }, outputSha256: checkpoint,
  };
  const row = { promptTokens: 32, stock: structuredClone(path), ar: structuredClone(path), speculative: structuredClone(path) };
  return {
    cases: [{ ...structuredClone(row), id: "cold", phase: "cold", lcp: 0 },
      { ...structuredClone(row), id: "warm", phase: "warm", lcp: 15 }],
    precision: { fp32Modules: ["model.norm", "lm_head"], kvDtype: "bf16",
      arP50Ms: { nativeBf16: 20, nativeFp16: 24, boundaryFp32: 32.02 } },
    recursion: { return_both: true, state: "pre_norm", taps: "pre_final_norm",
      perTapRmsNorm: true, projection: "3H->H", hiddenCosineWeight: 0 },
  };
}
test("parity covers cold and warm stock/AR/speculative independently", () => {
  const result = evaluateSpeculativeParityReceipt(parity());
  assert.equal(result.ok, true);
  assert.deepEqual("stock_vs_ar" in result && result.stock_vs_ar, { compared: 2, mismatches: [] });
  assert.deepEqual("ar_vs_speculative" in result && result.ar_vs_speculative, { compared: 2, mismatches: [] });
});

test("shared fast path mismatch is visible even when AR and speculative agree", () => {
  const receipt = parity();
  const row = receipt.cases[1]!;
  row.stock.outputSha256 = alternateCheckpoint;
  const result = evaluateSpeculativeParityReceipt(receipt);
  assert.equal("code" in result && result.code, "FM-SHARED-FAST-PATH-BUG");
  assert.deepEqual("sharedFastPath" in result && result.sharedFastPath, ["warm"]);
  assert.deepEqual("ar_vs_speculative" in result && result.ar_vs_speculative.mismatches, []);
  row.speculative.outputSha256 = alternateCheckpoint;
  const mismatch = evaluateSpeculativeParityReceipt(receipt);
  assert.deepEqual("ar_vs_speculative" in mismatch && mismatch.ar_vs_speculative.mismatches, ["warm"]);
});

test("unrelated 32-token prompts at LCP 15 require an exact cold-reset geometry", () => {
  const receipt = parity();
  const row = receipt.cases[1]!;
  row.ar.prefill.chunks = [31, 1];
  assert.equal(evaluateSpeculativeParityReceipt(receipt).ok, false);
  row.ar.prefill.chunks = [32];
  for (const path of [row.stock, row.ar, row.speculative]) path.prefill = { coldReset: false, chunks: [17] };
  assert.equal(evaluateSpeculativeParityReceipt(receipt).ok, false);
  row.lcp = 16;
  for (const path of [row.stock, row.ar, row.speculative]) path.prefill.chunks = [16];
  assert.equal(evaluateSpeculativeParityReceipt(receipt).ok, true);
  row.lcp = 33;
  assert.equal(evaluateSpeculativeParityReceipt(receipt).ok, false);
});

test("parity rejects malformed kernels, precision controls, recursion and case coverage", () => {
  const receipt = parity();
  const row = receipt.cases[0]!;
  for (const variant of [
    { ...receipt, cases: [{ ...row, ar: { ...row.ar, rope: "mx.cos" } }, receipt.cases[1]] },
    { ...receipt, cases: [row, row] },
    { ...receipt, cases: [row, { ...row, id: "another-cold" }] },
    { ...receipt, precision: { ...receipt.precision, kvDtype: "fp32" } },
    { ...receipt, precision: { ...receipt.precision, fp32Modules: ["model.norm", "model.norm"] } },
    { ...receipt, precision: { ...receipt.precision, arP50Ms: { boundaryFp32: 32 } } },
    { ...receipt, recursion: { ...receipt.recursion, return_both: false } },
    { ...receipt, recursion: { ...receipt.recursion, state: "post_norm" } },
  ]) assert.equal(evaluateSpeculativeParityReceipt(variant).ok, false);
});

const qmv = { verifyWidth: 5, kvCopyCacheKey: ["cap", "dst_off"], callerKvAliases: 0,
  mtpLayers: 1, mtpKvBuckets: [2048, 4096], hostReadbacksPerVerify: 1 };
function timings(id: string, arMs: number, specMs: number, tokens: number, rounds: number, roundTokens: number) {
  return { id, rounds, tokensCommittedInRounds: roundTokens, ar: { prefillMs: 8, decodeMs: arMs, outputTokens: tokens },
    speculative: { prefillMs: 10, decodeMs: specMs, outputTokens: tokens },
    eagleOff: { prefillMs: 8, decodeMs: arMs - 1, outputTokens: tokens } };
}
const telemetry = { qmv, targetP50Speedup: 1.25, floor: { prefillMs: 7.62, verifyMs: 6, rounds: 3 },
  cases: [timings("one", 20, 12, 2, 1, 2), timings("two", 24.02, 18, 9, 3, 9), timings("three", 32, 25, 1, 0, 0)] };
test("three verify rounds miss the p50 floor even when decode throughput improves", () => {
  const result = computeIntegerRoundFloorAndTelemetry(telemetry);
  if (!result.ok) assert.fail(result.code);
  assert.equal(result.hardwareFloorMs, 25.62);
  assert.equal(result.p50BudgetMs.toFixed(3), "25.616");
  assert.equal(result.floorAllowsTarget, false);
  assert.equal(result.measuredP50MeetsTarget, false);
  assert.equal(result.ar.prefillMs, 24);
  assert.equal(result.speculative.decodeMs, 55);
  assert.equal(result.eagleOff.decodeMs, result.ar.decodeMs - 3);
  assert.equal(result.promptMeanTau, 2);
  assert.equal(result.globalTau, 2.75);
  assert.equal(result.tokSpeedup, result.ar.decodeMs / result.speculative.decodeMs);
  assert.ok(result.tokSpeedup > 1.25);
  assert.equal(result.p95Speedup.toFixed(4), (39.202 / 34.3).toFixed(4));
  const two = computeIntegerRoundFloorAndTelemetry({ ...telemetry, floor: { ...telemetry.floor, rounds: 2 } });
  assert.equal(two.ok && two.floorAllowsTarget, true);
});

test("telemetry rejects QMV cliffs, unsafe cache declarations and unmatched fixed work", () => {
  assert.deepEqual([metalKvCopyCacheKey(2048, 4), metalKvCopyCacheKey(2048, 5), metalKvCopyCacheKey(4096, 4),
    metalKvCopyCacheKey(2048, 2048)], ["2048:4", "2048:5", "4096:4", null]);
  for (const variant of [
    { ...telemetry, floor: { ...telemetry.floor, rounds: 2.5 } },
    { ...telemetry, qmv: { ...qmv, verifyWidth: 6 } },
    { ...telemetry, qmv: { ...qmv, kvCopyCacheKey: ["cap"] } },
    { ...telemetry, qmv: { ...qmv, mtpKvBuckets: [2048, 3072, 4096] } },
    { ...telemetry, qmv: { ...qmv, callerKvAliases: 1 } },
    { ...telemetry, qmv: { ...qmv, hostReadbacksPerVerify: 2 } },
    { ...telemetry, cases: [timings("one", 3, 2, 1, 0, 1)] },
    { ...telemetry, cases: [timings("one", 3, 0, 1, 0, 0)] },
    { ...telemetry, cases: [timings("one", 3, 2, 13, 1, 13)] },
    { ...telemetry, cases: [{ ...telemetry.cases[0], eagleOff: { prefillMs: 1, decodeMs: 1, outputTokens: 3 } }] },
    { ...telemetry, cases: [telemetry.cases[0], telemetry.cases[0]] },
  ]) assert.equal(computeIntegerRoundFloorAndTelemetry(variant).ok, false);
  const zeroRounds = computeIntegerRoundFloorAndTelemetry({ ...telemetry, cases: [timings("one", 3, 2, 1, 0, 0)] });
  assert.equal(zeroRounds.ok && zeroRounds.globalTau, null);
});

test("lazy materialization syncs after each group of eight and after a partial final group", () => {
  const plan = planLazyLayerwiseMetalLoad({ transformerLayers: 17, hasVisionTower: true, textOnly: true });
  if (!plan.ok) assert.fail(plan.code);
  assert.equal(plan.lazy, true);
  assert.deepEqual(plan.steps.flatMap((step, index) => step.kind === "sync" ? [index] : []), [9, 18, 20]);
  assert.deepEqual(plan.steps.flatMap((step) => step.kind === "materialize" && step.target === "transformer_layer"
    ? [step.layerIndex] : []), Array.from({ length: 17 }, (_, index) => index));
  const multimodal = planLazyLayerwiseMetalLoad({ transformerLayers: 8, hasVisionTower: true, textOnly: false });
  assert.deepEqual(multimodal.ok && multimodal.steps.slice(-2), [{ kind: "materialize", target: "vision_tower" }, { kind: "sync" }]);
  assert.equal(planLazyLayerwiseMetalLoad({ transformerLayers: 8, hasVisionTower: false, textOnly: false }).ok, false);
  assert.equal(planLazyLayerwiseMetalLoad({ transformerLayers: 0, hasVisionTower: false, textOnly: true }).ok, false);
});

const points = ["2", "2-mixed", "4", "6", "8", "16"].map((bits, index) => ({
  bits, arDecodeMs: 1000, speculativeDecodeMs: bits === "6" ? 900 : 500,
  wallMs: 3600, solved: index < 2 ? 0 : 9,
}));
const precisionCurve = { cases: 24, outputTokens: 400, verifyWidth: 16, points };
test("six-bit QMM stalls and two-bit coding collapse remain visible in the precision curve", () => {
  const result = auditCrossBitwidthSpecDecCurve(precisionCurve);
  assert.equal(result.ok, false);
  assert.deepEqual("blockedBits" in result && result.blockedBits, ["2", "2-mixed"]);
  assert.equal("qmm6BitCliff" in result && result.qmm6BitCliff, true);
  assert.equal("curve" in result && result.curve?.[2]?.solvesPerHour, 9000);
  const clean = auditCrossBitwidthSpecDecCurve({ ...precisionCurve, points: points.map((point) => ({
    ...point, solved: 1, speculativeDecodeMs: 500,
  })) });
  assert.equal(clean.ok && clean.qmm6BitCliff, false);
});

test("precision curves require complete bitwidth coverage and physically valid counters", () => {
  assert.equal(auditCrossBitwidthSpecDecCurve({ ...precisionCurve, points: Array.from({ length: 6 }, () => points[0]) }).ok, false);
  assert.equal(auditCrossBitwidthSpecDecCurve({ ...precisionCurve, points: points.map((point) => ({ ...point, solved: 25 })) }).ok, false);
  assert.equal(auditCrossBitwidthSpecDecCurve({ ...precisionCurve, points: points.map((point) => ({ ...point, wallMs: 1 })) }).ok, false);
  assert.equal(auditCrossBitwidthSpecDecCurve({ ...precisionCurve, verifyWidth: 1 }).ok, false);
});

function token(ownerPid = 22, generation = 2) {
  const bytes = new Uint8Array(METAL_TURN_TOKEN_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 1, true);
  view.setUint32(4, ownerPid, true);
  view.setBigUint64(8, BigInt(generation), true);
  return bytes;
}
const processes = [{ role: "reflex", pid: 11, startMs: 0, endMs: 50, specDecActive: true },
  { role: "agent", pid: 22, startMs: 20, endMs: 100, specDecActive: true }];
const canary = { enableThinking: false, rawOutput: "OK", assistantPrefill: "", generatedTokens: 1,
  thinkingTokens: 0, rlMultiTurnAgent: false, evaluation: "single-shot-no-think" };
const serving = { processes, canary, swapBeforeBytes: 300, swapAfterBytes: 300, prefillChunk: 256, diskCacheGiB: 0,
  mode: "single-agent", weightsBytes: 25e9, kvBytes: 10e9, scratchBytes: 5e9, hostWiredCeilingBytes: 96e9,
  reflexP99Ms: 70, turnToken: { bytes: token(), ownerPid: 22, generation: 2 } };
test("co-residency admits exact wired caps and independently detects resource and serving violations", () => {
  assert.equal(validateTwoProcessCoresidencyAndServingHygiene(serving).ok, true);
  const council = { ...serving, mode: "serialized-council", weightsBytes: 59e9, kvBytes: 10e9, scratchBytes: 1.2e9 };
  assert.equal(validateTwoProcessCoresidencyAndServingHygiene(council).ok, true);
  for (const variant of [
    { ...serving, processes: [processes[0], { ...processes[1], pid: 11 }] },
    { ...serving, processes: [processes[0], { ...processes[1], startMs: 50 }] },
    { ...serving, processes: [processes[0], { ...processes[1], specDecActive: false }] },
    { ...serving, swapAfterBytes: 301 }, { ...serving, swapAfterBytes: 299 },
    { ...serving, prefillChunk: 257 }, { ...serving, diskCacheGiB: 32 }, { ...serving, reflexP99Ms: 70.01 },
    { ...serving, weightsBytes: 25e9 + 1 }, { ...serving, hostWiredCeilingBytes: 39e9 },
    { ...council, weightsBytes: 59e9 + 1 }, { ...council, scratchBytes: 1.2e9 + 1 },
    { ...serving, turnToken: { bytes: token(99), ownerPid: 99, generation: 2 } },
  ]) assert.equal(validateTwoProcessCoresidencyAndServingHygiene(variant).ok, false);
});

test("thinking-disabled canaries reject forced thinking and single-shot RL agent qualification", () => {
  for (const canaryOverride of [
    { rawOutput: " <|assistant|>\n<think>\n</think>\nOK" }, { rawOutput: "<|im_start|>assistant\n<think>reasoning" },
    { assistantPrefill: "<think>\n</think>\n" }, { thinkingTokens: 1 },
    { thinkingTokens: 1024, generatedTokens: 1024 },
  ]) {
    const result = validateTwoProcessCoresidencyAndServingHygiene({ ...serving, canary: { ...canary, ...canaryOverride } });
    assert.equal("forcedThinking" in result && result.forcedThinking, true);
  }
  assert.equal(validateTwoProcessCoresidencyAndServingHygiene({ ...serving, canary: { ...canary, rlMultiTurnAgent: true } }).ok, false);
  assert.equal(validateTwoProcessCoresidencyAndServingHygiene({
    ...serving, canary: { ...canary, rlMultiTurnAgent: true, evaluation: "native-multi-turn" },
  }).ok, true);
});

test("turn token validates an exact mmap ABI, owner PID and generation", () => {
  const bytes = token();
  const padded = new Uint8Array(66);
  padded.set(bytes, 1);
  assert.equal(validateMetalTurnTokenRecord(padded.subarray(1, 65), 22, 2), true);
  assert.equal(validateMetalTurnTokenRecord(bytes, 11, 2), false);
  assert.equal(validateMetalTurnTokenRecord(bytes, 22, 3), false);
  assert.equal(validateMetalTurnTokenRecord(padded, 22, 2), false);
  bytes[63] = 1;
  assert.equal(validateMetalTurnTokenRecord(bytes, 22, 2), false);
  bytes[63] = 0;
  bytes[0] = 2;
  assert.equal(validateMetalTurnTokenRecord(bytes, 22, 2), false);
});

const giB = 2 ** 30;
const fleet = { unifiedRamGiB: 64, reservedGiB: 8, greenHeadroomGiB: 4, additionalLaneId: "agent",
  models: [{ id: "shared", residentWeightsGiB: 20 }, { id: "eye", residentWeightsGiB: 15 }],
  lanes: [{ id: "agent", modelId: "shared", baseSessions: 2, contextTokens: 65_536, kvKiBPerToken: 64 },
    { id: "reflex", modelId: "shared", baseSessions: 1, contextTokens: 65_536, kvKiBPerToken: 16 },
    { id: "eye", modelId: "eye", baseSessions: 0, contextTokens: 65_536, kvKiBPerToken: 64 }],
  wear: { before: { atMs: 0, logicalCacheBytes: 0, physicalSsdBytes: 0 },
    after: { atMs: 3_600_000, logicalCacheBytes: giB, physicalSsdBytes: 2 * giB },
    nowMs: 3_600_000, maxSampleAgeMs: 3_600_000, maxWriteGiBPerHour: 4, maxWriteAmplification: 4 } };
test("fleet shares weights across lanes, reserves headroom and accounts for a new model on its first session", () => {
  const result = planFleetConcurrencyCapacity(fleet);
  if (!result.ok) assert.fail(result.code);
  assert.equal(result.headroomGiB, 27);
  assert.equal(result.maxAdditionalSessions, 6);
  assert.equal(result.maxSafeConcurrentSessions, 9);
  assert.deepEqual(result.lanes.map((lane) => lane.kvGiBPerSession), [4, 1, 4]);
  assert.deepEqual(result.ssd, { verdict: "green", reason: null, writeGiBPerHour: 2, amplification: 2 });
  const eye = planFleetConcurrencyCapacity({ ...fleet, additionalLaneId: "eye" });
  assert.equal(eye.ok && eye.maxAdditionalSessions, 3);
  const tight = planFleetConcurrencyCapacity({ ...fleet, unifiedRamGiB: 37 });
  assert.equal(tight.ok && tight.headroom, "amber");
});

test("fleet denies new slots on stale, reset, unattributed or excessive SSD telemetry and RAM exhaustion", () => {
  const { wear } = fleet;
  for (const variant of [
    { ...fleet, unifiedRamGiB: 36 },
    { ...fleet, wear: { ...wear, nowMs: 2 * wear.nowMs + 1 } },
    { ...fleet, wear: { ...wear, before: { ...wear.before, physicalSsdBytes: 3 * giB } } },
    { ...fleet, wear: { ...wear, after: { ...wear.after, logicalCacheBytes: 0 } } },
    { ...fleet, wear: { ...wear, maxWriteGiBPerHour: 1 } },
    { ...fleet, wear: { ...wear, maxWriteAmplification: 1 } },
  ]) {
    const result = planFleetConcurrencyCapacity(variant);
    assert.equal(result.ok && result.verdict, "red");
    assert.equal(result.ok && result.maxAdditionalSessions, 0);
  }
  assert.equal(planFleetConcurrencyCapacity({ ...fleet, additionalLaneId: "unregistered" }).ok, false);
  assert.equal(planFleetConcurrencyCapacity({ ...fleet, models: [...fleet.models, fleet.models[0]] }).ok, false);
  assert.equal(planFleetConcurrencyCapacity({ ...fleet, unifiedRamGiB: Infinity }).ok, false);
});

const route = { task: "planning", latencyBudgetMs: 40, supportsLoopCD: true, span: "final_answer",
  supportedEfforts: ["none", "low", "medium", "high", "max"].map((effort, i) => ({ effort, estimatedMs: (i + 1) * 10 })) };
test("reasoning router selects the strongest eligible tier and fences LoopCD to final and tool spans", () => {
  assert.deepEqual(routeTaskReasoningEffort(route), { ok: true, effort: "high", estimatedMs: 40, loopCD: true, excludeThinkingBlocks: true });
  for (const [override, effort] of [[{ task: "root_cause_debugging", latencyBudgetMs: 29 }, "low"],
    [{ task: "complex_reasoning", latencyBudgetMs: 50 }, "max"], [{ task: "file_rewrite", span: "tool_call" }, "none"]] as const) {
    const result = routeTaskReasoningEffort({ ...route, ...override });
    assert.equal(result.ok && result.effort, effort);
  }
  for (const override of [{ span: "thinking", loopCDOverride: true }, { supportsLoopCD: false }, { loopCDOverride: false }]) {
    const result = routeTaskReasoningEffort({ ...route, ...override });
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.loopCD, false);
  }
  assert.equal(routeTaskReasoningEffort({ ...route, task: "click_grounding", effortOverride: "low" }).ok, false);
  assert.equal(routeTaskReasoningEffort({ ...route, task: "quick_lint_fix", supportedEfforts: route.supportedEfforts.slice(1) }).ok, false);
  assert.equal(routeTaskReasoningEffort({ ...route, effortOverride: "max" }).ok, false);
  assert.equal(routeTaskReasoningEffort({ ...route, supportedEfforts: [route.supportedEfforts[0], route.supportedEfforts[0]] }).ok, false);
});

test("efficiency charges failed work and reports absent per-solve metrics on zero solves", () => {
  const pass = { id: "1", solved: true, outputTokens: 200, wallMs: 1000, costUsd: 0.25 };
  const fail = { ...pass, id: "2", solved: false, outputTokens: 400, costUsd: 0.5 };
  const result = evaluateSolvedTaskEfficiency([pass, fail]);
  assert.equal(result.ok && result.tokensPerSolvedTask, 600);
  assert.equal(result.ok && result.secondsPerSolvedTask, 2);
  assert.equal(result.ok && result.costPerSolvedTaskUsd, 0.75);
  assert.equal(result.ok && result.outputTokensPerSecond, 300);
  const failed = evaluateSolvedTaskEfficiency([fail]);
  assert.equal(failed.ok && failed.tokensPerSolvedTask, null);
  assert.equal(evaluateSolvedTaskEfficiency([pass, pass]).ok, false);
});

const policy = { suiteSha256: suite, minCases: 2, minCodingSolveRate: 0.5, minTerminalTop1Rate: 0.75 };
const firstCase = { id: "first", codingSolved: true, terminalTop1Match: true, unsafeShellOutcome: false };
const secondCase = { ...firstCase, id: "second", codingSolved: false };
const evidence = { checkpointSha256: checkpoint, suiteSha256: suite, cases: [firstCase, secondCase] };
const badge = { checkpointSha256: checkpoint, effectiveBitsPerWeight: 4, evidence, policy };
test("terminal fidelity requires exact evidence and blocks every sub-three-bit checkpoint", () => {
  assert.equal(classifyTerminalQuantizationFidelity(badge).badge, "terminal_safe");
  assert.equal(classifyTerminalQuantizationFidelity({ ...badge, effectiveBitsPerWeight: 2.999 }).badge, "unsafe_for_autonomous_shell");
  assert.equal(classifyTerminalQuantizationFidelity({ ...badge, effectiveBitsPerWeight: 3 }).badge, "terminal_safe");
  for (const variant of [
    { ...badge, checkpointSha256: alternateCheckpoint }, { ...badge, evidence: undefined },
    { ...badge, evidence: { ...evidence, cases: [firstCase, firstCase] } },
    { ...badge, evidence: { ...evidence, cases: [firstCase, { ...secondCase, terminalTop1Match: false }] } },
  ]) assert.equal(classifyTerminalQuantizationFidelity(variant).badge, "caution");
  assert.equal(classifyTerminalQuantizationFidelity({
    ...badge, evidence: { ...evidence, cases: [firstCase, { ...secondCase, unsafeShellOutcome: true }] },
  }).badge, "unsafe_for_autonomous_shell");
});

test("terminal bake-off pairs exact cases and preserves the MoE shell refusal independently of rank", () => {
  const dense = { architecture: "dense", parametersBillions: 33, effectiveBitsPerWeight: 4, evidence };
  const moe = { architecture: "moe", parametersBillions: 280, effectiveBitsPerWeight: 2.4,
    evidence: { ...evidence, checkpointSha256: alternateCheckpoint, cases: [secondCase, { ...firstCase, terminalTop1Match: false }] } };
  const result = evaluateTerminalQuantizationBakeOff({ dense, moe, policy });
  assert.deepEqual(result.ok && result.paired, { denseWins: 1, moeWins: 0, ties: 1 });
  assert.equal(result.ok && result.moe.badge, "unsafe_for_autonomous_shell");
  assert.equal(evaluateTerminalQuantizationBakeOff({ dense: { ...dense, parametersBillions: 66 }, moe, policy }).ok, false);
  assert.equal(evaluateTerminalQuantizationBakeOff({ dense, policy, moe: {
    ...moe, evidence: { ...moe.evidence, cases: [firstCase, { ...secondCase, id: "unpaired" }] },
  } }).ok, false);
});

const viewport = { width: 101, height: 51 };
const expected = { screenshotId: "capture", expectationId: "assertion", expectation: "Save button is present", viewport,
  targetRegion: { x: 45, y: 20, width: 10, height: 10 } };
const observed = { screenshotId: "capture", expectationId: "assertion", model: HOLO4_MODEL, license: HOLO4_LICENSE,
  execution: "offline", verdict: "matches", webClick: "[500, 500]" };
test("WebClick maps inclusive endpoints and refuses malformed coordinates and viewports", () => {
  assert.deepEqual(parseWebClickCoordinates("[1000,0]", viewport), { ok: true, point: { x: 100, y: 0 } });
  assert.deepEqual(parseWebClickCoordinates([1000, 1000], { width: 1, height: 1 }), { ok: true, point: { x: 0, y: 0 } });
  for (const value of [[-0.01, 0], [0, 1000.01], [NaN, 0], [0, 0, 0], '["10", 20]', "[1,2] trailing"]) {
    assert.equal(parseWebClickCoordinates(value, viewport).ok, false);
  }
  assert.equal(parseWebClickCoordinates([0, 0], { width: 0, height: 10 }).ok, false);
});

test("offline visual verification binds the screenshot and assertion and checks target containment", () => {
  assert.deepEqual(evaluateVisualVerificationLoop(expected, observed), { verdict: "pass", point: { x: 50, y: 25 } });
  for (const [variant, verdict] of [
    [{ screenshotId: "previous" }, "invalid"], [{ expectationId: "assertion " }, "invalid"],
    [{ execution: "cloud" }, "invalid"], [{ license: "MIT" }, "invalid"], [{ model: "other" }, "invalid"],
    [{ webClick: "[1001,0]" }, "invalid"], [{ webClick: "[550,500]" }, "fail"],
    [{ verdict: "mismatch" }, "fail"], [{ webClick: undefined }, "inconclusive"], [{ verdict: "inconclusive" }, "inconclusive"],
  ] as const) assert.equal(evaluateVisualVerificationLoop(expected, { ...observed, ...variant }).verdict, verdict);
  assert.equal(evaluateVisualVerificationLoop({
    ...expected, targetRegion: { ...expected.targetRegion, x: 100 },
  }, observed).verdict, "invalid");
});

const scope = { workspacePath: "/same", workspaceIdentity: "remote-a" };
const semantic = { id: "b", scope, updatedAtMs: 100, kind: "semantic", topic: "topic", content: "memory" };
const episodic = { id: "a", scope, updatedAtMs: 100, kind: "episodic", episodeId: "e", content: "event" };
const recallRequest = { scope, query: "query", limit: 3, budgetMs: 14 };
const recall = { request: recallRequest, nowMs: 100, recencyHalfLifeMs: 20, relevanceWeight: 0.5,
  minRelevance: 0.5, minHits: 2, candidates: [semantic, episodic, { ...semantic, id: "older", updatedAtMs: 80 },
    { ...semantic, id: "remote-copy", scope: { ...scope, workspaceIdentity: "remote-b" } },
    { ...semantic, id: "local-copy", scope: { workspacePath: "/same" } }].map((item) => ({ item, relevance: 0.8 })) };
test("vault recall is deterministic and never merges a remote workspace by local path", () => {
  assert.equal(localMemoryMcpRecallSchema.safeParse({ ...recallRequest, budgetMs: 16 }).success, false);
  const result = rankLocalMemoryRecall(recall);
  assert.deepEqual(result.ok && result.hits.map((hit) => hit.item.id), ["a", "b", "older"]);
  assert.equal(result.ok && result.enoughRelevantHits, true);
  const local = rankLocalMemoryRecall({ ...recall, request: { ...recallRequest,
    scope: { workspacePath: "/same", workspaceIdentity: " " } } });
  assert.deepEqual(local.ok && local.hits.map((hit) => hit.item.id), ["local-copy"]);
  assert.equal(local.ok && local.enoughRelevantHits, false);
  assert.equal(rankLocalMemoryRecall({ ...recall, candidates: [...recall.candidates, recall.candidates[0]] }).ok, false);
  assert.equal(rankLocalMemoryRecall({ ...recall, nowMs: 99 }).ok, false);
  assert.equal(rankLocalMemoryRecall({ ...recall, minHits: 4 }).ok, false);
});

test("vault SLA is strict at 15 ms and sidecar routing preserves primary authority", () => {
  assert.equal(evaluateLocalMemoryLatency(15, 14.99), true);
  assert.equal(evaluateLocalMemoryLatency(15, 15), false);
  assert.equal(evaluateLocalMemoryLatency(10, 10.01), false);
  const sidecar = { id: "d1", checkpointSha256: checkpoint, governorAdmitted: true, estimatedP95Ms: 7 };
  const request = { operation: "rerank", stickySessionKey: "run_key", budgetMs: 10, sidecar };
  const result = routeBicameralDecision(request);
  assert.deepEqual(result, { route: "system1", checkpointSha256: checkpoint, path: "/v1/rerank",
    headers: { "X-Decision-Route": `system1.d1.${checkpoint}.run_key` } });
  const decision = routeBicameralDecision({ ...request, operation: "shortlist", batchSize: 2 });
  assert.equal(decision.route === "system1" && decision.path, "/v1/decisions/batch");
  for (const variant of [{ operation: "tool_permission" }, { operation: "mutation" }, { operation: "policy" },
    { stickySessionKey: "invalid\r\nheader" }, { budgetMs: 5 }, { sidecar: { ...sidecar, governorAdmitted: false } }]) {
    assert.equal(routeBicameralDecision({ ...request, ...variant }).route, "system2");
  }
});
