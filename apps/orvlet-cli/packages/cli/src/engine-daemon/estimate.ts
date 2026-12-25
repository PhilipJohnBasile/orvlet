// `orvlet engine load --estimate-only` (specs/persistent-provider-hosts.md, "Engine daemon from the
// command line"): the shared memory estimate for a load, without loading anything. Pure.
import {
  estimateModelFit,
  formatMemoryGiB,
  kvCacheBytesPerToken,
  ORVLET_ENGINE_OVERHEAD_BYTES,
  type ModelFitEstimate,
} from "@orvlet/shared/local-model-fit";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";

export interface LoadEstimate {
  model: string;
  draftModel?: string;
  contextTokens?: number;
  kvBits: number;
  /** The model's KV-cache shape is unknown, so only weights and overhead are counted. */
  kvCacheUnknown: boolean;
  fit: ModelFitEstimate;
}

/** KV bytes per token at 16 bits from what the engine reports about the model's shape. */
function kvPerToken16(model: OrvletEngineModel): number | undefined {
  if (model.kvBytesPerToken) return model.kvBytesPerToken;
  return kvCacheBytesPerToken({
    ...(model.layers ? { layers: model.layers } : {}),
    ...(model.kvHeads ? { kvHeads: model.kvHeads } : {}),
    ...(model.headSize ? { keyLength: model.headSize } : {}),
  });
}

export function estimateLoad(input: {
  models: readonly OrvletEngineModel[];
  model: string;
  draftModel?: string;
  context?: number;
  kvBits?: number;
  physicalBytes: number;
}): LoadEstimate | { error: string } {
  const model = input.models.find((entry) => entry.id === input.model);
  if (!model) return { error: `No model named ${input.model} on this Mac. orvlet engine ls lists them.` };
  const draft = input.draftModel ? input.models.find((entry) => entry.id === input.draftModel) : undefined;
  if (input.draftModel && !draft) return { error: `No draft model named ${input.draftModel} on this Mac.` };
  const kvBits = input.kvBits ?? 16;
  const perToken16 = kvPerToken16(model);
  const contextTokens = input.context ?? model.contextTokens ?? undefined;
  const fit = estimateModelFit({
    weightsBytes: model.sizeBytes + (draft?.sizeBytes ?? 0),
    ...(perToken16 ? { kvCacheBytesPerToken: (perToken16 * kvBits) / 16 } : {}),
    ...(contextTokens ? { contextTokens } : {}),
    ...(input.context === undefined && contextTokens ? { contextNote: "the model's own context" } : {}),
    totalMemoryBytes: input.physicalBytes,
    overheadBytes: ORVLET_ENGINE_OVERHEAD_BYTES,
  });
  return {
    model: model.id,
    ...(draft ? { draftModel: draft.id } : {}),
    ...(contextTokens ? { contextTokens } : {}),
    kvBits,
    kvCacheUnknown: !perToken16 || !contextTokens,
    fit,
  };
}

const VERDICT: Record<ModelFitEstimate["level"], string> = {
  fits: "fits",
  tight: "tight fit",
  "too-large": "too large",
  unknown: "unknown",
};

export function formatLoadEstimate(estimate: LoadEstimate): string {
  const { fit } = estimate;
  const lines = [`Estimate for ${estimate.model} (nothing was loaded):`];
  if (fit.weightsBytes !== undefined) {
    lines.push(`  weights      ${formatMemoryGiB(fit.weightsBytes)}${estimate.draftModel ? ` (with draft model ${estimate.draftModel})` : ""}`);
  }
  lines.push(
    fit.kvCacheBytes !== undefined
      ? `  KV cache     ${formatMemoryGiB(fit.kvCacheBytes)} (${estimate.contextTokens?.toLocaleString("en-US")} tokens, ${estimate.kvBits}-bit)`
      : "  KV cache     not included: the engine does not report this model's shape or context",
  );
  if (fit.overheadBytes !== undefined) lines.push(`  overhead     ${formatMemoryGiB(fit.overheadBytes)}`);
  if (fit.requiredBytes !== undefined && fit.share !== undefined) {
    lines.push(`  total        ${formatMemoryGiB(fit.requiredBytes)}, ${Math.round(fit.share * 100)}% of this Mac's memory: ${VERDICT[fit.level]}`);
  } else lines.push(`  verdict      ${VERDICT[fit.level]}`);
  lines.push(fit.explanation);
  return lines.join("\n");
}
