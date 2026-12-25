// Rows 2637 and 2638: the live image-resolution ceiling and overflow compaction settings reach the
// Orvlet Engine as runtime-validated options (specs/orvlet-engine-vision.md "Live image resolution",
// specs/orvlet-engine.md "Overflow recovery").
import assert from "node:assert/strict";
import test from "node:test";
import {
  ORVLET_ENGINE_IMAGE_MAX_PIXELS_DEFAULT,
  ORVLET_ENGINE_IMAGE_MAX_PIXELS_MAX,
  ORVLET_ENGINE_IMAGE_MAX_PIXELS_MIN,
  orvletEngineOptionsSchema,
} from "../packages/shared/src/orvlet-engine.ts";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { ENGINE_IMAGE_PIXEL_CHOICES, imagePixelChoiceValue } from "../packages/ui/src/settings/local-models/engineImagePixelChoices.ts";

const build = (settings: Parameters<typeof buildOrvletEngineOptions>[0]) => buildOrvletEngineOptions(settings, "/data", "/home/u");

test("the image ceiling is passed only when it is a whole number inside the engine's range", () => {
  assert.equal(build({}).imageMaxPixels, undefined);
  assert.equal(build({ orvletEngineImageMaxPixels: 262_144 }).imageMaxPixels, 262_144);
  assert.equal(build({ orvletEngineImageMaxPixels: ORVLET_ENGINE_IMAGE_MAX_PIXELS_MIN }).imageMaxPixels, ORVLET_ENGINE_IMAGE_MAX_PIXELS_MIN);
  assert.equal(build({ orvletEngineImageMaxPixels: ORVLET_ENGINE_IMAGE_MAX_PIXELS_MAX }).imageMaxPixels, ORVLET_ENGINE_IMAGE_MAX_PIXELS_MAX);
  for (const bad of [0, -1, 10, ORVLET_ENGINE_IMAGE_MAX_PIXELS_MAX + 1, 1000.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(build({ orvletEngineImageMaxPixels: bad }).imageMaxPixels, undefined, `ignored: ${bad}`);
  }
  assert.ok(orvletEngineOptionsSchema.safeParse(build({ orvletEngineImageMaxPixels: 524_288 })).success);
});

test("the options schema refuses an out-of-range ceiling rather than passing it to the engine", () => {
  const base = build({});
  assert.equal(orvletEngineOptionsSchema.safeParse({ ...base, imageMaxPixels: 10 }).success, false);
  assert.equal(orvletEngineOptionsSchema.safeParse({ ...base, imageMaxPixels: ORVLET_ENGINE_IMAGE_MAX_PIXELS_MAX + 1 }).success, false);
  assert.equal(orvletEngineOptionsSchema.safeParse({ ...base, imageMaxPixels: 1.5 }).success, false);
});

test("compaction is off unless the setting is exactly true", () => {
  assert.equal(build({}).apiCompaction, undefined);
  assert.equal(build({ orvletEngineApiCompaction: false }).apiCompaction, undefined);
  assert.equal(build({ orvletEngineApiCompaction: true }).apiCompaction, true);
  assert.ok(orvletEngineOptionsSchema.safeParse(build({ orvletEngineApiCompaction: true })).success);
});

test("saved settings keep a valid ceiling and read an unusable one as the default", () => {
  const stored = (extra: Record<string, unknown>) => appSettingsSchema.parse(extra);
  assert.equal(stored({ orvletEngineImageMaxPixels: 524_288 }).orvletEngineImageMaxPixels, 524_288);
  assert.equal(stored({ orvletEngineImageMaxPixels: 3 }).orvletEngineImageMaxPixels, undefined);
  assert.equal(stored({ orvletEngineImageMaxPixels: "big" }).orvletEngineImageMaxPixels, undefined);
  assert.equal(stored({}).orvletEngineApiCompaction, false);
  assert.equal(stored({ orvletEngineApiCompaction: "yes" }).orvletEngineApiCompaction, false);
  assert.equal(stored({ orvletEngineApiCompaction: true }).orvletEngineApiCompaction, true);
});

test("a settings patch validates the ceiling and the compaction switch", () => {
  assert.ok(appSettingsPatchSchema.safeParse({ orvletEngineImageMaxPixels: 262_144, orvletEngineApiCompaction: true }).success);
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineImageMaxPixels: 12 }).success, false);
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineImageMaxPixels: ORVLET_ENGINE_IMAGE_MAX_PIXELS_MAX + 1 }).success, false);
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineApiCompaction: "on" }).success, false);
});

test("every offered resolution is accepted by the engine and the default is among them", () => {
  for (const choice of ENGINE_IMAGE_PIXEL_CHOICES) {
    assert.ok(choice.pixels >= ORVLET_ENGINE_IMAGE_MAX_PIXELS_MIN && choice.pixels <= ORVLET_ENGINE_IMAGE_MAX_PIXELS_MAX);
    assert.ok(orvletEngineOptionsSchema.safeParse({ ...build({}), imageMaxPixels: choice.pixels }).success);
  }
  assert.ok(ENGINE_IMAGE_PIXEL_CHOICES.some((choice) => choice.pixels === ORVLET_ENGINE_IMAGE_MAX_PIXELS_DEFAULT));
  assert.equal(imagePixelChoiceValue(undefined), String(ORVLET_ENGINE_IMAGE_MAX_PIXELS_DEFAULT));
  assert.equal(imagePixelChoiceValue(262_144), "262144");
  assert.equal(imagePixelChoiceValue(3_000_000), "2097152", "a value between choices shows the nearest lower one");
  assert.equal(imagePixelChoiceValue(Number.NaN), String(ORVLET_ENGINE_IMAGE_MAX_PIXELS_DEFAULT));
});
