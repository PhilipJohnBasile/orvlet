import type { OrvletEngineModelDetails } from "@orvlet/shared";
import type { MeasuredDecode } from "@orvlet/shared/model-run-plan";

/** Native owner matched artifact hashes/current runtime; the planner also matches execution conditions. */
export function modelPlanMeasurements(details: OrvletEngineModelDetails, generation?: number): MeasuredDecode[] {
  if (generation === undefined || details.measuredPlanGeneration !== generation) return [];
  return (details.measuredPlanSpeeds ?? []).filter(point => point.source === (details.source ?? "huggingface") &&
    point.repository === details.id && point.revision === details.revision &&
    (details.format === "gguf" ? details.variants.some(variant => variant.name === point.variant) : point.variant == null))
    .flatMap(point => {
      const variant = details.format === "gguf" ? details.variants.find(variant => variant.name === point.variant) : undefined;
      const quantization = variant?.quantization ?? details.quantization;
      if (!quantization) return [];
      return [{ repositoryId: details.id, quantization, tokensPerSecond: point.tokensPerSecond,
        machine: point.machine, residency: point.residency, variantName: point.variant ?? details.id,
        contextTokens: point.contextTokens, budgetBytes: point.budgetBytes, kvBits: point.kvBits,
        basis: `Measured ${point.tokensPerSecond.toPrecision(3)} tok/s (raw decode stage, reasoning included) on ${point.machine} at ${point.contextTokens.toLocaleString("en-US")} context, ${point.kvBits}-bit KV and ${(point.budgetBytes / 1024 ** 3).toFixed(1)} GiB governor. Benchmark: ${point.promptTokens} prompt / ${point.outputTokens} output tokens (${point.visibleOutputCharacters} visible characters), ${point.cachePolicy === "fresh_kv" ? "fresh" : "reused"} prompt cache, ${point.requestResidency === "cold" ? "first request after load" : "warm model request"}; ${point.measuredAt}. This is the measured workload, not a general speed guarantee.` }];
    });
}

/** Estimates are separate from measured target points; native admission and generation are both required. */
export function modelPlanCalibrations(details: OrvletEngineModelDetails, generation?: number): MeasuredDecode[] {
  if (generation === undefined || details.measuredPlanGeneration !== generation || details.format !== "mlx" || details.planCalibrationShape?.bits !== 8) return [];
  return (details.calibratedPlanSpeeds ?? []).filter(point => point.source === (details.source ?? "huggingface") &&
    point.repository === details.id && point.revision === details.revision && point.method === "qwen3-quantization-transfer-v1")
    .map(point => ({ repositoryId: details.id, quantization: "8-bit", tokensPerSecond: point.tokensPerSecond,
      machine: point.machine, residency: "resident" as const, variantName: details.id, contextTokens: point.contextTokens,
      budgetBytes: point.budgetBytes, kvBits: point.kvBits,
      basis: `Calibrated about ${point.tokensPerSecond.toPrecision(3)} tok/s on ${point.machine} from ${point.originRepository} (${point.originRevision.slice(0, 8)}) and synthetic graph references at ${point.contextTokens.toLocaleString("en-US")} context, ${point.kvBits}-bit KV and ${(point.budgetBytes / 1024 ** 3).toFixed(1)} GiB governor. Experimental same-graph quantization transfer; the target was not measured and accuracy is not guaranteed. ${point.measuredAt}.` }));
}
