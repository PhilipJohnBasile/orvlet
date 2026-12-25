import assert from "node:assert/strict";
import test from "node:test";
import { hostOrvletEngineRequestSchema } from "../packages/shared/src/orvlet-engine.ts";
import { orvletEngineBenchmarkSettingsSchema } from "../packages/shared/src/orvlet-engine-benchmark-receipt.ts";
import { modelPlanCalibrationPointSchema } from "../packages/shared/src/model-plan-calibration.ts";
import { planModelRun, type MeasuredDecode } from "../packages/shared/src/model-run-plan.ts";
import { answerOrvletEngineRequest } from "../packages/desktop/src/main/orvletEngineRequests.ts";
import { installNodeOfflineGuard } from "../packages/shared/src/node/offline-guard.ts";
import type { OrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
const GIB = 1024 ** 3;
const target = { source: "huggingface" as const, repository: "owner/target", revision: "a".repeat(40) };
const request = { type: "orvlet-engine-request" as const, requestId: "00000000-0000-4000-8000-000000000001", operation: "benchmark" as const, planCalibration: target };
test("calibration admits only an exact metadata identity on the existing benchmark command", () => {
  assert.equal(hostOrvletEngineRequestSchema.safeParse(request).success, true);
  assert.equal(orvletEngineBenchmarkSettingsSchema.safeParse({ planCalibration: target }).success, true);
  for (const bad of [{ revision: "main" }, { repository: "../target" }, { source: "modelscope" }, { path: "/tmp/x" }, { command: "run" }]) {
    assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...request, planCalibration: { ...target, ...bad } }).success, false);
  }
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...request, operation: "modelDetails" }).success, false);
  for (const changed of [{ promptTokens: 32 }, { pairs: true }, { workload: "changed" }]) {
    assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...request, ...changed }).success, false);
    assert.equal(orvletEngineBenchmarkSettingsSchema.safeParse({ planCalibration: target, ...changed }).success, false);
  }
  const point = { ...target, originRepository: "owner/source", originRevision: "b".repeat(40), method: "qwen3-quantization-transfer-v1",
    tokensPerSecond: 120, contextTokens: 4096, kvBits: 16, budgetBytes: 32 * GIB, machine: "Test Mac", measuredAt: "2026-11-18",
    sourceRawMedian: 100, sourceReferenceMedian: 50, targetReferenceMedian: 60 };
  assert.equal(modelPlanCalibrationPointSchema.safeParse(point).success, true);
  assert.equal(modelPlanCalibrationPointSchema.safeParse({ ...point, tokensPerSecond: Infinity }).success, false);
});
test("calibration never becomes a target measurement and matches context/governor before use", () => {
  const point: MeasuredDecode = { repositoryId: "owner/target", quantization: "8-bit", variantName: "owner/target", contextTokens: 4096,
    kvBits: 16, budgetBytes: 32 * GIB, residency: "resident", tokensPerSecond: 120, machine: "Test Mac", basis: "Calibrated experimental estimate." };
  const model = { repositoryId: point.repositoryId, mixtureOfExperts: false, variants: [{ name: point.repositoryId, format: "mlx" as const,
    quantization: "8-bit", totalBytes: GIB, kvBytes: GIB, contextTokens: 4096 }] };
  const mac = { totalMemoryBytes: 128 * GIB, budgetBytes: 32 * GIB, freeDiskBytes: 100 * GIB };
  assert.equal(planModelRun(model, mac, { calibrated: [point] }).speed.kind, "calibrated");
  for (const bad of [{ contextTokens: 8192 }, { kvBits: 8 }, { budgetBytes: 16 * GIB }, { repositoryId: "other/model" }, { variantName: "other" }, { tokensPerSecond: NaN }]) {
    assert.equal(planModelRun(model, mac, { calibrated: [{ ...point, ...bad }] }).speed.kind, "unknown");
  }
  assert.equal(planModelRun(model, mac, { calibrated: [point], measured: [{ ...point, tokensPerSecond: 130 }] }).speed.kind, "measured");
});
test("Main forwards the strict target, while offline blocks metadata calibration without blocking ordinary benchmark", async () => {
  let offline = false, calls = 0, forwarded: unknown;
  installNodeOfflineGuard({ processLabel: "calibration-test", state: { isOffline: () => offline, auditEnabled: () => false,
    ready: Promise.resolve(), onChange: () => () => {}, async refresh() {}, close() {} } });
  const state = { process: "running", generation: 1 };
  const supervisor = { state: () => state, async benchmark(settings: unknown) { calls++; forwarded = settings; return { state, receipt: {} }; } } as unknown as OrvletEngineSupervisor;
  const result = await answerOrvletEngineRequest(supervisor, request); assert.equal(result.ok, true); assert.deepEqual(forwarded, { planCalibration: target });
  offline = true;
  try {
    assert.equal((await answerOrvletEngineRequest(supervisor, request)).ok, false); assert.equal(calls, 1);
    assert.equal((await answerOrvletEngineRequest(supervisor, { ...request, planCalibration: undefined })).ok, true); assert.equal(calls, 2);
  } finally { offline = false; }
});
