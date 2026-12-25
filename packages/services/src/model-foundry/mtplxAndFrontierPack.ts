// SPDX-License-Identifier: Apache-2.0
// Pure-CPU MTPLX v3.0.0 4-way isolated safetensors shard emitter (#3451),
// pre-quantized Switch-MoE MTP contract (#3450), exact KL(BF16 || quant) + 256-position top-1
// MixQ card emitter (#3452), NVFP4/FP8 KV + commit_p1 loop capacity math, Dec 2026 frontier
// open-weight catalog, and pending native engine pin upgrades
// (specs/dec-2026-audit-council-upgrades.md).

export const QWEN4_MTP_V2_SOURCE_SHA = "c93e56b88723044caa5fb44d752795e41f7a0cc8" as const;
export const QWEN4_MTP_STALE_DEC4_SHA_PREFIX = "c06f0c19" as const;

export type MtpQuantProfile = "4bit-g32-speed" | "8bit-g64-quality" | "bf16-raw";

export interface FourWayShardPlanInput {
  readonly modelId: string;
  readonly languageShards: number;
  readonly backboneGib: number;
  readonly pleTableGib: number;
  readonly visionShardsMib: number;
  readonly mtpQuantProfile: MtpQuantProfile;
  readonly mtpSourceSha?: string;
}

export interface FourWayShardGroup {
  readonly role: "language-backbone" | "ple-ngram-table" | "mtp-sidecar" | "vision-tower";
  readonly files: readonly string[];
  readonly estimatedGib: number;
  readonly lazyLoadOnMultimodalOnly: boolean;
  readonly ssdMmapFNocache: boolean;
  readonly quantFormat: string;
}

export interface FourWayIsolatedShardPlan {
  readonly schema: "orvlet.foundry.four_way_shard_plan.v1";
  readonly modelId: string;
  readonly mtpContract: {
    readonly archId: "qwen4-next";
    readonly mtpDepthMax: 3;
    readonly baseHiddenVariant: "post_norm";
    readonly hiddenVariant: "post_norm";
    readonly concatOrder: "embedding_hidden";
    readonly mtpPositionMode: "cache";
    readonly staleDec4WeightWarning: boolean;
  };
  readonly groups: readonly FourWayShardGroup[];
  readonly textOnlyWiredUmaGib: number;
  readonly multimodalWiredUmaGib: number;
  readonly textOnlyUmaSavedGib: number;
}

/**
 * Emits a 4-way isolated safetensors shard layout separating language backbone, SSD-mmapped
 * PLE ngram table, pre-quantized Switch-MoE MTP sidecar, and lazily mapped BF16 vision shard
 * (saving ~0.83 GiB wired UMA on text-only turns; closes #3451 from Missing to Partial).
 */
export function emitFourWayIsolatedShardPlan(input: FourWayShardPlanInput): FourWayIsolatedShardPlan {
  for (const [field, value] of [
    ["languageShards", input.languageShards],
    ["backboneGib", input.backboneGib],
    ["pleTableGib", input.pleTableGib],
    ["visionShardsMib", input.visionShardsMib],
  ] as const) {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`Four-way shard plan requires a finite, non-negative ${field}.`);
    }
  }
  const shardCount = Math.max(1, Math.min(64, Math.trunc(input.languageShards)));
  const languageFiles = Array.from(
    { length: shardCount },
    (_, i) => `model-${String(i + 1).padStart(5, "0")}-of-${String(shardCount).padStart(5, "0")}.safetensors`,
  );
  const mtpGib =
    input.mtpQuantProfile === "4bit-g32-speed"
      ? 0.566
      : input.mtpQuantProfile === "8bit-g64-quality"
        ? 0.91
        : 1.72;
  const mtpFormat =
    input.mtpQuantProfile === "4bit-g32-speed"
      ? "mlx-affine-4bit-g32-switch-moe"
      : input.mtpQuantProfile === "8bit-g64-quality"
        ? "mlx-affine-8bit-g64-switch-moe"
        : "bf16";
  const visionGib = Math.round((input.visionShardsMib / 1024) * 1000) / 1000;
  const staleDec4WeightWarning = Boolean(
    input.mtpSourceSha && input.mtpSourceSha.toLowerCase().startsWith(QWEN4_MTP_STALE_DEC4_SHA_PREFIX),
  );

  const groups: FourWayShardGroup[] = [
    {
      role: "language-backbone",
      files: languageFiles,
      estimatedGib: Math.round(input.backboneGib * 1000) / 1000,
      lazyLoadOnMultimodalOnly: false,
      ssdMmapFNocache: false,
      quantFormat: "mixq-4bit-g32-routed-8bit-g64-dense",
    },
    {
      role: "ple-ngram-table",
      files: ["ngram-table.safetensors"],
      estimatedGib: Math.round(input.pleTableGib * 1000) / 1000,
      lazyLoadOnMultimodalOnly: false,
      ssdMmapFNocache: true,
      quantFormat: "4bit-g32-ssd-mmap-ple",
    },
    {
      role: "mtp-sidecar",
      files: ["mtp.safetensors"],
      estimatedGib: mtpGib,
      lazyLoadOnMultimodalOnly: false,
      ssdMmapFNocache: false,
      quantFormat: mtpFormat,
    },
    {
      role: "vision-tower",
      files: ["model-vision.safetensors"],
      estimatedGib: visionGib,
      lazyLoadOnMultimodalOnly: true,
      ssdMmapFNocache: false,
      quantFormat: "bf16-untouched",
    },
  ];

  const textOnlyWiredUmaGib = Math.round((input.backboneGib + mtpGib) * 1000) / 1000;
  const multimodalWiredUmaGib = Math.round((textOnlyWiredUmaGib + visionGib) * 1000) / 1000;

  return {
    schema: "orvlet.foundry.four_way_shard_plan.v1",
    modelId: input.modelId,
    mtpContract: {
      archId: "qwen4-next",
      mtpDepthMax: 3,
      baseHiddenVariant: "post_norm",
      hiddenVariant: "post_norm",
      concatOrder: "embedding_hidden",
      mtpPositionMode: "cache",
      staleDec4WeightWarning,
    },
    groups,
    textOnlyWiredUmaGib,
    multimodalWiredUmaGib,
    textOnlyUmaSavedGib: visionGib,
  };
}

export interface MixqKlPositionSample {
  readonly bf16Logits: readonly number[];
  readonly quantLogits: readonly number[];
}

export interface MixqKlCardReceipt {
  readonly schema: "orvlet.foundry.mixq_kl_card.v1";
  readonly preset: "mixq-4bit-g32-routed-8bit-g64-dense";
  readonly positionsEvaluated: number;
  readonly meanKlDivergence: number;
  readonly top1AgreementPct: number;
  readonly residentGib: number;
  readonly pleTableGib: number;
  readonly beatsReferenceKlBaseline: boolean;
  readonly referenceBaseline: { readonly kl: 0.02937; readonly top1Pct: 96.48 };
}

function softmax(logits: readonly number[]): number[] {
  let max = -Infinity;
  for (const v of logits) if (v > max) max = v;
  const exps = logits.map((v) => Math.exp(v - max));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  return exps.map((v) => v / sum);
}

function argmax(values: readonly number[]): number {
  let bestIdx = 0;
  let bestVal = -Infinity;
  for (let i = 0; i < values.length; i += 1) {
    if (values[i]! > bestVal) {
      bestVal = values[i]!;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Computes exact KL(BF16 || quant) divergence and top-1 agreement across completion positions
 * for standardized MixQ model cards (#3452).
 */
export function computeMixqKlCardReceipt(input: {
  readonly samples: readonly MixqKlPositionSample[];
  readonly residentGib: number;
  readonly pleTableGib: number;
}): MixqKlCardReceipt {
  if (input.samples.length === 0) throw new Error("At least one logit position sample is required.");
  let klSum = 0;
  let top1Hits = 0;
  const eps = 1e-12;

  for (const sample of input.samples) {
    if (sample.bf16Logits.length === 0 || sample.bf16Logits.length !== sample.quantLogits.length) {
      throw new Error("BF16 and quantized logit arrays must be non-empty and equal length.");
    }
    const p = softmax(sample.bf16Logits);
    const q = softmax(sample.quantLogits);
    let kl = 0;
    for (let i = 0; i < p.length; i += 1) {
      const pi = p[i]!;
      const qi = Math.max(eps, q[i]!);
      if (pi > eps) kl += pi * Math.log(pi / qi);
    }
    klSum += kl;
    if (argmax(sample.bf16Logits) === argmax(sample.quantLogits)) top1Hits += 1;
  }

  const meanKlDivergence = Math.round((klSum / input.samples.length) * 100000) / 100000;
  const top1AgreementPct = Math.round((top1Hits / input.samples.length) * 10000) / 100;

  return {
    schema: "orvlet.foundry.mixq_kl_card.v1",
    preset: "mixq-4bit-g32-routed-8bit-g64-dense",
    positionsEvaluated: input.samples.length,
    meanKlDivergence,
    top1AgreementPct,
    residentGib: input.residentGib,
    pleTableGib: input.pleTableGib,
    beatsReferenceKlBaseline: meanKlDivergence <= 0.02937,
    referenceBaseline: { kl: 0.02937, top1Pct: 96.48 },
  };
}

export type KvCacheFormat = "bf16" | "q8_0" | "fp8_e4m3" | "nvfp4";

export interface KvCacheCapacityEstimate {
  readonly format: KvCacheFormat;
  readonly bytesPerElement: number;
  readonly effectiveLayers: number;
  readonly bytesPerToken: number;
  readonly maxTokenSlots: number;
  readonly capacityMultiplierVsQ8: number;
}

/**
 * Estimates KV-cache slot capacity across BF16, Q8_0, OCP FP8 E4M3, and Splash 1.8.0 NVFP4 4-bit
 * formats, plus Rapid-MLX v1.1.7 `commit_p1` 1x pass-1 anchor cache sizing for looped models.
 */
export function estimateKvCacheCapacity(input: {
  readonly budgetGib: number;
  readonly numKvLayers: number;
  readonly numKvHeads: number;
  readonly headDim: number;
  readonly format: KvCacheFormat;
  readonly loopPasses?: number;
  readonly commitP1Policy?: boolean;
}): KvCacheCapacityEstimate {
  // Effective average bytes per value including block scales (NVFP4 e2m1 + fp8 block-16 scale ~0.5625 B/val -> ~1.71x vs Q8_0 0.9625 B/val).
  const bytesPerElement =
    input.format === "bf16"
      ? 2.0
      : input.format === "q8_0"
        ? 1.0625
        : input.format === "fp8_e4m3"
          ? 1.0
          : 0.621;
  const passes = Math.max(1, Math.trunc(input.loopPasses ?? 1));
  const effectiveLayers = input.commitP1Policy ? input.numKvLayers : input.numKvLayers * passes;
  const bytesPerToken = Math.ceil(2 * effectiveLayers * input.numKvHeads * input.headDim * bytesPerElement);
  const budgetBytes = Math.max(0, input.budgetGib) * 1024 * 1024 * 1024;
  const maxTokenSlots = bytesPerToken > 0 ? Math.floor(budgetBytes / bytesPerToken) : 0;
  const q8BytesPerToken = Math.ceil(2 * effectiveLayers * input.numKvHeads * input.headDim * 1.0625);
  const capacityMultiplierVsQ8 = Math.round((q8BytesPerToken / Math.max(1, bytesPerToken)) * 100) / 100;

  return {
    format: input.format,
    bytesPerElement,
    effectiveLayers,
    bytesPerToken,
    maxTokenSlots,
    capacityMultiplierVsQ8,
  };
}

export interface FrontierOpenWeightEntry {
  readonly id: string;
  readonly family: string;
  readonly modality: "llm-vlm" | "asr" | "audio-s2s" | "ocr-doc" | "music" | "moe";
  readonly license: string;
  readonly releasedMonth: string;
  readonly highlights: string;
}

/** Newly audited Nov-Dec 2026 frontier open-weight models tracked for Orvlet Engine & Studio. */
export const DEC_2026_FRONTIER_OPEN_WEIGHT_CATALOG: readonly FrontierOpenWeightEntry[] = Object.freeze([
  { id: "Qwen/Qwen4-35B-A3B", family: "qwen4", modality: "llm-vlm", license: "Apache-2.0", releasedMonth: "2026-12", highlights: "35B/3B active, 1M context, 20B PLE ngram table, Dec 7 3-token MTP v2, native vision" },
  { id: "MiniMaxAI/MiniMax-M4", family: "minimax", modality: "llm-vlm", license: "Open-Weight (pending)", releasedMonth: "2026-12", highlights: "2.74T/66B active natively multimodal MoE" },
  { id: "Salesforce/SOV-Omni-1-Mini", family: "gemma4-omni", modality: "audio-s2s", license: "Apache-2.0", releasedMonth: "2026-12", highlights: "31.4B audio-native speech-to-action and bidirectional speech-to-speech" },
  { id: "CohereLabs/cohere-transcribe-2.0", family: "cohere-asr", modality: "asr", license: "Apache-2.0", releasedMonth: "2026-12", highlights: "2B + 450M Nano 14-language ASR with word timestamps and verbatim/clean toggle" },
  { id: "ibm-granite/granite-docling-v2", family: "granite-ocr", modality: "ocr-doc", license: "Apache-2.0", releasedMonth: "2026-11", highlights: "Local document-layout OCR + Granite Vision 5.0 4B companion" },
  { id: "amazon-fmr/Ergo", family: "ergo-moe", modality: "moe", license: "Open-Weight", releasedMonth: "2026-12", highlights: "1.1T MXFP4 MoE supported in llama.cpp v1.1.1 and mlx-vlm 0.8.4" },
  { id: "openbmb/MiniCPM5-15B-A2.5B", family: "minicpm5", modality: "llm-vlm", license: "Apache-2.0", releasedMonth: "2026-12", highlights: "15B/2.5B MoE + DSpark speculative drafting" },
  { id: "HeartMuLa/HeartMuLa-oss-3B", family: "heartmula", modality: "music", license: "Apache-2.0", releasedMonth: "2026-12", highlights: "48 kHz stereo song generation supported in mlx-serve 26.12.1" },
]);

/** Native engine pin upgrades that still need a GPU verification run. */
export const PENDING_ENGINE_PIN_UPGRADES = Object.freeze([
  { target: "llama.cpp", file: "packages/desktop/scripts/build-orvlet-engine.mjs", currentPin: "e50c254a (2026-11-21)", targetPin: "v1.1.1 / b13132 (2026-12-09)", deltaCommits: 529, highlights: "v1.0/v1.1 API, Qwen4, Ergo, MiniCPM5, Inkling2 DFlash2, OCP FP8 KV, pool_span/attn_scope" },
  { target: "mlx-swift", file: "packages/desktop/native/orvlet-engine/Package.swift", currentPin: "dbce77f5 (0.32.4)", targetPin: "0.33.1 (2026-12-07)", deltaCommits: 16, highlights: "Opt-in JACCL trait, zero-AsType bfloat16 scalar, checkpoint() gradient transform" },
  { target: "mlx-swift-lm", file: "packages/desktop/native/orvlet-engine/Package.swift", currentPin: "3b339ad6 (3.32.3)", targetPin: "3.33.0+HEAD (2026-12-09)", deltaCommits: 176, highlights: "MLXDecisions, post-image KV cache reuse (#873), Gemma4 MoE fused router, file-backed frozen embeddings" },
  { target: "argmax-oss-swift", file: "packages/desktop/native/orvlet-engine/Package.swift", currentPin: "1.1.0 (2026-08-06)", targetPin: "1.1.1+HEAD (2026-12-10)", deltaCommits: 30, highlights: "vDSP token/timestamp sampling (#575), zero-copy SpeakerKit chunk slicing (#550)" },
]);
