import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineModelDetails, OrvletEngineSupervisorState } from "@orvlet/shared";
import {
  engineThermalState,
  recommendAvailableGgufVariant,
  recommendDetailsQuantization,
  recommendQuantizationTarget,
  type MacQuantizationProfile,
} from "../src/settings/model-library/modelQuantizationRecommendation-v153-row-1241.js";

const GIB = 1024 ** 3;
const capableMac: MacQuantizationProfile = {
  totalMemoryBytes: 64 * GIB,
  logicalCoreCount: 12,
  thermalState: 0,
};

test("the target uses memory, logical core count, and current thermal state", () => {
  assert.equal(recommendQuantizationTarget(capableMac)?.bits, 6);
  assert.equal(recommendQuantizationTarget(capableMac)?.gguf, "Q6_K");
  assert.equal(recommendQuantizationTarget(capableMac)?.mlx, "6-bit");
  assert.equal(recommendQuantizationTarget({ ...capableMac, totalMemoryBytes: 8 * GIB })?.bits, 4);
  assert.equal(recommendQuantizationTarget({ ...capableMac, logicalCoreCount: 4 })?.bits, 4);
  assert.equal(recommendQuantizationTarget({ ...capableMac, logicalCoreCount: 8 })?.bits, 5);
  assert.equal(recommendQuantizationTarget({ ...capableMac, totalMemoryBytes: 24 * GIB })?.bits, 5);
  assert.equal(recommendQuantizationTarget({ ...capableMac, thermalState: 1 })?.bits, 5);
  assert.equal(recommendQuantizationTarget({ ...capableMac, thermalState: 2 })?.bits, 4);
  assert.equal(recommendQuantizationTarget({ ...capableMac, thermalState: 3 })?.bits, 3);
});

test("no target is guessed when any required Mac fact is missing or invalid", () => {
  assert.equal(recommendQuantizationTarget({ ...capableMac, totalMemoryBytes: undefined }), undefined);
  assert.equal(recommendQuantizationTarget({ ...capableMac, logicalCoreCount: undefined }), undefined);
  assert.equal(recommendQuantizationTarget({ ...capableMac, thermalState: undefined }), undefined);
  assert.equal(recommendQuantizationTarget({ ...capableMac, logicalCoreCount: 0 }), undefined);
});

test("the highest available GGUF quant below target and comfortable fit is recommended", () => {
  const variants = [
    { name: "model-Q4_K_M.gguf", quantization: "Q4_K_M", fitLevel: "fits" as const, available: true },
    { name: "model-Q5_K_M.gguf", quantization: "Q5_K_M", fitLevel: "fits" as const, available: true },
    { name: "model-Q6_K.gguf", quantization: "Q6_K", fitLevel: "fits" as const, available: true },
    { name: "model-Q8_0.gguf", quantization: "Q8_0", fitLevel: "fits" as const, available: true },
  ];
  assert.equal(recommendAvailableGgufVariant(variants, capableMac)?.name, "model-Q6_K.gguf");
  assert.equal(
    recommendAvailableGgufVariant(variants, { ...capableMac, thermalState: 2 })?.name,
    "model-Q4_K_M.gguf",
  );
});

test("unavailable, unknown, tight, and too-large variants never become the automatic choice", () => {
  const variants = [
    { name: "tight-Q6_K.gguf", quantization: "Q6_K", fitLevel: "tight" as const, available: true },
    { name: "large-Q5_K_M.gguf", quantization: "Q5_K_M", fitLevel: "too-large" as const, available: true },
    { name: "unavailable-Q4_K_M.gguf", quantization: "Q4_K_M", fitLevel: "fits" as const, available: false },
    { name: "unknown.gguf", quantization: "custom-quant", fitLevel: "fits" as const, available: true },
  ];
  assert.equal(recommendAvailableGgufVariant(variants, capableMac), undefined);
});

test("equal quantizations prefer the smaller download, and MLX-style labels are not GGUF evidence", () => {
  const variants = [
    { name: "b-Q5_K_M.gguf", quantization: "Q5_K_M", fitLevel: "fits" as const, available: true, totalBytes: 9 * GIB },
    { name: "a-Q5_K_M.gguf", quantization: "Q5_K_M", fitLevel: "fits" as const, available: true, totalBytes: 10 * GIB },
    { name: "mlx-label.gguf", quantization: "6-bit", fitLevel: "fits" as const, available: true, totalBytes: GIB },
  ];
  assert.equal(recommendAvailableGgufVariant(variants, capableMac)?.name, "b-Q5_K_M.gguf");
  assert.equal(
    recommendAvailableGgufVariant(
      variants.map((entry) => ({ ...entry, totalBytes: undefined })),
      capableMac,
    )?.name,
    "a-Q5_K_M.gguf",
  );
});

test("only a running Engine's status supplies the thermal reading", () => {
  const status = { conditions: { thermalState: 2 } };
  assert.equal(engineThermalState({ process: "running", status } as unknown as OrvletEngineSupervisorState), 2);
  assert.equal(engineThermalState({ process: "stopped", status } as unknown as OrvletEngineSupervisorState), undefined);
  assert.equal(engineThermalState({ process: "running" } as unknown as OrvletEngineSupervisorState), undefined);
  assert.equal(engineThermalState(undefined), undefined);
});

function ggufDetails(overrides: Partial<OrvletEngineModelDetails> = {}): OrvletEngineModelDetails {
  const variant = (quantization: string, totalBytes: number, unavailableReason?: string) => ({
    name: `model-${quantization}.gguf`,
    quantization,
    files: [{ path: `model-${quantization}.gguf`, size: totalBytes }],
    totalBytes,
    ...(unavailableReason ? { unavailableReason } : {}),
  });
  return {
    id: "example/model-GGUF",
    revision: "0123456789abcdef0123456789abcdef01234567",
    format: "gguf",
    gated: "false",
    license: { id: "apache-2.0", category: "permissive", requiresAcceptance: false, summary: "Permissive." },
    files: [],
    totalBytes: 40 * GIB,
    variants: [
      variant("Q4_K_M", 5 * GIB),
      variant("Q5_K_M", 6 * GIB),
      variant("Q6_K", 7 * GIB),
      variant("Q8_0", 9 * GIB),
      variant("IQ1_S", 2 * GIB, "Split set is incomplete."),
    ],
    contextTokens: 131_072,
    shape: { layers: 32, kvHeads: 8, headSize: 128 },
    capabilities: [],
    ...overrides,
  };
}

test("Details recommends a GGUF variant from RAM, cores, thermal state and the selected-context fit", () => {
  const recommended = (profile: MacQuantizationProfile, details = ggufDetails(), context: 4096 | 131072 = 4096) =>
    recommendDetailsQuantization(details, profile, context)?.variant?.name;
  assert.equal(recommended(capableMac), "model-Q6_K.gguf");
  assert.equal(recommended({ ...capableMac, thermalState: 1 }), "model-Q5_K_M.gguf");
  assert.equal(recommended({ ...capableMac, thermalState: 2 }), "model-Q4_K_M.gguf");
  assert.equal(recommended({ ...capableMac, logicalCoreCount: 8 }), "model-Q5_K_M.gguf");
  assert.equal(recommended({ ...capableMac, logicalCoreCount: 4 }), "model-Q4_K_M.gguf");
  // 24 GiB targets 5-bit; the 6 GiB Q5_K_M with a 4K KV cache and engine overhead still fits.
  assert.equal(recommended({ ...capableMac, totalMemoryBytes: 24 * GIB }), "model-Q5_K_M.gguf");
  // Critical thermal state targets Q3_K_M, which this repository does not offer.
  assert.equal(recommended({ ...capableMac, thermalState: 3 }), undefined);
  assert.equal(recommendDetailsQuantization(ggufDetails(), { ...capableMac, thermalState: 3 }, 4096)?.target.gguf, "Q3_K_M");
  // A 16 GiB Mac targets 5-bit: Q5_K_M fits at 4K, but nothing fits comfortably at 128K.
  assert.equal(recommended({ ...capableMac, totalMemoryBytes: 16 * GIB }), "model-Q5_K_M.gguf");
  assert.equal(recommended({ ...capableMac, totalMemoryBytes: 16 * GIB }, ggufDetails(), 131072), undefined);
  // An 8 GiB Mac targets 4-bit; the 5 GiB Q4_K_M plus KV cache and overhead is not a comfortable fit.
  assert.equal(recommendDetailsQuantization(ggufDetails(), { ...capableMac, totalMemoryBytes: 8 * GIB }, 4096)?.target.gguf, "Q4_K_M");
  assert.equal(recommended({ ...capableMac, totalMemoryBytes: 8 * GIB }), undefined);
});

test("Details gives no GGUF variant without facts, shape or availability, and only a target for MLX", () => {
  assert.equal(recommendDetailsQuantization(ggufDetails(), { ...capableMac, thermalState: undefined }, 4096), undefined);
  assert.equal(recommendDetailsQuantization(ggufDetails(), { ...capableMac, logicalCoreCount: undefined }, 4096), undefined);
  assert.equal(recommendDetailsQuantization(ggufDetails(), { ...capableMac, totalMemoryBytes: undefined }, 4096), undefined);
  const noShape = recommendDetailsQuantization(ggufDetails({ shape: null }), capableMac, 4096);
  assert.equal(noShape?.target.gguf, "Q6_K");
  assert.equal(noShape?.variant, undefined);
  assert.equal(noShape?.kvCacheAssumed, undefined);
  // The live Hugging Face GGUF listing carries no layer shape; a parameter count assumes the KV cache
  // from typical models of its size and says so (real-app run 2026-10-14).
  const assumed = recommendDetailsQuantization(ggufDetails({ shape: null }), capableMac, 4096, 600_000_000);
  assert.equal(assumed?.variant?.name, "model-Q6_K.gguf");
  assert.equal(assumed?.kvCacheAssumed, true);
  // The assumption never overrides a reported shape, and never applies without a parameter count.
  assert.equal(recommendDetailsQuantization(ggufDetails(), capableMac, 4096, 600_000_000)?.kvCacheAssumed, undefined);
  assert.equal(recommendDetailsQuantization(ggufDetails({ shape: null }), capableMac, 4096, null)?.kvCacheAssumed, undefined);
  // A model too large for this Mac's memory is still excluded under the assumption.
  assert.equal(
    recommendDetailsQuantization(ggufDetails({ shape: null }), { ...capableMac, totalMemoryBytes: 8 * GIB }, 4096, 600_000_000)?.variant,
    undefined,
  );
  assert.equal(
    recommendDetailsQuantization(ggufDetails({ unavailableReason: "This repository is gated." }), capableMac, 4096)?.variant,
    undefined,
  );
  const mlx = recommendDetailsQuantization(
    ggufDetails({ format: "mlx", variants: [], quantization: "4-bit", weightBytes: 5 * GIB }),
    { ...capableMac, thermalState: 1 },
    4096,
  );
  assert.equal(mlx?.target.mlx, "5-bit");
  assert.equal(mlx?.variant, undefined);
});
