// Run with: pnpm exec tsx --test tests/model-run-plan.row2760.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { planModelRun, type PlanModel, type PlanVariant } from "../packages/shared/src/model-run-plan.ts";
import { measuredQuantFamilySchema } from "../packages/shared/src/measured-quant-choice.ts";

const GIB = 1024 ** 3;
const mac = { totalMemoryBytes: 128 * GIB, freeDiskBytes: 2000 * GIB };
const v = (name: string, quantization: string, gb: number, extra: Partial<PlanVariant> = {}): PlanVariant => ({ name, format: "mlx", quantization, totalBytes: gb * GIB, kvBytes: 2 * GIB, ...extra });

test("a model that fits runs resident and the measured quant family picks the variant", () => {
  const family = measuredQuantFamilySchema.parse({
    family: "F", measuredOn: { chip: "M5 Max", ramBytes: 128 * GIB, date: "2026-10-31" }, limits: "x",
    runs: [
      { repositoryId: "o/m-4", quantization: "4-bit", sizeBytes: 20 * GIB, decodeTokensPerSecond: 87.4, codingPassed: 4, codingTotal: 4, receipt: "r" },
      { repositoryId: "o/m-6", quantization: "6-bit", sizeBytes: 29 * GIB, decodeTokensPerSecond: 84.5, codingPassed: 4, codingTotal: 4, receipt: "r" },
    ],
  });
  const model: PlanModel = { repositoryId: "o/m", mixtureOfExperts: true, activeParameters: 3e9, variants: [v("4", "4-bit", 20), v("6", "6-bit", 29), v("8", "8-bit", 38)] };
  const plan = planModelRun(model, mac, { family, measured: [{ repositoryId: "o/m", quantization: "4-bit", tokensPerSecond: 87.4, machine: "M5 Max", residency: "resident" }] });
  assert.equal(plan.residency, "resident");
  assert.equal(plan.variant?.quantization, "4-bit");
  assert.equal(plan.streamsExpertsFromSsd, false);
  assert.equal(plan.speed.kind, "measured");
  assert.equal(plan.loadOptions?.expectResidency, "resident");
});

test("a mixture of experts larger than memory streams when dense weights and one expert layer fit", () => {
  const big = v("iq1", "IQ1_S", 227, { format: "gguf", denseBytes: 19 * GIB, routedExpertBytes: 208 * GIB, largestLayerExpertBytes: 3 * GIB });
  const model: PlanModel = { repositoryId: "o/big", mixtureOfExperts: true, streamingRoute: "gguf-moe", activeParameters: 52e9, variants: [big] };
  const without = planModelRun(model, mac);
  assert.equal(without.residency, "streaming-routed-experts");
  assert.equal(without.streamsExpertsFromSsd, true);
  assert.equal(without.speed.kind, "unknown");
  const withSsd = planModelRun(model, mac, { ssdReadBytesPerSecond: 5e9, machine: "M5 Max" });
  assert.equal(withSsd.speed.kind, "unknown");
  assert.equal(withSsd.speed.decodeTokensPerSecond, undefined);
  assert.doesNotMatch(withSsd.speed.basis, /At most|Cache hits can only/u);
  for (const rate of [0, -1, Infinity, NaN]) {
    const speed = planModelRun(model, mac, { ssdReadBytesPerSecond: rate }).speed;
    assert.equal(speed.kind, "unknown");
    assert.equal(speed.decodeTokensPerSecond, undefined);
  }
  const measured = planModelRun(model, mac, { measured: [{ repositoryId: "o/big", quantization: "IQ1_S", tokensPerSecond: 0.45, machine: "M5 Max", residency: "streaming-routed-experts" }] });
  assert.equal(measured.speed.kind, "measured");
  assert.equal(measured.speed.decodeTokensPerSecond, 0.45);
});

test("a dense model larger than memory, a missing layout, a tiny budget and a full disk are not promised", () => {
  const dense: PlanModel = { repositoryId: "o/dense", mixtureOfExperts: false, variants: [v("d", "4-bit", 200)] };
  assert.equal(planModelRun(dense, mac).residency, "cannot-run");
  const noLayout: PlanModel = { repositoryId: "o/moe", mixtureOfExperts: true, streamingRoute: "gguf-moe", variants: [v("m", "Q4_K_M", 300, { format: "gguf" })] };
  assert.equal(planModelRun(noLayout, mac).residency, "unknown");
  const moe: PlanModel = { repositoryId: "o/moe", mixtureOfExperts: true, streamingRoute: "gguf-moe", variants: [v("m", "Q4_K_M", 300, { format: "gguf", denseBytes: 90 * GIB, largestLayerExpertBytes: 20 * GIB })] };
  assert.equal(planModelRun(moe, { ...mac, budgetBytes: 100 * GIB }).residency, "cannot-run");
  assert.equal(planModelRun({ repositoryId: "o/m", mixtureOfExperts: false, variants: [v("a", "4-bit", 20)] }, { ...mac, freeDiskBytes: 25 * GIB }).residency, "cannot-run");
  assert.equal(planModelRun({ repositoryId: "o/m", mixtureOfExperts: false, variants: [] }, mac).residency, "unknown");
  const unlisted: PlanModel = { repositoryId: "o/u", mixtureOfExperts: undefined, variants: [v("u", "Q4_K_M", 300, { format: "gguf" })] };
  const unlistedPlan = planModelRun(unlisted, mac);
  assert.equal(unlistedPlan.residency, "unknown");
  assert.match(unlistedPlan.lines.join(" "), /not known until its file headers/u);
});

test("speed between two measured quantizations is calibrated, outside them it is unknown", () => {
  const model: PlanModel = { repositoryId: "o/m", mixtureOfExperts: false, variants: [v("5", "5-bit", 25)] };
  const cal = { measured: [
    { repositoryId: "o/m", quantization: "4-bit", tokensPerSecond: 87.4, machine: "M5 Max", residency: "resident" as const },
    { repositoryId: "o/m", quantization: "6-bit", tokensPerSecond: 84.5, machine: "M5 Max", residency: "resident" as const },
  ] };
  const inside = planModelRun(model, mac, cal);
  assert.equal(inside.speed.kind, "calibrated");
  assert.equal(inside.speed.decodeTokensPerSecond, 84.5);
  const outside = planModelRun({ ...model, variants: [v("8", "8-bit", 38)] }, mac, cal);
  assert.equal(outside.speed.kind, "unknown");
});


test("forecast, fit and saved plan agree at the actual governor and include the complete allowance", () => {
  const model: PlanModel = { repositoryId: "o/m", mixtureOfExperts: false,
    variants: [v("m", "4-bit", 4, { kvBytes: GIB, contextTokens: 4096, downloadBytes: 6 * GIB })] };
  const plan = planModelRun(model, { ...mac, budgetBytes: 7 * GIB });
  assert.equal(plan.residency, "cannot-run");
  assert.equal(plan.fit?.verdict, "cannot-run");
  assert.equal(plan.loadOptions, undefined);
  assert.equal(plan.memory?.requiredBytes, 8 * GIB);
  assert.equal(plan.memory?.runtimeAllowanceBytes, 3 * GIB);
  assert.match(plan.lines.join(" "), /governor|budget/u);
  assert.doesNotMatch(plan.lines.join(" "), /loaded of 128/u);
  const enough = planModelRun(model, { ...mac, budgetBytes: 8 * GIB });
  assert.equal(enough.residency, "resident"); assert.equal(enough.fit?.verdict, "in-memory");
  assert.equal(enough.loadOptions?.budgetBytes, 8 * GIB);
  assert.equal(enough.fit?.residentBytes, enough.memory?.requiredBytes);
  assert.equal(enough.fit?.diskNeedBytes, 16 * GIB);
});

test("missing or malformed KV never establishes a runnable intent or speed", () => {
  for (const kvBytes of [undefined, NaN, -1, Infinity]) {
    const model: PlanModel = { repositoryId: "o/m", mixtureOfExperts: false, variants: [v("m", "4-bit", 1, { kvBytes })] };
    const plan = planModelRun(model, mac, { measured: [{ repositoryId: "o/m", quantization: "4-bit", tokensPerSecond: 50, machine: "Mac", residency: "resident" }] });
    assert.equal(plan.residency, "unknown"); assert.equal(plan.fit?.verdict, "unknown");
    assert.equal(plan.loadOptions, undefined); assert.equal(plan.speed.kind, "unknown");
    assert.equal(plan.memory?.requiredBytes, undefined); assert.match(plan.lines.join(" "), /KV.*unknown/u);
  }
  assert.equal(planModelRun({ repositoryId: "o/zero", mixtureOfExperts: false, variants: [v("m", "4-bit", 1, { kvBytes: 0 })] }, mac).residency, "resident");
});
