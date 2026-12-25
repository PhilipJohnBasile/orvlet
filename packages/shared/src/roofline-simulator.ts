// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Interactive Apple Silicon Inference Physics / Roofline & KV-Cache Bandwidth Simulator
// (row 3282, promoting science-001; specs/roofline-and-concurrency-bench.md).
// Pure math: zero I/O, zero network calls. Every physics output is explicitly labeled as a
// theoretical bound and kept strictly separate from committed measured same-Mac receipts.
import { SPEED_QUALITY_FRONTIER_SNAPSHOT } from "./speed-quality-frontier-snapshot.js";

const GIB = 1024 ** 3;
/** Default runtime & activation overhead matching ORVLET_ENGINE_OVERHEAD_BYTES (3 GiB). */
export const ROOFLINE_RUNTIME_OVERHEAD_BYTES = 3 * GIB;
/** Default usable unified-memory budget share (Apple Silicon Metal recommended working set ~75%). */
export const ROOFLINE_USABLE_RAM_FRACTION = 0.75;
/** Realistic sustained bandwidth efficiency heuristic shown alongside the 100% ideal roofline. */
export const ROOFLINE_SUSTAINED_EFFICIENCY = 0.75;
/** Context sweep ticks (4K to 256K tokens) used for KV growth and throughput decay curves. */
export const ROOFLINE_CONTEXT_STEPS = [4_096, 8_192, 16_384, 32_768, 65_536, 131_072, 262_144] as const;

export type AppleSiliconFamily = "M1" | "M2" | "M3" | "M4" | "M5" | "M6";
export type AppleSiliconTier = "Base" | "Pro" | "Max" | "Ultra";
export type ChipSpecBasis = "published-apple-spec" | "projected-estimate";

export interface AppleSiliconChipProfile {
  readonly id: string;
  readonly family: AppleSiliconFamily;
  readonly tier: AppleSiliconTier;
  readonly name: string;
  /** Unified memory bandwidth in GB/s (1 GB = 1e9 bytes). */
  readonly memoryBandwidthGBps: number;
  /** Peak FP16/BF16 GPU throughput in TFLOPS (1 TFLOP = 1e12 FLOPs/s). */
  readonly fp16Tflops: number;
  /** Common unified RAM configurations in GiB/GB. */
  readonly ramOptionsGB: readonly number[];
  readonly defaultRamGB: number;
  /** Explicitly separates shipped published specs from projected next-generation estimates. */
  readonly specBasis: ChipSpecBasis;
}

export const APPLE_SILICON_CHIPS: readonly AppleSiliconChipProfile[] = [
  { id: "m1", family: "M1", tier: "Base", name: "Apple M1", memoryBandwidthGBps: 68.25, fp16Tflops: 5.2, ramOptionsGB: [8, 16], defaultRamGB: 16, specBasis: "published-apple-spec" },
  { id: "m1-pro", family: "M1", tier: "Pro", name: "Apple M1 Pro", memoryBandwidthGBps: 200, fp16Tflops: 10.4, ramOptionsGB: [16, 32], defaultRamGB: 32, specBasis: "published-apple-spec" },
  { id: "m1-max", family: "M1", tier: "Max", name: "Apple M1 Max", memoryBandwidthGBps: 400, fp16Tflops: 20.8, ramOptionsGB: [32, 64], defaultRamGB: 64, specBasis: "published-apple-spec" },
  { id: "m1-ultra", family: "M1", tier: "Ultra", name: "Apple M1 Ultra", memoryBandwidthGBps: 800, fp16Tflops: 41.6, ramOptionsGB: [64, 128], defaultRamGB: 128, specBasis: "published-apple-spec" },
  { id: "m2", family: "M2", tier: "Base", name: "Apple M2", memoryBandwidthGBps: 100, fp16Tflops: 7.1, ramOptionsGB: [8, 16, 24], defaultRamGB: 16, specBasis: "published-apple-spec" },
  { id: "m2-pro", family: "M2", tier: "Pro", name: "Apple M2 Pro", memoryBandwidthGBps: 200, fp16Tflops: 13.6, ramOptionsGB: [16, 32], defaultRamGB: 32, specBasis: "published-apple-spec" },
  { id: "m2-max", family: "M2", tier: "Max", name: "Apple M2 Max", memoryBandwidthGBps: 400, fp16Tflops: 27.2, ramOptionsGB: [32, 64, 96], defaultRamGB: 64, specBasis: "published-apple-spec" },
  { id: "m2-ultra", family: "M2", tier: "Ultra", name: "Apple M2 Ultra", memoryBandwidthGBps: 800, fp16Tflops: 54.4, ramOptionsGB: [64, 128, 192], defaultRamGB: 128, specBasis: "published-apple-spec" },
  { id: "m3", family: "M3", tier: "Base", name: "Apple M3", memoryBandwidthGBps: 100, fp16Tflops: 8.2, ramOptionsGB: [8, 16, 24], defaultRamGB: 16, specBasis: "published-apple-spec" },
  { id: "m3-pro", family: "M3", tier: "Pro", name: "Apple M3 Pro", memoryBandwidthGBps: 150, fp16Tflops: 14.8, ramOptionsGB: [18, 36], defaultRamGB: 36, specBasis: "published-apple-spec" },
  { id: "m3-max", family: "M3", tier: "Max", name: "Apple M3 Max", memoryBandwidthGBps: 400, fp16Tflops: 32.8, ramOptionsGB: [36, 48, 64, 128], defaultRamGB: 64, specBasis: "published-apple-spec" },
  { id: "m3-ultra", family: "M3", tier: "Ultra", name: "Apple M3 Ultra", memoryBandwidthGBps: 819, fp16Tflops: 65.6, ramOptionsGB: [96, 256, 512], defaultRamGB: 256, specBasis: "published-apple-spec" },
  { id: "m4", family: "M4", tier: "Base", name: "Apple M4", memoryBandwidthGBps: 120, fp16Tflops: 9.2, ramOptionsGB: [16, 24, 32], defaultRamGB: 24, specBasis: "published-apple-spec" },
  { id: "m4-pro", family: "M4", tier: "Pro", name: "Apple M4 Pro", memoryBandwidthGBps: 273, fp16Tflops: 18.4, ramOptionsGB: [24, 48, 64], defaultRamGB: 48, specBasis: "published-apple-spec" },
  { id: "m4-max", family: "M4", tier: "Max", name: "Apple M4 Max", memoryBandwidthGBps: 546, fp16Tflops: 36.8, ramOptionsGB: [36, 48, 64, 128], defaultRamGB: 128, specBasis: "published-apple-spec" },
  { id: "m4-ultra", family: "M4", tier: "Ultra", name: "Apple M4 Ultra", memoryBandwidthGBps: 1092, fp16Tflops: 73.6, ramOptionsGB: [96, 192, 256, 512], defaultRamGB: 256, specBasis: "projected-estimate" },
  { id: "m5", family: "M5", tier: "Base", name: "Apple M5", memoryBandwidthGBps: 153, fp16Tflops: 12.5, ramOptionsGB: [16, 24, 32], defaultRamGB: 24, specBasis: "published-apple-spec" },
  { id: "m5-pro", family: "M5", tier: "Pro", name: "Apple M5 Pro", memoryBandwidthGBps: 307, fp16Tflops: 25.0, ramOptionsGB: [24, 48, 64], defaultRamGB: 48, specBasis: "published-apple-spec" },
  { id: "m5-max", family: "M5", tier: "Max", name: "Apple M5 Max", memoryBandwidthGBps: 614, fp16Tflops: 50.0, ramOptionsGB: [48, 64, 128], defaultRamGB: 128, specBasis: "published-apple-spec" },
  { id: "m5-ultra", family: "M5", tier: "Ultra", name: "Apple M5 Ultra", memoryBandwidthGBps: 1228, fp16Tflops: 100.0, ramOptionsGB: [128, 256, 512], defaultRamGB: 256, specBasis: "projected-estimate" },
  { id: "m6", family: "M6", tier: "Base", name: "Apple M6 (projected)", memoryBandwidthGBps: 180, fp16Tflops: 16.0, ramOptionsGB: [24, 32, 48], defaultRamGB: 32, specBasis: "projected-estimate" },
  { id: "m6-pro", family: "M6", tier: "Pro", name: "Apple M6 Pro (projected)", memoryBandwidthGBps: 360, fp16Tflops: 32.0, ramOptionsGB: [32, 48, 64, 96], defaultRamGB: 64, specBasis: "projected-estimate" },
  { id: "m6-max", family: "M6", tier: "Max", name: "Apple M6 Max (projected)", memoryBandwidthGBps: 720, fp16Tflops: 64.0, ramOptionsGB: [64, 128, 192], defaultRamGB: 128, specBasis: "projected-estimate" },
  { id: "m6-ultra", family: "M6", tier: "Ultra", name: "Apple M6 Ultra (projected)", memoryBandwidthGBps: 1440, fp16Tflops: 128.0, ramOptionsGB: [128, 256, 512], defaultRamGB: 256, specBasis: "projected-estimate" },
];

export interface WeightPrecisionOption {
  readonly id: string;
  readonly label: string;
  /** Effective bits per weight including quantization block scales/biases. */
  readonly bitsPerWeight: number;
}

export const WEIGHT_PRECISION_OPTIONS: readonly WeightPrecisionOption[] = [
  { id: "fp16", label: "FP16 / BF16 (16 bpw)", bitsPerWeight: 16.0 },
  { id: "q8_0", label: "Q8_0 (8.5 bpw)", bitsPerWeight: 8.5 },
  { id: "q6_k", label: "Q6_K (6.56 bpw)", bitsPerWeight: 6.56 },
  { id: "q4_k_m", label: "Q4_K_M (4.85 bpw)", bitsPerWeight: 4.85 },
  { id: "q4_0", label: "Q4_0 (4.55 bpw)", bitsPerWeight: 4.55 },
  { id: "mlx-4bit", label: "MLX 4-bit (4.5 bpw)", bitsPerWeight: 4.5 },
  { id: "iq3_xs", label: "IQ3_XS (3.3 bpw)", bitsPerWeight: 3.3 },
  { id: "q2_k", label: "Q2_K (2.63 bpw)", bitsPerWeight: 2.63 },
];

export interface KvPrecisionOption {
  readonly id: string;
  readonly label: string;
  readonly keyBits: number;
  readonly valueBits: number;
  readonly asymmetric: boolean;
}

export const KV_PRECISION_OPTIONS: readonly KvPrecisionOption[] = [
  { id: "fp16", label: "FP16 K / FP16 V (symmetric)", keyBits: 16, valueBits: 16, asymmetric: false },
  { id: "q8", label: "Q8 K / Q8 V (symmetric)", keyBits: 8.5, valueBits: 8.5, asymmetric: false },
  { id: "q8k-q4v", label: "Q8 K + Q4 V (asymmetric)", keyBits: 8.5, valueBits: 4.5, asymmetric: true },
  { id: "q8k-tq3v", label: "Q8 K + TurboQuant-3 V (asymmetric)", keyBits: 8.5, valueBits: 3.25, asymmetric: true },
  { id: "q4", label: "Q4 K / Q4 V (symmetric)", keyBits: 4.5, valueBits: 4.5, asymmetric: false },
];

export interface RooflineModelGeometry {
  readonly layers: number;
  readonly kvHeads: number;
  readonly headDim: number;
}

export interface RooflineSimulationInput {
  readonly chipId: string;
  readonly unifiedMemoryGB?: number;
  /** Parameters read per generated token in billions (equals totalParamsB for dense models). */
  readonly activeParamsB: number;
  /** Total resident parameters in billions (larger than activeParamsB for MoE models). */
  readonly totalParamsB?: number;
  readonly weightPrecisionId: string;
  readonly kvPrecisionId: string;
  /** Context length in tokens (4,096 to 262,144). */
  readonly contextTokens: number;
  /** Concurrent decode batch size (default 1). */
  readonly batchSize?: number;
  /** Optional explicit attention geometry; falls back to typical GQA shape for totalParamsB. */
  readonly geometry?: RooflineModelGeometry;
}

export type RooflineRegime = "compute-bound" | "memory-bandwidth-bound";

export interface RooflineContextPoint {
  readonly contextTokens: number;
  readonly kvCacheGiB: number;
  readonly totalResidentGiB: number;
  readonly fitsMemory: boolean;
  readonly decodeTrafficGiBPerStep: number;
  readonly theoreticalDecodeTps: number;
  readonly sustainedDecodeTps: number;
}

export interface RooflineSimulationResult {
  readonly provenance: "theoretical-physics-bound";
  readonly chip: AppleSiliconChipProfile;
  readonly unifiedMemoryGB: number;
  readonly usableBudgetGiB: number;
  readonly weightPrecision: WeightPrecisionOption;
  readonly kvPrecision: KvPrecisionOption;
  readonly geometry: RooflineModelGeometry;
  readonly isMoe: boolean;
  readonly activeParamsB: number;
  readonly totalParamsB: number;
  readonly contextTokens: number;
  readonly batchSize: number;
  /** Ridge point in FLOPs/byte separating memory-bandwidth-bound and compute-bound regimes. */
  readonly ridgePointFlopsPerByte: number;
  readonly kvBytesPerToken: number;
  readonly activeWeightGiB: number;
  readonly totalWeightGiB: number;
  readonly kvCacheGiB: number;
  readonly totalResidentGiB: number;
  readonly fitsSelectedContext: boolean;
  readonly decodeArithmeticIntensity: number;
  readonly decodeRegime: RooflineRegime;
  readonly prefillArithmeticIntensity: number;
  readonly prefillRegime: RooflineRegime;
  /** Ideal 100% physics ceiling in aggregate tok/s (never a hardware measurement). */
  readonly theoreticalDecodeTps: number;
  /** Ideal 100% physics ceiling per stream in tok/s. */
  readonly theoreticalPerStreamDecodeTps: number;
  /** 75% sustained utilization heuristic in aggregate tok/s (still theoretical). */
  readonly sustainedDecodeTps: number;
  readonly theoreticalPrefillTps: number;
  /** Context length where resident weights + KV + overhead exceed usable unified RAM budget. */
  readonly memoryCliffTokens: number;
  /** Context length where KV-cache read bytes equal active weight bytes (50% decode speed). */
  readonly bandwidthCliffTokens: number;
  readonly curve: readonly RooflineContextPoint[];
}

export interface MeasuredReferenceReceipt {
  readonly provenance: "measured-m5-max-receipt";
  readonly family: string;
  readonly displayName: string;
  readonly checkpoint: string;
  readonly machine: string;
  readonly engine: string;
  readonly decodeTps: number;
  readonly prefillTps: number | null;
  readonly measuredAt: string;
}

export function getChipProfile(chipId: string): AppleSiliconChipProfile {
  return APPLE_SILICON_CHIPS.find((chip) => chip.id === chipId) ?? APPLE_SILICON_CHIPS.find((chip) => chip.id === "m5-max")!;
}

export function getWeightPrecision(id: string): WeightPrecisionOption {
  return WEIGHT_PRECISION_OPTIONS.find((item) => item.id === id) ?? WEIGHT_PRECISION_OPTIONS[5]!;
}

export function getKvPrecision(id: string): KvPrecisionOption {
  return KV_PRECISION_OPTIONS.find((item) => item.id === id) ?? KV_PRECISION_OPTIONS[0]!;
}

/** Matches an OS-reported chip string (e.g. "Apple M5 Max") and RAM to the nearest profile. */
export function matchAppleSiliconChip(
  chipName: string | undefined,
  totalMemoryBytes?: number,
): { readonly chip: AppleSiliconChipProfile; readonly unifiedMemoryGB: number; readonly detected: boolean } {
  const normalized = chipName?.trim().toLowerCase() ?? "";
  const match = /\bm([1-6])(?:\s+(pro|max|ultra))?\b/u.exec(normalized);
  const chip = match
    ? getChipProfile(match[2] ? `m${match[1]}-${match[2]}` : `m${match[1]}`)
    : getChipProfile("m5-max");
  const ramGB =
    totalMemoryBytes && Number.isFinite(totalMemoryBytes) && totalMemoryBytes > 0
      ? Math.max(8, Math.round(totalMemoryBytes / GIB))
      : chip.defaultRamGB;
  return { chip, unifiedMemoryGB: ramGB, detected: Boolean(match) };
}

/** Typical GQA geometry when the user dials parameter counts rather than loading a model header. */
export function typicalGqaGeometry(totalParamsB: number): RooflineModelGeometry {
  if (totalParamsB <= 2) return { layers: 28, kvHeads: 4, headDim: 128 };
  if (totalParamsB <= 5) return { layers: 32, kvHeads: 6, headDim: 128 };
  if (totalParamsB <= 14) return { layers: 36, kvHeads: 8, headDim: 128 };
  if (totalParamsB <= 36) return { layers: 64, kvHeads: 8, headDim: 128 };
  return { layers: 80, kvHeads: 8, headDim: 128 };
}

/** KV cache bytes per token supporting both symmetric and asymmetric key/value bit-widths. */
export function kvCacheBytesPerTokenForPrecision(
  geometry: RooflineModelGeometry,
  kvPrecision: Pick<KvPrecisionOption, "keyBits" | "valueBits">,
): number {
  return geometry.layers * geometry.kvHeads * geometry.headDim * ((kvPrecision.keyBits + kvPrecision.valueBits) / 8);
}

/** Computes roofline arithmetic intensity, regime, KV growth curve, and context cliffs. */
export function simulateAppleSiliconRoofline(input: RooflineSimulationInput): RooflineSimulationResult {
  const chip = getChipProfile(input.chipId);
  const weightPrecision = getWeightPrecision(input.weightPrecisionId);
  const kvPrecision = getKvPrecision(input.kvPrecisionId);
  const activeParamsB = Math.max(0.5, Math.min(1_000, input.activeParamsB));
  const totalParamsB = Math.max(activeParamsB, Math.min(2_000, input.totalParamsB ?? activeParamsB));
  const contextTokens = Math.max(4_096, Math.min(262_144, Math.round(input.contextTokens)));
  const batchSize = Math.max(1, Math.min(32, Math.round(input.batchSize ?? 1)));
  const unifiedMemoryGB = Math.max(8, input.unifiedMemoryGB ?? chip.defaultRamGB);
  const geometry = input.geometry ?? typicalGqaGeometry(totalParamsB);

  const bandwidthBytesPerSec = chip.memoryBandwidthGBps * 1e9;
  const peakFlopsPerSec = chip.fp16Tflops * 1e12;
  const ridgePointFlopsPerByte = peakFlopsPerSec / bandwidthBytesPerSec;

  const activeWeightBytes = activeParamsB * 1e9 * (weightPrecision.bitsPerWeight / 8);
  const totalWeightBytes = totalParamsB * 1e9 * (weightPrecision.bitsPerWeight / 8);
  const kvBytesPerToken = kvCacheBytesPerTokenForPrecision(geometry, kvPrecision);
  const usableBudgetBytes = unifiedMemoryGB * GIB * ROOFLINE_USABLE_RAM_FRACTION;

  const evaluateContext = (tokens: number): RooflineContextPoint => {
    const kvBytes = kvBytesPerToken * tokens;
    const residentBytes = totalWeightBytes + kvBytes * batchSize + ROOFLINE_RUNTIME_OVERHEAD_BYTES;
    const decodeBytesPerStep = activeWeightBytes + kvBytes * batchSize;
    const memoryTps = (bandwidthBytesPerSec / decodeBytesPerStep) * batchSize;
    const computeTps = peakFlopsPerSec / (2 * activeParamsB * 1e9);
    const theoreticalDecodeTps = Math.min(memoryTps, computeTps);
    return {
      contextTokens: tokens,
      kvCacheGiB: (kvBytes * batchSize) / GIB,
      totalResidentGiB: residentBytes / GIB,
      fitsMemory: residentBytes <= usableBudgetBytes,
      decodeTrafficGiBPerStep: decodeBytesPerStep / GIB,
      theoreticalDecodeTps,
      sustainedDecodeTps: theoreticalDecodeTps * ROOFLINE_SUSTAINED_EFFICIENCY,
    };
  };

  const selected = evaluateContext(contextTokens);
  const kvBytesSelected = kvBytesPerToken * contextTokens * batchSize;
  const decodeBytesPerStep = activeWeightBytes + kvBytesSelected;
  const decodeFlopsPerStep = 2 * activeParamsB * 1e9 * batchSize;
  const decodeArithmeticIntensity = decodeFlopsPerStep / decodeBytesPerStep;
  const decodeRegime: RooflineRegime =
    decodeArithmeticIntensity >= ridgePointFlopsPerByte ? "compute-bound" : "memory-bandwidth-bound";

  const prefillBytes = activeWeightBytes + kvBytesPerToken * contextTokens;
  const prefillFlops = 2 * activeParamsB * 1e9 * contextTokens;
  const prefillArithmeticIntensity = prefillFlops / prefillBytes;
  const prefillRegime: RooflineRegime =
    prefillArithmeticIntensity >= ridgePointFlopsPerByte ? "compute-bound" : "memory-bandwidth-bound";
  const theoreticalPrefillTps = Math.min(
    peakFlopsPerSec / (2 * activeParamsB * 1e9),
    (bandwidthBytesPerSec / prefillBytes) * contextTokens,
  );

  const availableForKvBytes = usableBudgetBytes - totalWeightBytes - ROOFLINE_RUNTIME_OVERHEAD_BYTES;
  const memoryCliffTokens =
    availableForKvBytes <= 0 ? 0 : Math.floor(availableForKvBytes / (kvBytesPerToken * batchSize));
  const bandwidthCliffTokens = Math.floor(activeWeightBytes / (kvBytesPerToken * batchSize));
  const curve = ROOFLINE_CONTEXT_STEPS.map(evaluateContext);

  return {
    provenance: "theoretical-physics-bound",
    chip,
    unifiedMemoryGB,
    usableBudgetGiB: usableBudgetBytes / GIB,
    weightPrecision,
    kvPrecision,
    geometry,
    isMoe: totalParamsB > activeParamsB,
    activeParamsB,
    totalParamsB,
    contextTokens,
    batchSize,
    ridgePointFlopsPerByte,
    kvBytesPerToken,
    activeWeightGiB: activeWeightBytes / GIB,
    totalWeightGiB: totalWeightBytes / GIB,
    kvCacheGiB: selected.kvCacheGiB,
    totalResidentGiB: selected.totalResidentGiB,
    fitsSelectedContext: selected.fitsMemory,
    decodeArithmeticIntensity,
    decodeRegime,
    prefillArithmeticIntensity,
    prefillRegime,
    theoreticalDecodeTps: selected.theoreticalDecodeTps,
    theoreticalPerStreamDecodeTps: selected.theoreticalDecodeTps / batchSize,
    sustainedDecodeTps: selected.sustainedDecodeTps,
    theoreticalPrefillTps,
    memoryCliffTokens,
    bandwidthCliffTokens,
    curve,
  };
}

/**
 * Returns real committed Apple M5 Max measurements from the speed-quality frontier snapshot
 * (row 2926), strictly tagged as measured receipts so UI never conflates physics estimates with
 * observed hardware runs.
 */
export function getMeasuredM5MaxReferenceReceipts(): readonly MeasuredReferenceReceipt[] {
  const receipts: MeasuredReferenceReceipt[] = [];
  for (const family of SPEED_QUALITY_FRONTIER_SNAPSHOT.families) {
    const orvlet = family.points.find((point) => point.engine.startsWith("orvlet")) ?? family.points[0];
    if (!orvlet) continue;
    receipts.push({
      provenance: "measured-m5-max-receipt",
      family: family.family,
      displayName: family.displayName,
      checkpoint: family.checkpoint,
      machine: family.machine,
      engine: orvlet.engine,
      decodeTps: orvlet.decodeTps,
      prefillTps: orvlet.prefillTps,
      measuredAt: family.measuredAt,
    });
  }
  return receipts;
}
