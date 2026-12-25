// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Model tuning wire shapes (rows 2303 and 2304, specs/engine-model-tuning.md): one request carries an
// action; the Engine runs at most one tuning job and keeps the saved profile locally.
import { z } from "zod";
import { orvletEngineModelCardSchema } from "./model-card-conformance.js";
import { TASK_KINDS, taskPresetSchema } from "./task-tuning.js";

export const orvletEngineTuningGoalSchema = z.enum(["fastest", "balanced", "longestContext", "bestQuality"]);
export type OrvletEngineTuningGoal = z.infer<typeof orvletEngineTuningGoalSchema>;

/** Time budget the user picks for a v2 search: quick about 2 minutes, standard about 10, deep 30 or more. */
export const orvletEngineTuningBudgetSchema = z.enum(["quick", "standard", "deep"]);
export type OrvletEngineTuningBudget = z.infer<typeof orvletEngineTuningBudgetSchema>;

export const orvletEngineTuningRequestSchema = z.object({
  // Row 2927: `taskTune` searches one task kind's knobs and saves the preset that beats the model card;
  // `taskPresets` lists the saved presets with their measured effects; `taskPresetRemove` deletes one.
  // `taskSearch` is the engine's raw search, used by the Host behind `taskTune`.
  action: z.enum(["start", "status", "cancel", "result", "revert", "sampling", "apply", "history", "ab", "canary",
    "taskTune", "taskPresets", "taskPresetRemove", "taskSearch"]),
  task: z.enum(TASK_KINDS).optional(),
  /** Row 2927: minutes the task search may use (1 to 15). */
  taskBudgetMinutes: z.number().min(1).max(15).optional(),
  model: z.string().min(1).max(2048).optional(),
  goal: orvletEngineTuningGoalSchema.optional(),
  /** Quick 2 min, standard 10 min, deep 30 min (specs/engine-model-tuning.md, "Staged search"). */
  budget: orvletEngineTuningBudgetSchema.optional(),
  /** Row 2763: the frozen-state A/B candidate (`compiled-graphs`, `prompt-lookup`, `mtp`, `native-path`, `mlock`, or `learned-residency`). */
  candidate: z.enum(["compiled-graphs", "prompt-lookup", "mtp", "native-path", "mlock", "learned-residency"]).optional(),
}).strict();
export type OrvletEngineTuningRequest = z.infer<typeof orvletEngineTuningRequestSchema>;

const knobsSchema = z.object({
  prefillChunk: z.number().int().optional(),
  kvPrecision: z.enum(["fp16", "int8", "int4"]).optional(),
  mtpDepth: z.number().int().optional(),
  parallel: z.number().int().optional(),
  turboQuant: z.boolean().optional(),
  compiledGraphs: z.boolean().optional(),
  pagedKV: z.boolean().optional(),
  flashAttention: z.enum(["auto", "on", "off"]).optional(),
  cpuThreads: z.number().int().optional(),
  mmap: z.enum(["auto", "on", "off"]).optional(),
  mlock: z.boolean().optional(),
  promptLookupTokens: z.number().int().optional(),
  flintKernel: z.boolean().optional(),
  draftModel: z.string().optional(),
  draftTokens: z.number().int().optional(),
  ggufBatchSize: z.number().int().optional(),
  ggufMicroBatchSize: z.number().int().optional(),
  maxImageTokens: z.number().int().optional(),
  kvKeyBits: z.number().int().optional(),
  kvValueBits: z.number().int().optional(),
  kvValueMode: z.enum(["affine", "turbo-quant"]).optional(),
});
export type OrvletEngineTuningKnobs = z.infer<typeof knobsSchema>;
const pointSchema = z.object({
  context: z.number().int(),
  prefillTokensPerSecond: z.number().nullish(),
  decodeTokensPerSecond: z.number().nullish(),
  firstTokenMs: z.number().nullish(),
  tokens: z.array(z.number().int()),
});
const measurementSchema = z.object({
  shortPrefillTokensPerSecond: z.number().nullish(),
  shortDecodeTokensPerSecond: z.number().nullish(),
  longPrefillTokensPerSecond: z.number().nullish(),
  longDecodeTokensPerSecond: z.number().nullish(),
  tokens: z.array(z.array(z.number().int())),
  /** Every probe (1K, 16K and 64K when run) with first-token latency; absent in profiles saved by v1. */
  points: z.array(pointSchema).nullish(),
  peakMemoryBytes: z.number().nullish(),
  editDecodeTokensPerSecond: z.number().nullish(),
  chatDecodeTokensPerSecond: z.number().nullish(),
});
const candidateSchema = z.object({
  knobs: knobsSchema,
  status: z.enum(["baseline", "passed", "rejected", "unsupported"]),
  measurement: measurementSchema.optional(),
  reason: z.string().optional(),
  // v2 (tv2-engine/tv2-quality fill these; every field is optional so a v1 engine still validates).
  stage: z.string().optional(),
  peakMemoryBytes: z.number().nullish(),
  firstTokenMs: z.number().nullish(),
  qualityScore: z.number().nullish(),
});
const changeSchema = z.object({
  knob: z.string(),
  from: z.string().nullish(),
  to: z.string(),
  reason: z.string().nullish(),
  gainPercent: z.number().nullish(),
});
export const orvletEngineTuningProfileSchema = z.object({
  key: z.object({ modelIdentity: z.string(), chip: z.string(), engineVersion: z.string() }),
  goal: orvletEngineTuningGoalSchema,
  chosen: knobsSchema,
  baseline: measurementSchema,
  result: measurementSchema,
  candidates: z.array(candidateSchema),
  createdAt: z.string(),
  // v2, all optional.
  /** Candidate index chosen for each goal; when absent the UI matches `byGoal` settings to candidates. */
  perGoal: z.record(z.string(), z.number().int()).optional(),
  /** Every changed setting with its reason and measured gain. */
  changes: z.array(changeSchema).optional(),
  /** The engine version or model files changed since this profile was made. */
  stale: z.boolean().nullish(),
  /** Why it is stale: the engine, the model files or macOS changed (set by the engine when read back). */
  staleReasons: z.array(z.string()).nullish(),
  modelID: z.string().nullish(),
  osVersion: z.string().nullish(),
  budget: orvletEngineTuningBudgetSchema.nullish(),
  /** The chosen setting for each goal (only the requested goal is confirmed) and the Pareto front as candidate indices. */
  byGoal: z.record(z.string(), knobsSchema).nullish(),
  pareto: z.array(z.number().int()).nullish(),
  noiseBand: z.number().nullish(),
  significant: z.boolean().nullish(),
  budgetExhausted: z.boolean().nullish(),
  elapsedSeconds: z.number().nullish(),
  skippedContexts: z.array(z.number().int()).nullish(),
});
export type OrvletEngineTuningProfile = z.infer<typeof orvletEngineTuningProfileSchema>;

export const orvletEngineTuningProgressSchema = z.object({
  phase: z.enum(["idle", "running", "done", "failed", "cancelled"]),
  index: z.number().int(),
  total: z.number().int(),
  current: z.string().nullish(),
  candidates: z.array(candidateSchema),
  error: z.string().nullish(),
  profile: orvletEngineTuningProfileSchema.nullish(),
  // v2: staged search progress.
  stage: z.string().nullish(),
  stageIndex: z.number().int().nullish(),
  stageTotal: z.number().int().nullish(),
  elapsedSeconds: z.number().nullish(),
  budgetSeconds: z.number().nullish(),
});
export type OrvletEngineTuningProgress = z.infer<typeof orvletEngineTuningProgressSchema>;

export const orvletEngineSampledValueSchema = z.object({
  name: z.string(),
  value: z.number().nullish(),
  source: z.enum(["request", "override", "model card", "default"]),
});
export type OrvletEngineSampledValue = z.infer<typeof orvletEngineSampledValueSchema>;

/** Row 2763: one adopted, rejected or rolled-back engine setting change from the frozen-state A/B history. */
export const orvletEngineTuningHistoryEntrySchema = z.object({
  id: z.string(),
  at: z.string(),
  knobs: knobsSchema,
  verdict: z.enum(["adopted", "rejected", "rolledBack"]),
  reason: z.string(),
  gainPercent: z.number().nullish(),
  noisePercent: z.number(),
  currentHash: z.string(),
  candidateHash: z.string(),
  promptSetID: z.string(),
  learnedResidencyPlan: z.string().nullish(),
});
export type OrvletEngineTuningHistoryEntry = z.infer<typeof orvletEngineTuningHistoryEntrySchema>;

export const orvletEngineTuningViewSchema = z.object({
  history: z.array(orvletEngineTuningHistoryEntrySchema).optional(),
  progress: orvletEngineTuningProgressSchema.optional(),
  sampling: z.array(orvletEngineSampledValueSchema).optional(),
  /** Defaults read from the local model folder (specs/engine-model-tuning.md, "Model-card conformance check"). */
  card: orvletEngineModelCardSchema.optional(),
  reverted: z.boolean().optional(),
  cancelled: z.boolean().optional(),
  /** Row 2927: saved task presets of the model, each with the measured effect it was saved for. */
  taskPresets: z.array(taskPresetSchema).optional(),
  /** Row 2927: the engine's raw quality search (`taskSearch`) or the Host's decision (`taskTune`). */
  taskSearch: z.unknown().optional(),
  taskTune: z.object({
    task: z.enum(TASK_KINDS),
    saved: z.boolean(),
    reason: z.enum(["quality", "speed", "defaults"]),
    suiteTasks: z.number().int(),
    noiseBand: z.number(),
    secondsUsed: z.number(),
    baseline: z.object({ knobs: z.record(z.string(), z.unknown()), passRate: z.number(), tokensPerSecond: z.number(), peakMemoryBytes: z.number() }),
    candidates: z.array(z.object({ knobs: z.record(z.string(), z.unknown()), passRate: z.number(), tokensPerSecond: z.number(), peakMemoryBytes: z.number() })),
    confirmed: z.object({ knobs: z.record(z.string(), z.unknown()), passRate: z.number(), tokensPerSecond: z.number(), peakMemoryBytes: z.number() }).optional(),
  }).optional(),
});
export type OrvletEngineTuningView = z.infer<typeof orvletEngineTuningViewSchema>;

/** Plain-language knob summary shared by the table and the model's applied-profile line. */
export function describeTuningKnobs(knobs: OrvletEngineTuningProfile["chosen"]): string {
  const asymmetricKV =
    knobs.kvKeyBits !== undefined || knobs.kvValueBits !== undefined || knobs.kvValueMode !== undefined
      ? `KV cache Q${knobs.kvKeyBits ?? 16} K + ${knobs.kvValueMode === "turbo-quant" ? `TQ${knobs.kvValueBits ?? 4}` : `Q${knobs.kvValueBits ?? 16}`} V`
      : "";
  const ggufBatch =
    knobs.ggufBatchSize !== undefined && knobs.ggufMicroBatchSize !== undefined
      ? `GGUF -b ${knobs.ggufBatchSize} -ub ${knobs.ggufMicroBatchSize}`
      : knobs.ggufBatchSize !== undefined
        ? `GGUF -b ${knobs.ggufBatchSize}`
        : knobs.ggufMicroBatchSize !== undefined
          ? `GGUF -ub ${knobs.ggufMicroBatchSize}`
          : "";
  const parts = [
    knobs.prefillChunk ? `prefill chunk ${knobs.prefillChunk}` : "",
    knobs.kvPrecision ? `KV cache ${knobs.kvPrecision}` : "",
    asymmetricKV,
    knobs.mtpDepth ? `MTP depth ${knobs.mtpDepth}` : "",
    knobs.parallel ? `batch ${knobs.parallel}` : "",
    knobs.turboQuant ? "TurboQuant KV cache" : "",
    knobs.compiledGraphs ? "compiled graphs" : "",
    knobs.pagedKV ? "paged KV cache" : "",
    knobs.flashAttention ? `flash attention ${knobs.flashAttention}` : "",
    knobs.cpuThreads ? `${knobs.cpuThreads} threads` : "",
    ggufBatch,
    knobs.maxImageTokens ? `max image tokens ${knobs.maxImageTokens}` : "",
    knobs.mmap ? `memory mapping ${knobs.mmap}` : "",
    knobs.mlock ? "locked memory" : "",
    knobs.promptLookupTokens === 0 ? "prompt lookup off" : knobs.promptLookupTokens ? `prompt lookup ${knobs.promptLookupTokens} tokens` : "",
    knobs.flintKernel === false ? "Flint kernel off" : "",
    knobs.draftModel ? `draft model ${knobs.draftModel.split("/").pop()}${knobs.draftTokens ? ` × ${knobs.draftTokens}` : ""}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "default settings";
}

/** Plain-language label for a self-tuning history entry, including row 2767 learned residency plans. */
export function describeTuningHistoryEntry(entry: Pick<OrvletEngineTuningHistoryEntry, "knobs" | "learnedResidencyPlan">): string {
  const knobsText = describeTuningKnobs(entry.knobs);
  if (!entry.learnedResidencyPlan) return knobsText;
  const planText = `learned expert residency (${entry.learnedResidencyPlan})`;
  return knobsText === "default settings" ? planText : `${planText}, ${knobsText}`;
}

export type OrvletEngineTuningChange = z.infer<typeof changeSchema>;
export type OrvletEngineTuningCandidate = z.infer<typeof candidateSchema>;
