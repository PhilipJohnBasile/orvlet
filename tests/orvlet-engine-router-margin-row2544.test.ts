// Run with: node --import tsx --test tests/orvlet-engine-router-margin-row2544.test.ts
// Row 2544: the model router's free-memory margin travels from the stored setting to the Engine.
import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { normalizeSettingsPatch } from "../packages/services/src/setting/normalizeSettingsPatch.ts";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import { orvletEngineOptionsSchema } from "../packages/shared/src/orvlet-engine.ts";
import { orvletEngineFreeMemoryMarginBytesSchema } from "../packages/shared/src/orvlet-engine-router-margin-row2544.ts";

const GiB = 1024 ** 3;

test("the stored setting keeps a whole byte count and drops an invalid one", () => {
  assert.equal(appSettingsSchema.parse({ orvletEngineFreeMemoryMarginBytes: 8 * GiB }).orvletEngineFreeMemoryMarginBytes, 8 * GiB);
  assert.equal(appSettingsSchema.parse({ orvletEngineFreeMemoryMarginBytes: 0 }).orvletEngineFreeMemoryMarginBytes, 0);
  assert.equal(appSettingsSchema.parse({ orvletEngineFreeMemoryMarginBytes: -1 }).orvletEngineFreeMemoryMarginBytes, undefined);
  assert.equal(appSettingsSchema.parse({ orvletEngineFreeMemoryMarginBytes: 1.5 }).orvletEngineFreeMemoryMarginBytes, undefined);
  assert.equal(appSettingsSchema.parse({ orvletEngineFreeMemoryMarginBytes: 2 ** 50 }).orvletEngineFreeMemoryMarginBytes, undefined);
});

test("a patch accepts a JSON-safe reset and rejects malformed values", () => {
  assert.equal(appSettingsPatchSchema.parse({ orvletEngineFreeMemoryMarginBytes: null }).orvletEngineFreeMemoryMarginBytes, null);
  assert.equal(appSettingsPatchSchema.parse({ orvletEngineFreeMemoryMarginBytes: 4 * GiB }).orvletEngineFreeMemoryMarginBytes, 4 * GiB);
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineFreeMemoryMarginBytes: -5 }).success, false);
  const normalized = normalizeSettingsPatch(appSettingsPatchSchema.parse({ orvletEngineFreeMemoryMarginBytes: null }));
  assert.equal(Object.hasOwn(normalized, "orvletEngineFreeMemoryMarginBytes"), true);
  assert.equal(normalized.orvletEngineFreeMemoryMarginBytes, undefined);
});

test("the Engine options carry the exact byte count, and nothing when the setting is absent", () => {
  const saved = buildOrvletEngineOptions({ orvletEngineFreeMemoryMarginBytes: 6 * GiB } as never, "/tmp/orvlet-data", "/tmp/home");
  assert.equal(saved.freeMemoryMarginBytes, 6 * GiB);
  assert.equal(orvletEngineOptionsSchema.parse(saved).freeMemoryMarginBytes, 6 * GiB);
  const off = buildOrvletEngineOptions({ orvletEngineFreeMemoryMarginBytes: 0 } as never, "/tmp/orvlet-data", "/tmp/home");
  assert.equal(off.freeMemoryMarginBytes, 0);
  const absent = buildOrvletEngineOptions({} as never, "/tmp/orvlet-data", "/tmp/home");
  assert.equal("freeMemoryMarginBytes" in absent, false);
  assert.equal(orvletEngineFreeMemoryMarginBytesSchema.safeParse(2 ** 50).success, false);
});
