// Power options and the native monitor boundary; no engine or macOS state required.
import assert from "node:assert/strict";
import test from "node:test";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import { orvletEngineOutputMessageSchema, orvletEnginePowerSchema, orvletEngineOptionsSchema } from "../packages/shared/src/orvlet-engine.ts";
import { appSettingsSchema, appSettingsPatchSchema } from "../packages/shared/src/validationAppSettings.ts";

const quiet = { mode: "quiet", dutyCycle: 0.5, backgroundPaused: true, reasons: ["quiet"], conditions: { thermalState: 0, lowPowerMode: false, powerSource: "ac" } };

test("stored power modes normalize independently and patch values are validated", () => {
  assert.equal(appSettingsSchema.parse({ orvletEnginePowerMode: "obsolete" }).orvletEnginePowerMode, "balanced");
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEnginePowerMode: "turbo" }).success, false);
  for (const mode of ["performance", "balanced", "quiet"] as const) {
    assert.equal(appSettingsPatchSchema.parse({ orvletEnginePowerMode: mode }).orvletEnginePowerMode, mode);
    const options = buildOrvletEngineOptions({ orvletEnginePowerMode: mode }, "/tmp/orvlet", "/tmp/home");
    assert.equal(orvletEngineOptionsSchema.parse(options).powerMode, mode);
  }
  assert.equal(buildOrvletEngineOptions({}, "/tmp/orvlet", "/tmp/home").powerMode, "balanced");
});

test("power events are admitted only with validated native policy fields", () => {
  assert.deepEqual(orvletEnginePowerSchema.parse(quiet), quiet);
  assert.equal(orvletEngineOutputMessageSchema.safeParse({ type: "event", event: "power", power: quiet }).success, true);
  assert.equal(orvletEnginePowerSchema.safeParse({ ...quiet, dutyCycle: 0 }).success, false);
  assert.equal(orvletEnginePowerSchema.safeParse({ ...quiet, reasons: ["secret-data"] }).success, false);
  // Row 3010: the fanless Neo yields at fair thermal state, so `thermal-fair` is a valid reason.
  const fair = { mode: "balanced", dutyCycle: 0.85, backgroundPaused: true, reasons: ["thermal-fair"], conditions: { thermalState: 1, lowPowerMode: false, powerSource: "ac" } };
  assert.deepEqual(orvletEnginePowerSchema.parse(fair), fair);
});

test("row 1217: the decode slot limit and battery discharge rate are validated optional policy fields", () => {
  const drained = {
    mode: "balanced", dutyCycle: 1, backgroundPaused: true, decodeSlotLimit: 1, reasons: ["battery", "battery-drain"],
    conditions: { thermalState: 0, lowPowerMode: false, powerSource: "battery", batteryDischargeWatts: 50 },
  };
  assert.deepEqual(orvletEnginePowerSchema.parse(drained), drained);
  assert.equal(orvletEngineOutputMessageSchema.safeParse({ type: "event", event: "power", power: drained }).success, true);
  assert.equal(orvletEnginePowerSchema.safeParse({ ...drained, decodeSlotLimit: 0 }).success, false);
  assert.equal(orvletEnginePowerSchema.safeParse({ ...drained, decodeSlotLimit: 1.5 }).success, false);
  assert.equal(orvletEnginePowerSchema.safeParse({ ...drained, conditions: { ...drained.conditions, batteryDischargeWatts: -5 } }).success, false);
  assert.equal(orvletEnginePowerSchema.safeParse({ ...drained, conditions: { ...drained.conditions, amperage: 1 } }).success, false);
  // An engine that reports neither field still validates.
  assert.equal(orvletEnginePowerSchema.safeParse(quiet).success, true);
});
