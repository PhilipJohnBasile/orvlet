// Any-size model run plan (row 2760, specs/model-run-plan.md). Pure: before a download it combines the
// fit verdict (rows 2301/2454), the quantization choice (row 2615), whether routed experts would stream
// from the SSD, and a speed that is either measured on this Mac, calibrated from measurements on this
// Mac, or stated as unknown. It never invents a number.
import { LARGE_MODEL_DISK_HEADROOM_BYTES, type LargeModelFitEstimate } from "./large-model-fit.js";
import { ORVLET_ENGINE_OVERHEAD_BYTES, quantizationBitsPerWeight } from "./local-model-fit.js";
import { recommendMeasuredQuant, type MeasuredQuantFamily } from "./measured-quant-choice.js";

const GIB = 1024 ** 3;
/** Fallback system reserve when the native governor has not reported its current budget. */
export const RUN_PLAN_SYSTEM_RESERVE_BYTES = 8 * GIB;
/** Complete baseline allowance: model overhead plus fallback per-turn working budget, not measured RSS. */
export const RUN_PLAN_TURN_MARGIN_BYTES = ORVLET_ENGINE_OVERHEAD_BYTES;

export interface PlanVariant {
  /** File or folder label, e.g. `Q4_K_M` build name or `mlx-4bit`. */
  readonly name: string;
  readonly format: "mlx" | "gguf";
  readonly quantization: string;
  readonly totalBytes: number;
  /** Selected download files, separate from target weight bytes. */
  readonly downloadBytes?: number;
  /** Non-expert weights, when the headers were read. */
  readonly denseBytes?: number;
  /** Routed-expert weights, when the model is a mixture of experts and the headers were read. */
  readonly routedExpertBytes?: number;
  /** The largest single decoder layer's routed-expert bytes (the streamed GGUF store's floor). */
  readonly largestLayerExpertBytes?: number;
  /** KV cache bytes for the configured context. */
  readonly kvBytes?: number;
  readonly contextTokens?: number;
}

export interface PlanModel {
  readonly repositoryId: string;
  readonly variants: readonly PlanVariant[];
  /** True when the architecture is a mixture of experts; undefined when the listing does not say. */
  readonly mixtureOfExperts: boolean | undefined;
  /** Parameters read per token (active parameters for a mixture of experts, all for dense). */
  readonly activeParameters?: number;
  /** Which engine route streams this model's routed experts, if any. */
  readonly streamingRoute?: "jangh" | "gguf-moe";
}

export interface MeasuredDecode {
  readonly repositoryId: string;
  readonly quantization: string;
  readonly tokensPerSecond: number;
  readonly variantName?: string;
  readonly contextTokens?: number;
  readonly budgetBytes?: number;
  readonly kvBits?: number;
  readonly basis?: string;
  readonly machine: string;
  /** "resident" or "streaming-routed-experts". */
  readonly residency: "resident" | "streaming-routed-experts";
}

export interface PlanCalibration {
  /** Native benchmark-owned estimates, explicitly distinct from target measurements. */
  readonly calibrated?: readonly MeasuredDecode[];
  readonly measured?: readonly MeasuredDecode[];
  /** Measured quant family (row 2615) for this model, when one exists. */
  readonly family?: MeasuredQuantFamily;
  /** Legacy storage calibration input; storage bandwidth alone does not qualify model speed. */
  readonly ssdReadBytesPerSecond?: number;
  readonly machine?: string;
}

export interface PlanMac {
  readonly totalMemoryBytes?: number;
  readonly freeDiskBytes?: number;
  /** The engine's resident budget when the user lowered it; default is memory minus the system reserve. */
  readonly budgetBytes?: number;
}

export type PlanResidency = "resident" | "streaming-routed-experts" | "cannot-run" | "unknown";

export interface PlanSpeed {
  readonly kind: "measured" | "calibrated" | "unknown";
  readonly decodeTokensPerSecond?: number;
  /** One sentence naming what the number rests on. */
  readonly basis: string;
}

export interface PlanLoadOptions {
  /** Resident budget the load is given; a load that does not fit it streams or is refused. */
  readonly budgetBytes: number;
  readonly expectResidency: "resident" | "streaming-routed-experts";
}

export interface PlanMemoryForecast {
  readonly residency: PlanResidency;
  readonly weightsBytes: number;
  readonly kvBytes?: number;
  readonly contextTokens?: number;
  readonly runtimeAllowanceBytes: number;
  readonly requiredBytes?: number;
  readonly streamingFloorBytes?: number;
  readonly budgetBytes: number;
  readonly downloadBytes: number;
}

export interface ModelRunPlan {
  readonly repositoryId: string;
  readonly variant?: PlanVariant;
  readonly residency: PlanResidency;
  readonly streamsExpertsFromSsd: boolean;
  readonly fit?: LargeModelFitEstimate;
  readonly memory?: PlanMemoryForecast;
  readonly speed: PlanSpeed;
  readonly quantReason: string;
  readonly loadOptions?: PlanLoadOptions;
  /** Plain sentences for the Model library, in reading order. */
  readonly lines: readonly string[];
}

const gb = (bytes: number) => `${(bytes / GIB).toFixed(bytes >= 10 * GIB ? 0 : 1)} GiB`;

function knownBytes(value: number | undefined, zero = false): value is number {
  return value !== undefined && Number.isFinite(value) && (zero ? value >= 0 : value > 0);
}
function residentBytes(v: PlanVariant): number | undefined {
  return knownBytes(v.totalBytes) && knownBytes(v.kvBytes, true) ? v.totalBytes + v.kvBytes + RUN_PLAN_TURN_MARGIN_BYTES : undefined;
}

/** The streamed GGUF admission floor: dense + one layer of experts + KV + margin (row 1974). */
function streamedFloorBytes(v: PlanVariant): number | undefined {
  if (!knownBytes(v.denseBytes, true) || !knownBytes(v.largestLayerExpertBytes) || !knownBytes(v.kvBytes, true)) return undefined;
  return v.denseBytes + v.largestLayerExpertBytes + v.kvBytes + RUN_PLAN_TURN_MARGIN_BYTES;
}

function classify(model: PlanModel, v: PlanVariant, budget: number): PlanResidency {
  const required = residentBytes(v);
  if (required === undefined) return "unknown";
  if (required <= budget) return "resident";
  if (model.mixtureOfExperts === undefined) return "unknown";
  if (!model.mixtureOfExperts || !model.streamingRoute) return "cannot-run";
  const floor = streamedFloorBytes(v);
  if (floor === undefined) return "unknown";
  return floor <= budget ? "streaming-routed-experts" : "cannot-run";
}

function speedFor(model: PlanModel, v: PlanVariant, residency: PlanResidency, cal: PlanCalibration, budget: number): PlanSpeed {
  const exact = cal.measured?.find(
    (m) => (residency === "resident" || residency === "streaming-routed-experts") &&
      Number.isFinite(m.tokensPerSecond) && m.tokensPerSecond > 0 &&
      m.repositoryId.toLowerCase() === model.repositoryId.toLowerCase() && m.quantization === v.quantization && m.residency === residency &&
      (m.variantName === undefined || m.variantName === v.name) &&
      (m.contextTokens === undefined || m.contextTokens === v.contextTokens) &&
      (m.budgetBytes === undefined || m.budgetBytes === budget) && (m.kvBits === undefined || m.kvBits === 16),
  );
  if (exact) {
    return { kind: "measured", decodeTokensPerSecond: exact.tokensPerSecond, basis: exact.basis ?? `Measured at ${exact.tokensPerSecond.toFixed(1)} tok/s on ${exact.machine}.` };
  }
  const estimate = cal.calibrated?.find(m => residency === "resident" && m.residency === "resident" &&
    m.repositoryId === model.repositoryId && m.quantization === v.quantization && m.variantName === v.name &&
    m.contextTokens === v.contextTokens && m.budgetBytes === budget && m.kvBits === 16 &&
    Number.isFinite(m.tokensPerSecond) && m.tokensPerSecond > 0 && Boolean(m.basis));
  if (estimate) return { kind: "calibrated", decodeTokensPerSecond: estimate.tokensPerSecond, basis: estimate.basis! };
  const bits = quantizationBitsPerWeight(v.quantization);
  if (residency === "resident" && bits) {
    // Only between two measured quantizations of the same model on this Mac; never extrapolated.
    const points = (cal.measured ?? [])
      .filter((m) => m.variantName === undefined && m.contextTokens === undefined && m.budgetBytes === undefined && m.kvBits === undefined && Number.isFinite(m.tokensPerSecond) && m.tokensPerSecond > 0 && m.residency === "resident" && m.repositoryId.toLowerCase() === model.repositoryId.toLowerCase())
      .flatMap((m) => {
        const b = quantizationBitsPerWeight(m.quantization);
        return b ? [{ bits: b, tps: m.tokensPerSecond, machine: m.machine }] : [];
      });
    const below = points.filter((p) => p.bits <= bits).sort((x, y) => y.bits - x.bits)[0];
    const above = points.filter((p) => p.bits >= bits).sort((x, y) => x.bits - y.bits)[0];
    if (below && above) {
      const low = Math.min(below.tps, above.tps);
      const high = Math.max(below.tps, above.tps);
      return {
        kind: "calibrated",
        decodeTokensPerSecond: low,
        basis: `Between the ${low.toFixed(1)} and ${high.toFixed(1)} tok/s measured on ${below.machine} for the neighbouring quantizations; not measured at ${v.quantization}.`,
      };
    }
  }
  return { kind: "unknown", basis: "No measurement or calibration on this Mac covers this model and quantization, so its speed is not stated." };
}

/**
 * The plan for one model on one Mac. With several variants it picks the best one that runs resident,
 * using the measured quant family when it covers them; when none fits it picks the largest variant
 * that streams its routed experts; otherwise it reports why nothing runs.
 */
export function planModelRun(model: PlanModel, mac: PlanMac, calibration: PlanCalibration = {}): ModelRunPlan {
  const memory = mac.totalMemoryBytes;
  if (!knownBytes(memory) || model.variants.length === 0 || (mac.budgetBytes !== undefined && !knownBytes(mac.budgetBytes))) {
    return {
      repositoryId: model.repositoryId, residency: "unknown", streamsExpertsFromSsd: false,
      speed: { kind: "unknown", basis: "This Mac's memory or the model's files are not known, so no plan is made." },
      quantReason: "No variant could be assessed.", lines: ["No plan yet: this Mac's memory or the model's file sizes are unknown."],
    };
  }
  const budget = mac.budgetBytes ?? Math.max(memory - RUN_PLAN_SYSTEM_RESERVE_BYTES, 0);
  const assessed = model.variants.map((variant) => ({ variant, residency: classify(model, variant, budget) }));
  const resident = assessed.filter((entry) => entry.residency === "resident");
  const streaming = assessed.filter((entry) => entry.residency === "streaming-routed-experts");
  let chosen: (typeof assessed)[number] | undefined;
  let quantReason = "";
  if (resident.length > 0) {
    const family = calibration.family;
    const measured = family ? recommendMeasuredQuant({ ...family, runs: family.runs.filter((run) => resident.some((entry) => entry.variant.quantization === run.quantization)) }) : undefined;
    if (measured) {
      chosen = resident.find((entry) => entry.variant.quantization === measured.recommended.quantization);
      quantReason = `Measured on this Mac: ${measured.reason}`;
    }
    if (!chosen) {
      chosen = [...resident].sort((a, b) => (quantizationBitsPerWeight(b.variant.quantization) ?? 0) - (quantizationBitsPerWeight(a.variant.quantization) ?? 0))[0];
      quantReason = "The highest-precision variant that fits in memory; this choice is not a speed ranking.";
    }
  } else if (streaming.length > 0) {
    chosen = [...streaming].sort((a, b) => b.variant.totalBytes - a.variant.totalBytes)[0];
    quantReason = "Nothing fits fully in memory; this is the largest variant whose dense weights and one expert layer fit, with routed experts read from the SSD.";
  } else {
    chosen = [...assessed].sort((a, b) => a.variant.totalBytes - b.variant.totalBytes)[0];
    quantReason = assessed.some(entry => entry.residency === "unknown")
      ? "Some memory requirements are unknown; this is the smallest available variant."
      : "No variant fits this governor forecast; this is the smallest.";
  }
  const { variant, residency } = chosen!;
  const requiredBytes = residentBytes(variant);
  const streamingFloor = streamedFloorBytes(variant);
  const downloadBytes = knownBytes(variant.downloadBytes, true) ? variant.downloadBytes : variant.totalBytes;
  const diskNeedBytes = downloadBytes + LARGE_MODEL_DISK_HEADROOM_BYTES;
  const diskTooSmall = mac.freeDiskBytes !== undefined && mac.freeDiskBytes < diskNeedBytes;
  const finalResidency: PlanResidency = diskTooSmall ? "cannot-run" : residency;
  const speed = speedFor(model, variant, finalResidency, calibration, budget);
  const memoryForecast: PlanMemoryForecast = {
    residency, weightsBytes: variant.totalBytes, ...(knownBytes(variant.kvBytes, true) ? { kvBytes: variant.kvBytes } : {}),
    ...(variant.contextTokens !== undefined ? { contextTokens: variant.contextTokens } : {}),
    runtimeAllowanceBytes: RUN_PLAN_TURN_MARGIN_BYTES, budgetBytes: budget, downloadBytes,
    ...(requiredBytes !== undefined ? { requiredBytes } : {}), ...(streamingFloor !== undefined ? { streamingFloorBytes: streamingFloor } : {}),
  };
  const lines: string[] = [];
  if (residency === "resident") {
    lines.push(`Runs fully in memory as ${variant.quantization}: estimated budget use ${gb(requiredBytes!)} of ${gb(budget)} governor budget.`);
  } else if (residency === "streaming-routed-experts") {
    lines.push(`Runs larger than memory as ${variant.quantization}: ${gb(variant.totalBytes)} of weights, dense weights and a working set of routed experts in memory (at least ${gb(streamingFloor!)} of ${gb(budget)} governor budget), the rest of the routed experts read from the SSD as tokens need them.`);
  } else if (residency === "cannot-run") {
    lines.push(`This context's forecast does not fit ${gb(budget)} of governor budget and has no known streaming plan. Choose another context or budget; native admission remains authoritative.`);
  } else {
    lines.push(!knownBytes(variant.kvBytes, true) ? "KV memory at this context is unknown; no runnable memory plan is established."
      : "Whether it can stream from the SSD is not known until its file headers are read.");
  }
  if (diskTooSmall) {
    lines[0] = "Memory forecast: " + lines[0];
    lines.unshift(`Cannot be downloaded with the reserved headroom: ${gb(diskNeedBytes)} is needed and ${gb(mac.freeDiskBytes!)} is free.`);
  }
  if (requiredBytes !== undefined) {
    lines.push(`Full-context forecast: target weights ${gb(variant.totalBytes)} + FP16 KV ${gb(variant.kvBytes!)}${variant.contextTokens ? ` at ${variant.contextTokens.toLocaleString("en-US")} tokens` : ""} + runtime allowance ${gb(RUN_PLAN_TURN_MARGIN_BYTES)} = ${gb(requiredBytes)}. This is conservative budget planning, not measured resident memory; native phase pricing can differ.`);
  }
  lines.push(`Download: ${gb(downloadBytes)} of selected files plus ${gb(LARGE_MODEL_DISK_HEADROOM_BYTES)} disk headroom.${mac.freeDiskBytes === undefined ? " Free disk space is unknown; download admission checks the destination." : ` ${gb(mac.freeDiskBytes)} is free.`}`);
  const fit: LargeModelFitEstimate = {
    verdict: finalResidency === "resident" ? "in-memory" : finalResidency === "streaming-routed-experts" ? "ssd-paging" : finalResidency,
    totalBytes: downloadBytes, ...(requiredBytes !== undefined ? { residentBytes: requiredBytes, share: requiredBytes / memory } : {}),
    ...(residency === "streaming-routed-experts" ? { pagedResidentBytes: streamingFloor } : {}),
    diskNeedBytes, ...(mac.freeDiskBytes !== undefined ? { freeDiskBytes: mac.freeDiskBytes } : {}),
    explanation: lines[0]!, reasons: lines.slice(1),
  };
  lines.push(quantReason);
  lines.push(`Speed: ${speed.basis}`);
  return {
    repositoryId: model.repositoryId, variant, residency: finalResidency, streamsExpertsFromSsd: finalResidency === "streaming-routed-experts",
    fit, memory: memoryForecast, speed, quantReason,
    ...(finalResidency === "resident" || finalResidency === "streaming-routed-experts"
      ? { loadOptions: { budgetBytes: budget, expectResidency: finalResidency } } : {}),
    lines,
  };
}
