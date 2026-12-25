import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { ServiceProvider } from "../src/hooks/useServices.js";
import type { IServiceAccessor } from "@orvlet/services";
import type { OrvletEngineModelDetails } from "@orvlet/shared";
import { ModelRunPlan } from "../src/settings/model-library/ModelRunPlan.js";
import { ModelPlanCalibrationAction } from "../src/settings/model-library/ModelPlanCalibrationAction.js";
void testDom;
const GIB = 1024 ** 3;
const details: OrvletEngineModelDetails = { id: "owner/target", revision: "a".repeat(40), source: "huggingface", format: "mlx", gated: "false",
  license: { id: "apache-2.0", category: "permissive", summary: "Permissive.", requiresAcceptance: false }, files: [], variants: [], capabilities: [],
  totalBytes: GIB, quantization: "8-bit", contextTokens: 40960, shape: { layers: 28, kvHeads: 8, headSize: 128 },
  planCalibrationShape: { profile: "qwen3-0.6b-bf16-g64-v1", bits: 8 }, measuredPlanGeneration: 2 };
const point = { source: "huggingface" as const, repository: details.id, revision: details.revision, originRepository: "owner/baseline", originRevision: "b".repeat(40),
  method: "qwen3-quantization-transfer-v1" as const, tokensPerSecond: 120, contextTokens: 4096 as const, kvBits: 16 as const,
  budgetBytes: 32 * GIB, machine: "Test Mac", measuredAt: "2026-11-18", sourceRawMedian: 100, sourceReferenceMedian: 50, targetReferenceMedian: 60 };
test("calibrated speed is distinct, generation fenced and suppressed at changed context/budget", () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const render = (generation = 2, context = 4096, budget = 32 * GIB) => {
    act(() => root.render(createElement(ModelRunPlan, { details: { ...details, calibratedPlanSpeeds: [point] }, engineGeneration: generation,
      totalMemoryBytes: 128 * GIB, budgetBytes: budget, freeDiskBytes: 100 * GIB, estimateContext: context })));
    return host.textContent ?? "";
  };
  try {
    assert.match(render(), /Calibrated about 120 tok\/s/u); assert.match(host.textContent ?? "", /target was not measured/u);
    assert.doesNotMatch(render(3), /Calibrated about/u); assert.doesNotMatch(render(2, 8192), /Calibrated about/u);
    assert.doesNotMatch(render(2, 4096, 16 * GIB), /Calibrated about/u);
  } finally { act(() => root.unmount()); host.remove(); }
});
test("explicit action uses the provider-settings owner and suppresses completion after target changes", async () => {
  let resolve!: (result: unknown) => void, calls = 0, published = 0, refreshes = 0;
  const service = { async benchmarkOrvletEngineModel(request: unknown) { calls++; assert.deepEqual(request, { planCalibration: { source: "huggingface", repository: details.id, revision: details.revision } }); return await new Promise(r => { resolve = r; }); },
    async getOrvletEngineModelDetails() { refreshes++; return details; } };
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const render = (model = details) => act(() => root.render(createElement(ServiceProvider, { services: { providerSettingsService: service } as unknown as IServiceAccessor },
    createElement(ModelPlanCalibrationAction, { details: model, generation: 2, context: 4096, budget: 32 * GIB, onDetailsUpdated: () => { published++; } }))));
  try {
    render(); const button = host.querySelector<HTMLButtonElement>("button")!;
    await act(async () => { button.click(); button.click(); }); assert.equal(calls, 1);
    render({ ...details, revision: "c".repeat(40) });
    await act(async () => resolve({ state: { generation: 2 }, receipt: { planCalibration: { point } } }));
    assert.equal(published, 0); assert.equal(refreshes, 0);
    render(); await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    await act(async () => resolve({ state: { generation: 2 }, receipt: { planCalibration: { point } } }));
    assert.equal(published, 1); assert.equal(refreshes, 1);
  } finally { act(() => root.unmount()); host.remove(); }
});
