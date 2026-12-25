// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelMemoryEstimates.test.ts
// specs/orvlet-engine.md, "Memory estimate": the estimate before Load follows the Load options
// (context and KV cache precision; GGUF stays 16-bit), and Memory by context offers 4K–128K and the
// full trained window with the memory left for everything else.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { estimateModelFit, ORVLET_ENGINE_OVERHEAD_BYTES, type OrvletEngineModel } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { headroomStops } from "../src/settings/model-library/modelLibraryShared.js";
import { DEFAULT_ENGINE_LOAD_CHOICES, loadOptionsFitInput } from "../src/settings/local-models/engineRuntimeShared.js";
import { ModelHeadroomEstimator, headroomSentence } from "../src/settings/model-library/ModelHeadroomEstimator.js";

const GIB = 1024 ** 3;
const TOTAL = 64 * GIB;
// Qwen3-8B-like shape: 36 layers, 8 KV heads, head size 128 → 144 KiB per token at 16 bits.
const mlx: OrvletEngineModel = {
  id: "mlx/qwen3-8b",
  name: "Qwen3-8B-4bit",
  source: "huggingface",
  format: "mlx",
  path: "/m",
  sizeBytes: Math.round(4.3 * GIB),
  kind: "chat",
  readiness: "ready",
  contextTokens: 40_960,
  layers: 36,
  kvHeads: 8,
  headSize: 128,
};
const PER_TOKEN = 36 * 8 * 256 * 2;

test("the estimate before Load follows the chosen context and KV cache precision", () => {
  const auto = estimateModelFit(loadOptionsFitInput(mlx, TOTAL, DEFAULT_ENGINE_LOAD_CHOICES));
  assert.equal(auto.contextTokens, 40_960, "Longest that fits estimates at the serving context");
  const eight = estimateModelFit(loadOptionsFitInput(mlx, TOTAL, { ...DEFAULT_ENGINE_LOAD_CHOICES, context: "8192" }));
  assert.equal(eight.kvCacheBytes, PER_TOKEN * 8192);
  const quantized = estimateModelFit(loadOptionsFitInput(mlx, TOTAL, { ...DEFAULT_ENGINE_LOAD_CHOICES, context: "8192", kvBits: 8 }));
  assert.equal(quantized.kvCacheBytes, (PER_TOKEN * 8192) / 2, "an 8-bit cache halves the KV estimate");
  assert.match(quantized.explanation, /8-bit KV cache/u);
  const capped = estimateModelFit(loadOptionsFitInput(mlx, TOTAL, { ...DEFAULT_ENGINE_LOAD_CHOICES, context: "131072" }));
  assert.equal(capped.contextTokens, 40_960, "a context above the trained window is capped");
  const gguf = { ...mlx, format: "gguf", kvBytesPerToken: PER_TOKEN };
  const ggufQuantized = estimateModelFit(loadOptionsFitInput(gguf, TOTAL, { ...DEFAULT_ENGINE_LOAD_CHOICES, context: "8192", kvBits: 4 }));
  assert.equal(ggufQuantized.kvCacheBytes, PER_TOKEN * 8192, "GGUF loads with a 16-bit cache");
});

test("Memory by context: stops up to the trained window, the full window last, and the headroom", () => {
  const stops = headroomStops(mlx, TOTAL);
  assert.deepEqual(
    stops.map((stop) => [stop.contextTokens, stop.full]),
    [
      [4096, false],
      [8192, false],
      [16_384, false],
      [32_768, false],
      [40_960, true],
    ],
  );
  const at32 = stops[3]!;
  assert.equal(at32.estimate.requiredBytes, mlx.sizeBytes + PER_TOKEN * 32_768 + ORVLET_ENGINE_OVERHEAD_BYTES);
  assert.equal(at32.headroomBytes, TOTAL - at32.estimate.requiredBytes!);
  const four = headroomStops(mlx, TOTAL, 4)[3]!;
  assert.equal(four.estimate.kvCacheBytes, (PER_TOKEN * 32_768) / 4);
  const huge = headroomStops({ ...mlx, sizeBytes: 70 * GIB }, TOTAL)[0]!;
  assert.ok((huge.headroomBytes ?? 0) < 0);
  assert.match(headroomSentence(huge, TOTAL, 16), /exceeds this Mac's memory by/u);
  assert.equal(
    headroomSentence(at32, TOTAL, 16),
    `At 32K with a 16-bit KV cache: weights 4.3 GB + KV cache 4.5 GB + engine overhead 3.0 GB ≈ 11.8 GB, 18% of 64.0 GB; leaves 52.2 GB for everything else.`,
  );
  // No trained window: every stop up to 128K.
  assert.equal(headroomStops({ ...mlx, contextTokens: null }, TOTAL).length, 6);
});

test("the estimator renders a slider over the stops, KV choices and every stop's total", () => {
  const html = renderToStaticMarkup(
    createElement(OrvletIntlProvider, null, createElement(ModelHeadroomEstimator, { model: mlx, totalMemoryBytes: TOTAL, defaultOpen: true })),
  );
  assert.match(html, /type="range"[^>]*min="0"[^>]*max="4"/u);
  assert.match(html, /aria-valuetext="32K"/u);
  assert.match(html, /aria-pressed="true"[^>]*>16-bit/u);
  assert.match(html, /4K [\d.]+ GB · 8K [\d.]+ GB · 16K [\d.]+ GB · 32K 11\.8 GB · 40K \(full\) [\d.]+ GB/u);
  const closed = renderToStaticMarkup(createElement(OrvletIntlProvider, null, createElement(ModelHeadroomEstimator, { model: mlx, totalMemoryBytes: TOTAL })));
  assert.doesNotMatch(closed, /type="range"/u);
  assert.match(closed, /Memory by context/u);
});
