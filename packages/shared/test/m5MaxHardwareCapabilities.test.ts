// Run with: pnpm exec tsx --test packages/shared/test/m5MaxHardwareCapabilities.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { orvletEngineStatusSchema } from "../src/orvlet-engine.js";

const baseStatus = {
  state: "ready",
  memory: {
    budgetBytes: 1024,
    availableBytes: 512,
    reservedBytes: 256,
    mlxActiveBytes: 128,
    mlxCacheBytes: 64,
    mlxPeakBytes: 256,
    physicalBytes: 137_438_953_472,
  },
  conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
  requestsServed: 1,
  requestsWaiting: 0,
  promptReuse: true,
  retainedPromptTokens: 0,
  lastReusedPromptTokens: 0,
  idleUnloadSeconds: 900,
};

const baseChip = {
  name: "Apple M5 Max",
  family: "m5",
  tier: "max",
  isMacBookNeo: false,
  simulated: false,
  gpuCores: 40,
  memoryBytes: 137_438_953_472,
  tuning: {
    prefillChunk: 2048,
    thermalStartsAtState: 2,
    fairDutyCycle: 0.85,
    seriousDutyCycle: 0.75,
    criticalDutyCycle: 0.5,
    reasons: [
      "GPU Neural Accelerators (Metal 4 / 4.1 tensor ops), SME2/SME2.1 (512-bit SVL), 40-core Apple10 GPU, 6 Super / 12 Performance cores (0 efficiency).",
    ],
  },
};

test("orvletEngineStatusSchema accepts M5 Max perflevel names and live hardwareCapabilities while preserving strict chip validation", () => {
  // Backwards-compatible legacy chip payload without hardwareCapabilities
  const legacy = orvletEngineStatusSchema.parse({ ...baseStatus, chip: baseChip });
  assert.equal(legacy.chip?.name, "Apple M5 Max");
  assert.equal(legacy.chip?.hardwareCapabilities, undefined);

  // Full live M5 Max hardwareCapabilities payload
  const full = orvletEngineStatusSchema.parse({
    ...baseStatus,
    chip: {
      ...baseChip,
      perfLevel0Name: "Super",
      perfLevel1Name: "Performance",
      hardwareCapabilities: {
        perfLevel0Name: "Super",
        perfLevel1Name: "Performance",
        superCores: 6,
        performanceClusterCores: 12,
        efficiencyClusterCores: 0,
        sme: true,
        sme2: true,
        sme2p1: true,
        smeB16B16: true,
        smeF16F16: true,
        smeF64F64: true,
        smeI16I64: true,
        smeMaxSVLBytes: 64,
        bf16: true,
        fp16: true,
        i8mm: true,
        dotProd: true,
        fhm: true,
        lse2: true,
        wfxt: true,
        mte4: true,
        cpuFP8: false,
        smeF8F16: false,
        smeF8F32: false,
        smeLUTv2: false,
        gpuArchitecture: "applegpu_g17s",
        metalDeviceName: "Apple M5 Max",
        supportsApple10: true,
        supportsMetal4: true,
        metal41TensorFormats: ["f16", "bf16", "i8", "int4", "int2", "fp4_e2m1", "fp8_e4m3", "fp8_e5m2"],
        mlxNAXActive: true,
        llamaMetalAvailable: true,
        llamaMetalTensorOps: true,
        tf32Enabled: false,
        maxRecommendedWorkingSetBytes: 103_079_215_104,
        maxBufferLengthBytes: 96_636_764_160,
      },
    },
  });

  assert.equal(full.chip?.perfLevel0Name, "Super");
  assert.equal(full.chip?.perfLevel1Name, "Performance");
  assert.equal(full.chip?.hardwareCapabilities?.superCores, 6);
  assert.equal(full.chip?.hardwareCapabilities?.performanceClusterCores, 12);
  assert.equal(full.chip?.hardwareCapabilities?.efficiencyClusterCores, 0);
  assert.equal(full.chip?.hardwareCapabilities?.sme2p1, true);
  assert.equal(full.chip?.hardwareCapabilities?.cpuFP8, false);
  assert.equal(full.chip?.hardwareCapabilities?.mlxNAXActive, true);
  assert.equal(full.chip?.hardwareCapabilities?.llamaMetalTensorOps, true);

  // Unknown top-level chip field must still be rejected by .strict()
  const invalid = orvletEngineStatusSchema.safeParse({
    ...baseStatus,
    chip: { ...baseChip, unexpectedField: true },
  });
  assert.equal(invalid.success, false);
});
