import { z } from "zod";
import {
  layerRangeCount, orvletEngineLayerRangesSchema, orvletEngineTopologyTuningBindingSchema, sameLayerRanges,
  type OrvletEngineLayerRange, type OrvletEngineTopologyTuningBinding,
} from "./orvlet-engine-layer-map.js";
import { orvletEnginePresetSchema, type OrvletEnginePreset } from "./orvlet-engine-runtime.js";

/**
 * A measured GGUF CPU/Metal layer map recommendation
 * (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md, "Recommend a layer map"). The Engine
 * loads each candidate map, measures real generations and restores the original placement.
 */
export const orvletEngineTopologyTuneSettingsSchema = z.object({
  promptTokens: z.number().int().min(32).max(2048).optional(),
  maxTokens: z.number().int().min(16).max(512).optional(),
  runs: z.number().int().min(3).max(8).optional(),
  /** The most Metal weight bytes a recommended map may use; absent is the Engine's memory budget. */
  metalBudgetBytes: z.number().int().positive().optional(),
}).strict();
export type OrvletEngineTopologyTuneSettings = z.infer<typeof orvletEngineTopologyTuneSettingsSchema>;

export const orvletEngineTopologyTuneRequestSchema = z.object({
  tuningId: z.string().uuid(),
  model: z.string().min(1).max(2048),
  settings: orvletEngineTopologyTuneSettingsSchema.optional(),
}).strict();
export type OrvletEngineTopologyTuneRequest = z.infer<typeof orvletEngineTopologyTuneRequestSchema>;

const conditionsSchema = z.object({
  powerMode: z.enum(["performance", "balanced", "quiet"]),
  dutyCycle: z.number().finite().gt(0).max(1),
  thermalState: z.number().int().min(0).max(3),
  lowPowerMode: z.boolean(),
  powerSource: z.enum(["ac", "battery", "unknown"]),
}).strict();

const sampleSchema = z.object({
  outputTokens: z.number().int().min(2).max(512),
  generationTokensPerSecond: z.number().finite().positive(),
  durationMs: z.number().finite().positive(),
  promptTokens: z.number().int().positive().optional(),
  /** Byte-identical to the default placement's output for the same prompt. */
  matchesBaseline: z.boolean().optional(),
  conditions: z.object({ start: conditionsSchema, end: conditionsSchema }).strict().optional(),
}).strict();

const candidateSchema = z.object({
  cpuLayerRanges: orvletEngineLayerRangesSchema,
  cpuLayers: z.number().int().min(0).max(512),
  hostWeightBytes: z.number().int().nonnegative(),
  metalWeightBytes: z.number().int().nonnegative(),
  fits: z.boolean(),
  samples: z.array(sampleSchema).max(8),
  medianGenerationTokensPerSecond: z.number().finite().nonnegative(),
  outputMatchesBaseline: z.boolean().optional(),
  /** Why the candidate was not measured (for example, the memory governor refused its load). */
  refused: z.string().min(1).max(2048).optional(),
}).strict();
export type OrvletEngineTopologyTuneCandidate = z.infer<typeof candidateSchema>;

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length % 2 ? sorted[Math.floor(sorted.length / 2)]!
    : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
}

/** The candidate measurement may be recommended: it loaded, fits the budget and never changed the output. */
export function topologyCandidateEligible(candidate: OrvletEngineTopologyTuneCandidate): boolean {
  return candidate.refused === undefined && candidate.fits && candidate.outputMatchesBaseline !== false &&
    candidate.samples.length > 0;
}

export const orvletEngineTopologyTuneReceiptSchema = z.object({
  object: z.literal("orvlet.gguf-topology-tune"),
  version: z.string().min(1).max(64),
  createdAt: z.string().min(1).max(64),
  model: z.string().min(1).max(2048),
  alias: z.string().max(64).optional(),
  loadedAt: z.number().finite().nonnegative(),
  machine: z.object({ chip: z.string().min(1).max(256),
    memoryBytes: z.number().int().positive(), osVersion: z.string().min(1).max(256) }).strict(),
  settings: z.object({ promptTokens: z.number().int().min(32).max(2048),
    maxTokens: z.number().int().min(16).max(512), runs: z.number().int().min(3).max(8),
    metalBudgetBytes: z.number().int().positive().optional() }).strict(),
  layerCount: z.number().int().min(1).max(512),
  metalBudgetBytes: z.number().int().positive(),
  candidates: z.array(candidateSchema).min(1).max(4),
  /** The fastest eligible map (empty: the default placement); null when no candidate qualified. */
  recommended: orvletEngineLayerRangesSchema.nullable(),
  receiptPath: z.string().min(1).max(4096).optional(),
  device: z.string().min(1).max(512).optional(),
  modelIdentity: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  conditions: z.object({
    start: conditionsSchema, end: conditionsSchema,
    worstThermalState: z.number().int().min(0).max(3),
    minimumDutyCycle: z.number().finite().gt(0).max(1),
    lowPowerModeObserved: z.boolean(),
    powerSources: z.array(z.enum(["ac", "battery", "unknown"])).min(1).max(3),
    powerModes: z.array(z.enum(["performance", "balanced", "quiet"])).min(1).max(3),
    recommendationWithheld: z.array(z.enum(["power-changed", "thermal-critical", "thermal-serious", "throttled"])).max(4),
  }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  if (value.candidates[0]!.cpuLayerRanges.length !== 0) issue("The first candidate must be the default placement.");
  const keys = value.candidates.map((candidate) => JSON.stringify(candidate.cpuLayerRanges));
  if (new Set(keys).size !== keys.length) issue("The layer map receipt repeats a candidate.");
  for (const candidate of value.candidates) {
    if (candidate.cpuLayerRanges.some((range) => range.end > value.layerCount))
      issue("A candidate names layers the model does not have.");
    if (candidate.refused !== undefined) {
      if (candidate.samples.length !== 0) issue("A refused candidate has no measurements.");
      continue;
    }
    if (candidate.samples.length !== value.settings.runs) issue("Every measured candidate has one sample per run.");
    if (candidate.cpuLayers !== layerRangeCount(candidate.cpuLayerRanges))
      issue("A candidate's CPU layer count does not match its map.");
    if (candidate.fits !== candidate.metalWeightBytes <= value.metalBudgetBytes)
      issue("A candidate's fit does not match its Metal bytes and the budget.");
    if (candidate.medianGenerationTokensPerSecond !== median(candidate.samples.map((sample) => sample.generationTokensPerSecond)))
      issue("A candidate's median does not match its samples.");
    const matches = candidate.samples.map((sample) => sample.matchesBaseline);
    const expected = matches.length === 0 || matches.includes(undefined) ? undefined : !matches.includes(false);
    if (candidate.outputMatchesBaseline !== expected) issue("A candidate's correctness summary does not match its samples.");
  }
  const eligible = value.candidates.filter(topologyCandidateEligible);
  const best = eligible.reduce<OrvletEngineTopologyTuneCandidate | undefined>((winner, candidate) =>
    !winner || candidate.medianGenerationTokensPerSecond > winner.medianGenerationTokensPerSecond ||
    (candidate.medianGenerationTokensPerSecond === winner.medianGenerationTokensPerSecond &&
     candidate.cpuLayers < winner.cpuLayers) ? candidate : winner, undefined);
  if (!sameLayerRanges(best?.cpuLayerRanges ?? undefined, value.recommended ?? undefined))
    issue("The recommended map does not match the measured medians, fit, correctness and tie policy.");
  if (value.conditions) {
    const readings = value.candidates.flatMap((candidate) => candidate.samples.flatMap((sample) =>
      sample.conditions ? [sample.conditions.start, sample.conditions.end] : []));
    const measured = value.candidates.filter((candidate) => candidate.refused === undefined).length;
    const worst = Math.max(...readings.map((reading) => reading.thermalState));
    const minimum = Math.min(...readings.map((reading) => reading.dutyCycle));
    // The same withholding rule as the MTP depth sweep (row 1115): a hidden thermal event is rejected.
    const reasons = new Set<string>();
    if (worst === 2) reasons.add("thermal-serious");
    if (worst >= 3) reasons.add("thermal-critical");
    if (minimum < 1) reasons.add("throttled");
    if (new Set(readings.map((reading) => reading.powerSource)).size > 1 ||
        new Set(readings.map((reading) => reading.powerMode)).size > 1 ||
        new Set(readings.map((reading) => reading.lowPowerMode)).size > 1) reasons.add("power-changed");
    if (readings.length !== measured * value.settings.runs * 2 || value.conditions.worstThermalState !== worst ||
        value.conditions.minimumDutyCycle !== minimum ||
        [...reasons].sort().join(",") !== value.conditions.recommendationWithheld.join(","))
      issue("The layer map conditions summary does not match its samples.");
  }
});
export type OrvletEngineTopologyTuneReceipt = z.infer<typeof orvletEngineTopologyTuneReceiptSchema>;

/** Why a measured map must not be applied (thermal pressure, throttling or a power change), or an empty list. */
export function topologyTuneWithheldReasons(receipt: Pick<OrvletEngineTopologyTuneReceipt, "conditions">): readonly string[] {
  return receipt.conditions?.recommendationWithheld ?? [];
}

/** Canonical target-only snapshot; unrelated presets never enter the comparison. */
export function captureTopologyTargetPreset(
  presets: readonly OrvletEnginePreset[], model: string, alias?: string,
): OrvletEnginePreset | null {
  const matches = presets.filter((preset) => preset.model === model && preset.alias === alias);
  if (matches.length > 1) throw new Error("The model has more than one matching Orvlet Engine preset.");
  return matches[0] ?? null;
}

export type OrvletEngineTopologyPresetChange =
  | { readonly kind: "apply"; readonly cpuLayerRanges: readonly OrvletEngineLayerRange[]; readonly tuning: OrvletEngineTopologyTuningBinding }
  | { readonly kind: "restore"; readonly preset: OrvletEnginePreset | null };

/**
 * Returns a copy with only the tuned model's exact alias/default preset changed. Apply writes the
 * measured map with its binding (an empty map is an explicit default placement that also overrides a
 * topology file) and keeps every other preset field. Restore puts back the preset captured before
 * Apply, or removes the preset Apply created.
 */
export function saveTopologyWinner(
  presets: readonly OrvletEnginePreset[], model: string, alias: string | undefined, change: OrvletEngineTopologyPresetChange,
): { readonly presets: OrvletEnginePreset[]; readonly changed: boolean } {
  if (!model.trim()) throw new Error("The tuned model id is empty.");
  const matching = presets.flatMap((preset, index) => preset.model === model && preset.alias === alias ? [index] : []);
  if (matching.length > 1) throw new Error("The model has more than one matching Orvlet Engine preset.");
  const index = matching[0];
  const current = index === undefined ? null : presets[index]!;
  let next: OrvletEnginePreset | null;
  if (change.kind === "restore") {
    if (change.preset && (change.preset.model !== model || change.preset.alias !== alias))
      throw new Error("The restored preset does not identify this model and alias.");
    next = change.preset;
  } else {
    if (!sameLayerRanges(change.tuning.cpuLayerRanges, change.cpuLayerRanges))
      throw new Error("The tuning binding names a different layer map.");
    if (change.cpuLayerRanges.length > 0 && current?.gpuLayers !== undefined)
      throw new Error("The preset sets GPU layers; remove them before applying a CPU layer map.");
    const { cpuLayerRanges: _ranges, topologyTuning: _tuning, ...preserved } = current ?? { model, ...(alias ? { alias } : {}) };
    next = { ...preserved, cpuLayerRanges: [...change.cpuLayerRanges], topologyTuning: change.tuning };
  }
  if (JSON.stringify(current) === JSON.stringify(next)) return { presets: [...presets], changed: false };
  if (index === undefined) return { presets: next ? [...presets, next] : [...presets], changed: next !== null };
  return {
    presets: next ? presets.map((preset, at) => (at === index ? next : preset)) : presets.filter((_, at) => at !== index),
    changed: true,
  };
}

export const orvletEngineTopologyPresetWinnerRequestSchema = z.object({
  operationId: z.string().uuid(),
  model: z.string().min(1).max(2048),
  alias: orvletEnginePresetSchema.shape.alias,
  expectedPreset: orvletEnginePresetSchema.nullable(),
  change: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("apply"), cpuLayerRanges: orvletEngineLayerRangesSchema,
      tuning: orvletEngineTopologyTuningBindingSchema }).strict(),
    z.object({ kind: z.literal("restore"), preset: orvletEnginePresetSchema.nullable() }).strict(),
  ]),
}).strict().superRefine((value, ctx) => {
  if (value.change.kind === "apply" && !sameLayerRanges(value.change.tuning.cpuLayerRanges, value.change.cpuLayerRanges))
    ctx.addIssue({ code: "custom", path: ["change", "tuning"], message: "The tuning binding names a different layer map." });
  if (value.change.kind === "restore" && value.change.preset &&
      (value.change.preset.model !== value.model || value.change.preset.alias !== value.alias))
    ctx.addIssue({ code: "custom", path: ["change", "preset"], message: "The restored preset names another model or alias." });
});
export type OrvletEngineTopologyPresetWinnerRequest = z.infer<typeof orvletEngineTopologyPresetWinnerRequestSchema>;
export const orvletEngineTopologyPresetWinnerResultSchema = z.object({
  outcome: z.enum(["applied", "unchanged", "conflict", "managed", "cancelled"]),
}).strict();
export type OrvletEngineTopologyPresetWinnerResult = z.infer<typeof orvletEngineTopologyPresetWinnerResultSchema>;
