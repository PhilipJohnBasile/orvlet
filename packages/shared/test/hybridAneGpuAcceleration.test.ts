// Run with: pnpm exec tsx --test packages/shared/test/hybridAneGpuAcceleration.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_ORVLET_HYBRID_ACCELERATION_PREFERENCES,
  normalizeOrvletHybridAccelerationPreferences,
  orvletEngineOptionsSchema,
  orvletEngineStatusSchema,
  orvletHybridAccelerationStatusSchema,
} from "../src/orvlet-engine.js";
import { buildOrvletEngineOptions } from "../src/orvlet-engine-options.js";
import { appSettingsPatchSchema, appSettingsSchema } from "../src/validationAppSettings.js";

test("hybrid ANE + GPU acceleration defaults, normalization, and validation", () => {
  const defaults = appSettingsSchema.parse({});
  assert.deepEqual(defaults.orvletEngineHybridAcceleration, DEFAULT_ORVLET_HYBRID_ACCELERATION_PREFERENCES);
  assert.deepEqual(defaults.orvletEngineHybridAcceleration, {
    mode: "auto",
    fp8ValueIsland: true,
    qkScratchpadCoalescing: true,
    splitDecodeGpuKeepAlive: true,
  });

  // Malformed stored fields normalize gracefully without resetting other settings
  const recovered = appSettingsSchema.parse({
    orvletEnginePowerMode: "performance",
    orvletEngineHybridAcceleration: {
      mode: "invalid-mode",
      fp8ValueIsland: "yes",
      qkScratchpadCoalescing: false,
      splitDecodeGpuKeepAlive: 123,
    },
  });
  assert.equal(recovered.orvletEnginePowerMode, "performance");
  assert.deepEqual(recovered.orvletEngineHybridAcceleration, {
    mode: "auto",
    fp8ValueIsland: true,
    qkScratchpadCoalescing: false,
    splitDecodeGpuKeepAlive: true,
  });

  assert.deepEqual(normalizeOrvletHybridAccelerationPreferences(null), DEFAULT_ORVLET_HYBRID_ACCELERATION_PREFERENCES);
  assert.deepEqual(
    normalizeOrvletHybridAccelerationPreferences({ mode: "off", fp8ValueIsland: false }),
    {
      mode: "off",
      fp8ValueIsland: false,
      qkScratchpadCoalescing: true,
      splitDecodeGpuKeepAlive: true,
    },
  );

  // Patch schema accepts valid partial/full updates and rejects invalid values
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineHybridAcceleration: { mode: "off" } }).success, true);
  assert.equal(
    appSettingsPatchSchema.safeParse({
      orvletEngineHybridAcceleration: {
        mode: "auto",
        fp8ValueIsland: false,
        qkScratchpadCoalescing: true,
        splitDecodeGpuKeepAlive: false,
      },
    }).success,
    true,
  );
  assert.equal(
    appSettingsPatchSchema.safeParse({ orvletEngineHybridAcceleration: { mode: "forced" } }).success,
    false,
  );
});

test("buildOrvletEngineOptions and engine status schema carry hybridAcceleration telemetry", () => {
  const optsDefault = buildOrvletEngineOptions({}, "/data", "/home/user");
  assert.deepEqual(optsDefault.hybridAcceleration, DEFAULT_ORVLET_HYBRID_ACCELERATION_PREFERENCES);
  assert.equal(orvletEngineOptionsSchema.safeParse(optsDefault).success, true);

  const optsCustom = buildOrvletEngineOptions(
    {
      orvletEngineHybridAcceleration: {
        mode: "off",
        fp8ValueIsland: false,
        qkScratchpadCoalescing: true,
        splitDecodeGpuKeepAlive: false,
      },
    },
    "/data",
    "/home/user",
  );
  assert.deepEqual(optsCustom.hybridAcceleration, {
    mode: "off",
    fp8ValueIsland: false,
    qkScratchpadCoalescing: true,
    splitDecodeGpuKeepAlive: false,
  });
  assert.equal(orvletEngineOptionsSchema.safeParse(optsCustom).success, true);

  const hybridStatus = orvletHybridAccelerationStatusSchema.parse({
    chipFamily: "m6",
    hasNativeFP8TensorOps: true,
    aneAvailable: true,
    mode: "auto",
    fp8ValueIsland: true,
    qkScratchpadCoalescing: true,
    splitDecodeGpuKeepAlive: true,
    active: true,
    fp8VBytesSaved: 268_435_456,
    gqaReadReduction: 8,
    keepAliveActive: false,
    keepAliveSuppressedReason: "on-battery",
    pairedSpeedupRatio: 1.21,
    contentionGateReason: "admitted: paired ANE+GPU achieved 1.21x (>= 1.03x threshold)",
  });
  assert.equal(hybridStatus.chipFamily, "m6");
  assert.equal(hybridStatus.hasNativeFP8TensorOps, true);
  assert.equal(hybridStatus.keepAliveSuppressedReason, "on-battery");

  const status = orvletEngineStatusSchema.parse({
    state: "ready",
    memory: {
      budgetBytes: 1024,
      availableBytes: 512,
      reservedBytes: 256,
      mlxActiveBytes: 128,
      mlxCacheBytes: 64,
      mlxPeakBytes: 256,
      physicalBytes: 4096,
    },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
    requestsServed: 1,
    requestsWaiting: 0,
    promptReuse: true,
    retainedPromptTokens: 0,
    lastReusedPromptTokens: 0,
    idleUnloadSeconds: 900,
    hybridAcceleration: hybridStatus,
  });
  assert.equal(status.hybridAcceleration?.active, true);
  assert.equal(status.hybridAcceleration?.gqaReadReduction, 8);
});
