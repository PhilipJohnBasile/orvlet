// Row 2531: the half-size recurrent-state setting reaches the engine options, is off by default and is a settings key
// the app accepts. Run with: pnpm exec tsx --test tests/orvlet-engine-recurrent-state-bf16-row2531.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { orvletEngineOptionsSchema } from "../packages/shared/src/orvlet-engine.ts";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";

test("the engine options carry recurrentStateBF16 only when the setting is on", () => {
  const off = buildOrvletEngineOptions({}, "/data", "/home/u");
  assert.equal(off.recurrentStateBF16, undefined);
  const on = buildOrvletEngineOptions({ orvletRecurrentStateBF16: true }, "/data", "/home/u");
  assert.equal(on.recurrentStateBF16, true);
  assert.equal(orvletEngineOptionsSchema.parse(on).recurrentStateBF16, true);
});

test("the setting defaults to off, keeps true and reads a bad value as off", () => {
  assert.equal(appSettingsSchema.parse({}).orvletRecurrentStateBF16, false);
  assert.equal(appSettingsSchema.parse({ orvletRecurrentStateBF16: true }).orvletRecurrentStateBF16, true);
  assert.equal(appSettingsSchema.parse({ orvletRecurrentStateBF16: "yes" }).orvletRecurrentStateBF16, false);
});
