import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import { orvletEngineLoadOptionsSchema } from "@orvlet/shared/orvlet-engine-runtime";
import {
  DEFAULT_ENGINE_LOAD_CHOICES,
  ENGINE_PARALLEL_CHOICES,
  engineLoadRequest,
} from "../src/settings/local-models/engineRuntimeShared.js";

const mlxModel = { id: "mlx-community/Qwen3-8B-4bit", format: "mlx", contextTokens: 40_960 } as unknown as OrvletEngineModel;
const ggufModel = { id: "g/x.gguf", format: "gguf", contextTokens: 131_072 } as unknown as OrvletEngineModel;

test("Load options offer one to eight parallel requests", () => {
  assert.deepEqual(
    ENGINE_PARALLEL_CHOICES.map((choice) => Number(choice.value)),
    [1, 2, 4, 8],
  );
});

test("parallel requests reach GGUF and 16-bit MLX loads, and one request sends nothing", () => {
  const mlx = engineLoadRequest(mlxModel, { ...DEFAULT_ENGINE_LOAD_CHOICES, parallel: 4 });
  assert.deepEqual(mlx, { options: { parallel: 4 } });
  assert.equal(orvletEngineLoadOptionsSchema.safeParse(mlx.options).success, true);
  assert.deepEqual(engineLoadRequest(ggufModel, { ...DEFAULT_ENGINE_LOAD_CHOICES, parallel: 8 }).options, { parallel: 8 });
  assert.deepEqual(engineLoadRequest(mlxModel, { ...DEFAULT_ENGINE_LOAD_CHOICES, parallel: 1 }), { options: {} });
});

test("an MLX load leaves parallel requests out beside a quantized cache, TurboQuant, a draft or MTP, and says so", () => {
  for (const choices of [
    { ...DEFAULT_ENGINE_LOAD_CHOICES, parallel: 2, kvBits: 8 as const },
    { ...DEFAULT_ENGINE_LOAD_CHOICES, parallel: 2, kvCacheMode: "turbo-quant-balanced" as const },
    { ...DEFAULT_ENGINE_LOAD_CHOICES, parallel: 2, draftModel: "mlx-community/Qwen3-0.6B-4bit" },
    { ...DEFAULT_ENGINE_LOAD_CHOICES, parallel: 2, mtpDepth: 2 },
  ]) {
    const request = engineLoadRequest(mlxModel, choices);
    assert.equal(request.options.parallel, undefined, JSON.stringify(choices));
    assert.match(request.note ?? "", /Parallel requests/u);
  }
});
