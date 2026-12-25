// Per-model, per-task tuning of generation and context knobs (row 2927, specs/task-knob-tuning.md). Pure: no I/O.
import { z } from "zod";

export const TASK_KINDS = ["coding", "chat", "reasoning", "tools", "longDocuments", "vision-perception"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/** The quality-suite categories (EngineQualityCategory) that score each task kind. */
export const TASK_SUITE_CATEGORIES: Record<TaskKind, "code" | "instruction" | "math" | "toolJSON" | "needle"> = {
  coding: "code",
  chat: "instruction",
  reasoning: "math",
  tools: "toolJSON",
  longDocuments: "needle",
  "vision-perception": "instruction",
};

export const DEFAULT_TASK_TUNING_BUDGET_MINUTES = 15;
export const MEMORY_GROWTH_LIMIT = 0.1;

/** Built-in default preset for pure visual perception / OCR turns (specs/vision-ocr-preset-and-gguf-batching.md). */
export const DEFAULT_VISION_PERCEPTION_PRESET: Readonly<{ thinking: false }> = {
  thinking: false,
};

export const knobsSchema = z.strictObject({
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().gt(0).max(1).optional(),
  topK: z.number().int().min(0).max(1000).optional(),
  minP: z.number().min(0).max(1).optional(),
  repetitionPenalty: z.number().min(0.5).max(2).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(),
  maxTokens: z.number().int().min(16).max(1_000_000).optional(),
  maxImageTokens: z.number().int().min(64).max(16_384).optional(),
  thinking: z.boolean().optional(),
  thinkingBudget: z.number().int().min(0).max(100_000).optional(),
  contextLength: z.number().int().min(512).max(10_000_000).optional(),
  kvPrecision: z.enum(["fp16", "int8", "int4"]).optional(),
  kvSizeTokens: z.number().int().min(512).max(10_000_000).optional(),
  promptCacheRetention: z.enum(["5m", "1h"]).optional(),
  draftDepth: z.number().int().min(1).max(8).optional(),
  draftWidth: z.number().int().min(1).max(8).optional(),
});
export type TaskKnobs = z.infer<typeof knobsSchema>;

/**
 * Every knob a saved preset can put on an Orvlet Engine request (row 2927). Load knobs travel on the
 * request too. A model that is already loaded keeps its load profile until the engine-setting tuner
 * reloads it (specs/task-knob-tuning.md).
 */
export const requestTaskKnobsSchema = knobsSchema;
export type RequestTaskKnobs = z.infer<typeof requestTaskKnobsSchema>;
export const requestTaskPresetsSchema = z.partialRecord(z.enum(TASK_KINDS), requestTaskKnobsSchema);
export type RequestTaskPresets = z.infer<typeof requestTaskPresetsSchema>;
export type KnobName = keyof TaskKnobs;

export interface ModelFacts {
  /** The model's own defaults (model card), the baseline every candidate must not lose to. */
  cardDefaults: TaskKnobs;
  contextWindow: number;
  supportsThinking: boolean;
  kvPrecisionSupported: boolean;
  hasDraftOrMtp: boolean;
}

const SAMPLING_LADDERS: Record<TaskKind, Partial<Record<KnobName, readonly number[]>>> = {
  coding: { temperature: [0, 0.2, 0.6], topP: [0.8, 0.95], topK: [20, 40], minP: [0, 0.05] },
  chat: { temperature: [0.3, 0.7, 1.0], topP: [0.9, 0.95], topK: [20, 64], minP: [0, 0.05] },
  reasoning: { temperature: [0.2, 0.6, 1.0], topP: [0.9, 0.95], topK: [20, 40], minP: [0, 0.05] },
  tools: { temperature: [0, 0.1, 0.3], topP: [0.9, 1], topK: [20, 40], minP: [0, 0.05] },
  longDocuments: { temperature: [0, 0.3], topP: [0.9, 1], topK: [20, 40], minP: [0, 0.05] },
  "vision-perception": { temperature: [0, 0.2], topP: [0.8, 0.95], topK: [20, 40], minP: [0, 0.05] },
};
const PENALTIES = { repetitionPenalty: [1, 1.05, 1.1], presencePenalty: [0, 0.5] } as const;
const MAX_TOKENS = [512, 1024, 4096, 16_000] as const;
const THINKING_BUDGETS = [512, 2048, 8192] as const;
const CONTEXT_LENGTHS = [8_192, 32_768] as const;

export interface TuneCandidate {
  id: string;
  /** Only the fields that differ from the card defaults. */
  changes: TaskKnobs;
}

/** One-knob candidates for a task: the card defaults are the baseline and are not listed. */
export function buildTaskCandidates(kind: TaskKind, facts: ModelFacts): TuneCandidate[] {
  const out: TuneCandidate[] = [];
  const add = (knob: KnobName, value: number | string | boolean) => {
    if (facts.cardDefaults[knob] === value) return;
    out.push({ id: `${knob}=${String(value)}`, changes: { [knob]: value } as TaskKnobs });
  };
  for (const [knob, values] of Object.entries(SAMPLING_LADDERS[kind]) as [KnobName, readonly number[]][]) for (const value of values) add(knob, value);
  for (const [knob, values] of Object.entries(PENALTIES) as [KnobName, readonly number[]][]) for (const value of values) add(knob, value);
  for (const value of MAX_TOKENS) if (value <= facts.contextWindow) add("maxTokens", value);
  if (facts.supportsThinking) {
    add("thinking", false);
    for (const value of THINKING_BUDGETS) add("thinkingBudget", value);
  }
  if (kind === "longDocuments" || kind === "coding") for (const value of CONTEXT_LENGTHS) if (value < facts.contextWindow) add("contextLength", value);
  if (kind === "longDocuments" && facts.contextWindow >= 32_768) add("contextLength", facts.contextWindow);
  if (facts.kvPrecisionSupported) {
    add("kvPrecision", "int8");
    add("kvPrecision", "int4");
  }
  add("promptCacheRetention", "5m");
  add("promptCacheRetention", "1h");
  if (facts.hasDraftOrMtp) {
    for (const depth of [1, 2, 3]) add("draftDepth", depth);
    for (const width of [1, 2]) add("draftWidth", width);
  }
  return out;
}

export interface CandidateResult {
  id: string;
  changes: TaskKnobs;
  /** Pass rate (0..1) on the task's suite categories, one entry per repeat. */
  passRates: number[];
  tokensPerSecond: number;
  peakMemoryBytes: number;
  /** The load or request refused the value. */
  unsupported?: boolean;
}

export interface BaselineResult {
  passRates: number[];
  tokensPerSecond: number;
  peakMemoryBytes: number;
}

export const mean = (values: readonly number[]) => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length);

/** The noise band: the spread of the baseline's pass rates, never less than one task out of `taskCount`. */
export function noiseBand(passRates: readonly number[], taskCount: number): number {
  const spread = passRates.length === 0 ? 0 : Math.max(...passRates) - Math.min(...passRates);
  return Math.max(spread, taskCount > 0 ? 1 / taskCount : 0);
}

export function acceptsCandidate(candidate: CandidateResult, baseline: BaselineResult, noise: number, tolerance = 0): boolean {
  if (candidate.unsupported) return false;
  if (mean(candidate.passRates) < mean(baseline.passRates) - noise - tolerance - 1e-9) return false;
  if (baseline.peakMemoryBytes > 0 && candidate.peakMemoryBytes > baseline.peakMemoryBytes * (1 + MEMORY_GROWTH_LIMIT)) return false;
  return true;
}

export interface ChosenPreset {
  knobs: TaskKnobs;
  reason: "quality" | "speed" | "defaults";
  candidateIds: string[];
}

const mergeKnobs = (a: TaskKnobs, b: TaskKnobs): TaskKnobs | null => {
  const merged: Record<string, unknown> = { ...a };
  for (const [key, value] of Object.entries(b)) {
    if (key in merged && merged[key] !== value) return null;
    merged[key] = value;
  }
  return merged as TaskKnobs;
};

/** Single-knob winners merged greedily (at most three) into one preset to confirm. Conflicting knobs are skipped. */
export function mergeWinners(results: readonly CandidateResult[], baseline: BaselineResult, noise: number, tolerance = 0, limit = 3) {
  const accepted = results
    .filter((result) => acceptsCandidate(result, baseline, noise, tolerance))
    .map((result) => ({ result, gain: mean(result.passRates) - mean(baseline.passRates), speed: result.tokensPerSecond / Math.max(baseline.tokensPerSecond, 1e-9) }))
    .filter((entry) => entry.gain > noise + 1e-9 || entry.speed >= 1.03)
    .sort((a, b) => b.gain - a.gain || b.speed - a.speed);
  let knobs: TaskKnobs = {};
  const used: string[] = [];
  for (const { result } of accepted) {
    if (used.length >= limit) break;
    const next = mergeKnobs(knobs, result.changes);
    if (next) {
      knobs = next;
      used.push(result.id);
    }
  }
  return { knobs, candidateIds: used };
}

/** The final choice after confirmation: quality beyond noise, else a speed win at equal quality, else the defaults. */
export function chooseTaskPreset(confirmed: CandidateResult | undefined, baseline: BaselineResult, noise: number, tolerance = 0): ChosenPreset {
  const none: ChosenPreset = { knobs: {}, reason: "defaults", candidateIds: [] };
  if (!confirmed || Object.keys(confirmed.changes).length === 0 || !acceptsCandidate(confirmed, baseline, noise, tolerance)) return none;
  const gain = mean(confirmed.passRates) - mean(baseline.passRates);
  if (gain > noise + 1e-9) return { knobs: confirmed.changes, reason: "quality", candidateIds: [confirmed.id] };
  if (gain >= -1e-9 && confirmed.tokensPerSecond >= baseline.tokensPerSecond * 1.03) return { knobs: confirmed.changes, reason: "speed", candidateIds: [confirmed.id] };
  return none;
}

/** One changed knob and the measurement the search recorded for it. */
export const taskKnobEffectSchema = z.strictObject({
  knob: z.string().min(1),
  value: z.union([z.number(), z.boolean(), z.string()]),
  passRate: z.number().min(0).max(1),
  tokensPerSecond: z.number().nonnegative(),
  /** `knob` is that knob's own sweep. `combined` is the confirmed preset's overall measurement. */
  measurement: z.enum(["knob", "combined"]),
});
export type TaskKnobEffect = z.infer<typeof taskKnobEffectSchema>;

export interface KnobSweepScore {
  knobs: TaskKnobs;
  passRate: number;
  tokensPerSecond: number;
}

/**
 * A measured effect for every knob a preset changed. A one-knob sweep supplies that knob's own
 * score. When the sweep has no row for the knob, the confirmed preset's combined score is shown
 * and marked combined. Nothing is invented when neither exists.
 */
export function knobEffectsForChangedKnobs(
  knobs: TaskKnobs,
  sweeps: readonly KnobSweepScore[],
  combined?: { passRate: number; tokensPerSecond: number },
): TaskKnobEffect[] {
  const effects: TaskKnobEffect[] = [];
  for (const [knob, value] of Object.entries(knobs)) {
    if (value === undefined) continue;
    if (typeof value !== "number" && typeof value !== "boolean" && typeof value !== "string") continue;
    const own = sweeps.find((sweep) => {
      const keys = Object.entries(sweep.knobs).filter(([, item]) => item !== undefined);
      return keys.length === 1 && keys[0]![0] === knob && Object.is(keys[0]![1], value);
    });
    if (own) effects.push({ knob, value, passRate: own.passRate, tokensPerSecond: own.tokensPerSecond, measurement: "knob" });
    else if (combined) effects.push({ knob, value, passRate: combined.passRate, tokensPerSecond: combined.tokensPerSecond, measurement: "combined" });
  }
  return effects;
}

export const taskPresetSchema = z.strictObject({
  version: z.literal(1),
  modelKey: z.string().min(1),
  task: z.enum(TASK_KINDS),
  knobs: knobsSchema,
  reason: z.enum(["quality", "speed", "defaults"]),
  baselinePassRate: z.number().min(0).max(1),
  presetPassRate: z.number().min(0).max(1),
  baselineTokensPerSecond: z.number().nonnegative(),
  presetTokensPerSecond: z.number().nonnegative(),
  budgetSeconds: z.number().nonnegative(),
  engineVersion: z.string(),
  modelSignature: z.string(),
  createdAt: z.number().int().nonnegative(),
  knobEffects: z.array(taskKnobEffectSchema).max(32).optional(),
});
export type TaskPreset = z.infer<typeof taskPresetSchema>;

export function isPresetStale(preset: Pick<TaskPreset, "engineVersion" | "modelSignature">, current: { engineVersion: string; modelSignature: string }): boolean {
  return preset.engineVersion !== current.engineVersion || preset.modelSignature !== current.modelSignature;
}

export interface TaskSignals {
  agentMode: boolean;
  codeToolsOrFiles: boolean;
  toolsOffered: boolean;
  promptTokens: number;
  attachmentTokens: number;
  thinkingOn: boolean;
  /** True when the turn carries one or more image parts or image attachments. */
  hasImages?: boolean;
  /** True when the prompt signals OCR, text extraction, transcription, or visual description. */
  visionPerceptionCue?: boolean;
}

export const LONG_DOCUMENT_TOKENS = 24_000;

const IMAGE_PERCEPTION_CUE =
  /\b(ocr|optical\s+character\s+recognition|extract|transcribe|transcription|describe|caption|read\s+(all\s+)?(the\s+)?text|what\s+does\s+.*\bsay|parse\s+(the\s+)?(table|receipt|invoice|form|document))\b/iu;

const TEXT_ONLY_OCR_CUE =
  /\b(ocr|optical\s+character\s+recognition|transcribe\s+(this|the)\s+(image|screenshot|photo|picture|scan|page|receipt|invoice|document)|extract\s+(all\s+)?(the\s+)?text\s+from\s+(this|the)\s+(image|screenshot|photo|picture|scan|page|receipt|invoice|document))\b/iu;

/** Detects OCR / visual-perception prompt intent without misclassifying normal coding prompts. */
export function hasVisionPerceptionCue(text: string, hasImages: boolean): boolean {
  if (!text) return false;
  return hasImages ? IMAGE_PERCEPTION_CUE.test(text) : TEXT_ONLY_OCR_CUE.test(text);
}

export function classifyTask(signals: TaskSignals): TaskKind {
  if (signals.promptTokens + signals.attachmentTokens > LONG_DOCUMENT_TOKENS) return "longDocuments";
  if (signals.hasImages && (!signals.codeToolsOrFiles || signals.visionPerceptionCue)) return "vision-perception";
  if (signals.visionPerceptionCue && !signals.codeToolsOrFiles) return "vision-perception";
  if (signals.agentMode && signals.codeToolsOrFiles) return "coding";
  if (signals.toolsOffered) return "tools";
  if (signals.thinkingOn) return "reasoning";
  return "chat";
}

export type KnobSources = Partial<Record<KnobName, "request" | "override" | "task preset" | "model card" | "default">>;

/** Precedence: request > user per-model override > task preset > model card. Returns the merged knobs and where each came from. */
export function applyTaskPreset(layers: { request: TaskKnobs; override: TaskKnobs; preset: TaskKnobs | undefined; card: TaskKnobs }): { knobs: TaskKnobs; sources: KnobSources } {
  const knobs: Record<string, unknown> = {};
  const sources: Record<string, string> = {};
  const order: [TaskKnobs | undefined, string][] = [[layers.card, "model card"], [layers.preset, "task preset"], [layers.override, "override"], [layers.request, "request"]];
  for (const [layer, source] of order) {
    for (const [key, value] of Object.entries(layer ?? {})) {
      if (value === undefined) continue;
      knobs[key] = value;
      sources[key] = source;
    }
  }
  return { knobs: knobs as TaskKnobs, sources: sources as KnobSources };
}

/** Plans the time: each task of each model gets at most `minutesPerTask`; returns a per-task budget in seconds. */
export function planTuning(tasks: readonly TaskKind[], minutesPerTask = DEFAULT_TASK_TUNING_BUDGET_MINUTES): { task: TaskKind; budgetSeconds: number }[] {
  return tasks.map((task) => ({ task, budgetSeconds: Math.max(60, Math.round(minutesPerTask * 60)) }));
}
