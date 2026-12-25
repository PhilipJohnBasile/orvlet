/**
 * Pure model of the Train -> Model surgery card (specs/model-surgery-surface.md): input parsing, request
 * building and result wording for merge, layer stacking and layer pruning. No React, no I/O.
 */
import {
  MODEL_MERGE_DELTA_METHODS,
  MODEL_MERGE_UNWEIGHTED_METHODS,
  modelSurgeryRequestSchema,
  type ContextExtendMethod,
  type ModelMergeMethod,
  type ModelSurgeryRequest,
  type ModelSurgerySpec,
  type OrvletEngineModel,
} from "@orvlet/shared";
import { formatBytes } from "./modelLibraryShared.js";

export const MERGE_METHOD_LABELS: Record<ModelMergeMethod, string> = {
  linear: "Linear average (model soup)",
  slerp: "SLERP (two models)",
  task_arithmetic: "Task arithmetic",
  ties: "TIES",
  dare: "DARE",
  model_stock: "Model Stock",
};

export const CONTEXT_METHOD_LABELS: Record<ContextExtendMethod, string> = {
  linear: "Linear interpolation",
  ntk: "NTK-aware (dynamic)",
  yarn: "YaRN",
};

export const needsBase = (method: ModelMergeMethod) => MODEL_MERGE_DELTA_METHODS.includes(method);
export const takesWeights = (method: ModelMergeMethod) => !MODEL_MERGE_UNWEIGHTED_METHODS.includes(method);

/** Library chat models the surgery engines can read (unquantized checkpoints; the engine refuses the rest). */
export function surgeryModels(models: readonly OrvletEngineModel[]): OrvletEngineModel[] {
  return models.filter((model) => model.kind === "chat" && (model.format === "safetensors" || model.format === "mlx")).sort((a, b) => a.id.localeCompare(b.id));
}

/** `0:20, 8:28` -> `[[0, 20], [8, 28]]`; throws a readable message for anything else. */
export function parseLayerRanges(text: string): [number, number][] {
  const parts = text.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error("Enter at least one layer range such as 0:20.");
  return parts.map((part) => {
    const found = /^(\d{1,4}):(\d{1,4})$/u.exec(part);
    if (!found) throw new Error(`"${part}" is not a layer range; use START:END such as 0:20 (END is exclusive).`);
    return [Number(found[1]), Number(found[2])];
  });
}

/** Comma-separated per-model weights; empty means the engine default. */
export function parseWeights(text: string, count: number): number[] | undefined {
  if (!text.trim()) return undefined;
  const values = text.split(",").map((part) => Number(part.trim()));
  if (values.length !== count || values.some((value) => !Number.isFinite(value))) throw new Error(`Give ${count} comma-separated weights, one per checkpoint.`);
  return values;
}

/** A finite number from a text field, or a readable error naming the field. */
export function parseNumber(text: string, label: string): number {
  const value = Number(text.trim());
  if (!text.trim() || !Number.isFinite(value)) throw new Error(`${label} must be a number.`);
  return value;
}

/** Comma-separated new tokens; blanks are dropped. */
export function parseTokenList(text: string): string[] {
  const tokens = text.split(",").map((part) => part.trim()).filter(Boolean);
  if (tokens.length === 0) throw new Error("Enter at least one new token.");
  return tokens;
}

export function surgeryRequest(mode: "preview" | "build", surgery: ModelSurgerySpec, name?: string): ModelSurgeryRequest {
  return modelSurgeryRequestSchema.parse({ op: "modelSurgery", mode, ...(mode === "build" ? { name: name?.trim() } : {}), surgery });
}

const percent = (before: number, after: number) => (before > 0 ? `${after >= before ? "+" : ""}${(((after - before) / before) * 100).toFixed(1)}%` : "n/a");

/** One sentence each for the growth the user approves before building a stacked model. */
export function describeStackGrowth(stack: NonNullable<import("@orvlet/shared").ModelSurgeryResult["stack"]>): string[] {
  const lines = [
    `${stack.layersBefore} -> ${stack.layersAfter} layers`,
    `Parameters ${stack.parametersBefore.toLocaleString("en-US")} -> ${stack.parametersAfter.toLocaleString("en-US")} (${percent(stack.parametersBefore, stack.parametersAfter)})`,
    `Weights ${formatBytes(stack.weightBytesBefore)} -> ${formatBytes(stack.weightBytesAfter)} on disk and in memory (${percent(stack.weightBytesBefore, stack.weightBytesAfter)})`,
  ];
  if (stack.kvCacheBytesPerTokenBefore && stack.kvCacheBytesPerTokenAfter) {
    lines.push(`KV cache per token ${formatBytes(stack.kvCacheBytesPerTokenBefore)} -> ${formatBytes(stack.kvCacheBytesPerTokenAfter)}`);
  }
  return lines;
}

const signed = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(4)}`;

/** Predicted versus measured loss change for a proposed layer cut. */
export function describePruneCut(prune: NonNullable<import("@orvlet/shared").ModelSurgeryResult["prune"]>): string[] {
  return [
    `Remove layers ${prune.removedLayers.join(", ")} (${prune.layersBefore} -> ${prune.layersAfter} layers)`,
    `Predicted loss change ${signed(prune.predictedLossChange)}; measured ${signed(prune.measuredRankingLossChange)} on the ranking data and ${signed(prune.measuredHeldOutLossChange)} on held-out data`,
  ];
}
