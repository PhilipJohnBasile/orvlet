import assert from "node:assert/strict";
import test from "node:test";
import { orvletEngineStatusSchema, type OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import { loadedModelDetails } from "../src/settings/local-models/engineRuntimeShared.js";

test("orvletEngineStatusSchema admits Dream/DiffuCoder denoisingSteps up to 4096 and keeps upper bound", () => {
  const baseStatus = {
    state: "ready",
    model: {
      id: "mlx-community/DiffuCoder-7B-cpGRPO-8bit",
      name: "DiffuCoder-7B-cpGRPO-8bit",
      format: "mlx",
      contextTokens: 131072,
      weightsBytes: 8_090_000_000,
      loadedAt: 1_730_000_000,
      loadSeconds: 1.5,
      supportsTools: true,
      denoisingSteps: 512,
      denoisingThreshold: null,
    },
    requestsServed: 0,
    requestsWaiting: 0,
    promptReuse: false,
    retainedPromptTokens: 0,
    lastReusedPromptTokens: 0,
    idleUnloadSeconds: 0,
    memory: {
      budgetBytes: 120_259_084_288,
      availableBytes: 110_000_000_000,
      reservedBytes: 10_259_084_288,
      mlxActiveBytes: 8_090_000_000,
      mlxCacheBytes: 0,
      mlxPeakBytes: 8_500_000_000,
      physicalBytes: 137_438_953_472,
    },
    conditions: {
      memoryPressure: 0,
      thermalState: 0,
      lowPowerMode: false,
    },
  };
  assert.equal(orvletEngineStatusSchema.safeParse(baseStatus).success, true);

  const overLimit = {
    ...baseStatus,
    model: {
      ...baseStatus.model,
      denoisingSteps: 4097,
    },
  };
  assert.equal(orvletEngineStatusSchema.safeParse(overLimit).success, false);
});

test("loadedModelDetails distinguishes Dream iterative denoising from Clover block diffusion", () => {
  const dream = {
    denoisingSteps: 512,
    denoisingThreshold: null,
  } as NonNullable<OrvletEngineStatus["model"]>;
  assert.ok(loadedModelDetails(dream).includes("text diffusion: 512 denoising steps"));

  const clover = {
    denoisingSteps: 32,
    denoisingThreshold: 0.9,
  } as NonNullable<OrvletEngineStatus["model"]>;
  assert.ok(
    loadedModelDetails(clover).includes("text diffusion: 32 denoising steps per 32-token block (threshold 0.9)"),
  );
});
