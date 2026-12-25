import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineModel, OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import {
  orvletEngineLoadOptionsSchema,
  orvletEnginePresetSchema,
} from "@orvlet/shared/orvlet-engine-runtime";
import {
  DEFAULT_ENGINE_LOAD_CHOICES,
  ENGINE_KV_CHOICES,
  emptyPresetForm,
  engineLoadRequest,
  formToPreset,
  loadedModelDetails,
  presetToForm,
} from "../src/settings/local-models/engineRuntimeShared.js";

const mlxModel = {
  id: "mlx/example",
  format: "mlx",
  contextTokens: 4096,
} as unknown as OrvletEngineModel;

test("TurboQuant is a named MLX load and preset choice", () => {
  assert.ok(ENGINE_KV_CHOICES.some((choice) => choice.value === "turbo-quant-balanced"));
  const result = engineLoadRequest(mlxModel, {
    ...DEFAULT_ENGINE_LOAD_CHOICES,
    kvCacheMode: "turbo-quant-balanced",
  });
  assert.deepEqual(result.options, { kvCacheMode: "turbo-quant-balanced" });
  assert.equal(result.note, undefined);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse(result.options).success, true);

  const form = emptyPresetForm(mlxModel.id);
  const named = formToPreset({ ...form, kvBits: "turbo-quant-balanced" });
  assert.ok("preset" in named);
  if (!("preset" in named)) return;
  assert.equal(named.preset.kvCacheMode, "turbo-quant-balanced");
  assert.equal(orvletEnginePresetSchema.safeParse(named.preset).success, true);
  assert.equal(presetToForm(named.preset).kvBits, "turbo-quant-balanced");
});

test("TurboQuant conflicts stay explicit and status displays the selected mode", () => {
  const conflict = engineLoadRequest(mlxModel, {
    ...DEFAULT_ENGINE_LOAD_CHOICES,
    kvCacheMode: "turbo-quant-balanced",
    draftModel: "mlx/small",
  });
  assert.equal(conflict.options.kvCacheMode, "turbo-quant-balanced");
  assert.equal(conflict.options.draftModel, "mlx/small");
  assert.match(conflict.note ?? "", /cannot be combined/u);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse(conflict.options).success, false);

  const gguf = engineLoadRequest({ ...mlxModel, format: "gguf" }, {
    ...DEFAULT_ENGINE_LOAD_CHOICES,
    kvCacheMode: "turbo-quant-balanced",
  });
  assert.equal(gguf.options.kvCacheMode, "turbo-quant-balanced");
  assert.match(gguf.note ?? "", /requires an MLX model/u);

  const status = {
    kvBits: 16,
    kvCacheMode: "turbo-quant-balanced",
  } as NonNullable<OrvletEngineStatus["model"]>;
  assert.ok(loadedModelDetails(status).includes("TurboQuant balanced KV cache"));
});
