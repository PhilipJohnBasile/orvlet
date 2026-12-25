import { adapterFields, describeAdapterStack } from "./enginePresetAdapterFields.js";
export { describeAdapterStack } from "./enginePresetAdapterFields.js";
import { advancedLoadFields, type EngineAdvancedLoadDraft } from "./engineAdvancedLoadModel.js";
/**
 * Pure helpers for the Orvlet Engine presets editor.
 */
import {
  orvletEnginePresetProblems,
  orvletEnginePresetSchema,
  type OrvletEngineFlashAttention,
  type OrvletEngineMmap,
  type OrvletEngineMtpTuningBinding,
  type OrvletEnginePreset,
  type OrvletEngineSelfSpeculation,
} from "@orvlet/shared/orvlet-engine-runtime";

export function formatIdle(seconds: number): string {
  return seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
}

// ── Presets editor ──

/** The editor's text fields; empty means "not set". */
export interface EnginePresetForm extends Pick<EngineAdvancedLoadDraft,
  "kvKeyBits" | "kvValueBits" | "kvValueMode" | "kvGroupSize" | "ggufBatchSize" | "ggufMicroBatchSize" | "maxImageTokens"> {
  alias: string;
  model: string;
  excludeThinkingBlocks: "inherit" | "keep" | "exclude";
  systemPrompt: string;
  stopSequences: string;
  temperature: string;
  topP: string;
  topK: string;
  minP: string;
  repetitionPenalty: string;
  presencePenalty: string;
  frequencyPenalty: string;
  dryMultiplier: string;
  dryBase: string;
  dryAllowedLength: string;
  dryPenaltyLastN: string;
  logitBias: string;
  bannedStrings: string;
  maxTokens: string;
  seed: string;
  context: string;
  kvBits: string;
  /** Weight precision at load, "16", "8" or "4" (specs/orvlet-engine-in-situ-quantization-row-1207.md). */
  weightBits: string;
  draftModel: string;
  draftTokens: string;
  /**
   * A trained adapter id (specs/train-and-export.md), or a stack "id, id:weight" (specs/train-and-export.md,
   * "Stacked adapters"); empty for none.
   */
  adapter: string;
  /** GGUF continuous batching slots (specs/orvlet-engine-serving.md); empty for one at a time. */
  parallel: string;
  flashAttention: OrvletEngineFlashAttention;
  /** Prompt tokens per prefill forward; empty for the engine's default. */
  prefillChunk: string;
  /** GGUF context shift. */
  contextShift: boolean;
  /** MLX compiled sampling graphs. */
  compiledGraphs: boolean;
  /** Batch-invariant results for parallel MLX text loads (row 1691). */
  batchInvariant?: boolean;
  /**
   * GGUF performance controls (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md); empty
   * text keeps the default.
   */
  gpuLayers: string;
  cpuThreads: string;
  /** Row 2484: expert device cache in bytes (64 MiB–1 TiB); empty is the engine's placement. */
  moeCacheBytes: string;
  /** Row 2452: GPU power cap in watts; empty is no cap. */
  powerLimitWatts: string;
  mmap: OrvletEngineMmap;
  mlock: boolean;
  /** Adaptive draft length: cut-off probability (0.01–0.99) and minimum tokens; empty is off. */
  draftMinContinueProbability: string;
  draftMinTokens: string;
  /** Native MTP depth "1"–"3", or empty for none (specs/orvlet-engine-mtp-speculation.md). */
  mtpDepth: string;
  /** GGUF self-speculation strategy, or empty for none (row 1224). */
  selfSpeculation: OrvletEngineSelfSpeculation | "";
  /** Where a tuned depth was measured; kept while the depth is unchanged, never edited (row 505). */
  mtpTuning?: OrvletEngineMtpTuningBinding;
  keepLoaded: boolean;
  idleMinutes: string;
}

export function emptyPresetForm(model = ""): EnginePresetForm {
  return {
    alias: "",
    model,
    excludeThinkingBlocks: "inherit",
    systemPrompt: "",
    stopSequences: "",
    temperature: "",
    topP: "",
    topK: "",
    minP: "",
    repetitionPenalty: "",
    presencePenalty: "",
    frequencyPenalty: "",
    dryMultiplier: "",
    dryBase: "",
    dryAllowedLength: "",
    dryPenaltyLastN: "",
    logitBias: "",
    bannedStrings: "",
    maxTokens: "",
    seed: "",
    context: "auto",
    kvBits: "16",
    weightBits: "16",
    draftModel: "",
    draftTokens: "",
    adapter: "",
    parallel: "",
    flashAttention: "auto",
    prefillChunk: "",
    contextShift: false,
    compiledGraphs: false,
    batchInvariant: false,
    gpuLayers: "",
    cpuThreads: "",
    moeCacheBytes: "",
    powerLimitWatts: "",
    mmap: "auto",
    mlock: false,
    draftMinContinueProbability: "",
    draftMinTokens: "",
    mtpDepth: "",
    selfSpeculation: "",
    keepLoaded: false,
    idleMinutes: "",
  };
}

export function presetToForm(preset: OrvletEnginePreset): EnginePresetForm {
  const text = (value: number | undefined) => (value === undefined ? "" : String(value));
  return {
    alias: preset.alias ?? "",
    model: preset.model,
    excludeThinkingBlocks: preset.excludeThinkingBlocks === undefined ? "inherit" : preset.excludeThinkingBlocks ? "exclude" : "keep",
    systemPrompt: preset.systemPrompt ?? "",
    stopSequences: preset.stopSequences?.length ? JSON.stringify(preset.stopSequences) : "",
    temperature: text(preset.temperature),
    topP: text(preset.topP),
    topK: text(preset.topK),
    minP: text(preset.minP),
    repetitionPenalty: text(preset.repetitionPenalty),
    presencePenalty: text(preset.presencePenalty),
    frequencyPenalty: text(preset.frequencyPenalty),
    dryMultiplier: text(preset.dryMultiplier),
    dryBase: text(preset.dryBase),
    dryAllowedLength: text(preset.dryAllowedLength),
    dryPenaltyLastN: text(preset.dryPenaltyLastN),
    logitBias: preset.logitBias === undefined ? "" : JSON.stringify(preset.logitBias),
    bannedStrings: preset.bannedStrings === undefined ? "" : JSON.stringify(preset.bannedStrings),
    maxTokens: text(preset.maxTokens),
    seed: text(preset.seed),
    context: preset.contextTokens !== undefined ? String(preset.contextTokens) : "auto",
    kvBits: preset.kvCacheMode ?? String(preset.kvBits ?? 16),
    weightBits: String(preset.weightBits ?? 16),
    draftModel: preset.draftModel ?? "",
    draftTokens: text(preset.draftTokens),
    adapter: preset.adapters ? describeAdapterStack(preset.adapters) : (preset.adapter ?? ""),
    parallel: text(preset.parallel),
    flashAttention: preset.flashAttention ?? "auto",
    prefillChunk: text(preset.prefillChunk),
    contextShift: preset.contextShift ?? false,
    compiledGraphs: preset.compiledGraphs ?? false,
    batchInvariant: preset.batchInvariant ?? false,
    gpuLayers: text(preset.gpuLayers),
    cpuThreads: text(preset.cpuThreads),
    moeCacheBytes: text(preset.moeCacheBytes),
    kvKeyBits: preset.kvKeyBits,
    kvValueBits: preset.kvValueBits,
    kvValueMode: preset.kvValueMode,
    kvGroupSize: preset.kvGroupSize,
    ggufBatchSize: text(preset.ggufBatchSize),
    ggufMicroBatchSize: text(preset.ggufMicroBatchSize),
    maxImageTokens: text(preset.maxImageTokens),
    powerLimitWatts: text(preset.powerLimitWatts),
    mmap: preset.mmap ?? "auto",
    mlock: preset.mlock ?? false,
    draftMinContinueProbability: text(preset.draftMinContinueProbability),
    draftMinTokens: text(preset.draftMinTokens),
    mtpDepth: text(preset.mtpDepth),
    selfSpeculation: preset.selfSpeculation ?? "",
    ...(preset.mtpTuning ? { mtpTuning: preset.mtpTuning } : {}),
    keepLoaded: preset.keepLoaded ?? false,
    idleMinutes:
      preset.idleUnloadSeconds !== undefined ? String(preset.idleUnloadSeconds / 60) : "",
  };
}

/** The preset a form describes, or the first problem with it. */
export function formToPreset(
  form: EnginePresetForm,
): { preset: OrvletEnginePreset } | { error: string } {
  const numbers: [keyof EnginePresetForm, string][] = [
    ["temperature", "Temperature"],
    ["topP", "Top P"],
    ["topK", "Top K"],
    ["minP", "Min P"],
    ["repetitionPenalty", "Repetition penalty"],
    ["presencePenalty", "Presence penalty"],
    ["frequencyPenalty", "Frequency penalty"],
    ["dryMultiplier", "DRY multiplier"],
    ["dryBase", "DRY base"],
    ["dryAllowedLength", "DRY allowed length"],
    ["dryPenaltyLastN", "DRY window"],
    ["maxTokens", "Maximum output tokens"],
    ["seed", "Seed"],
    ["draftTokens", "Draft tokens"],
    ["parallel", "Parallel requests"],
    ["prefillChunk", "Prefill chunk"],
    ["gpuLayers", "GPU layers"],
    ["cpuThreads", "CPU threads"],
    ["powerLimitWatts", "GPU power limit"],
    ["draftMinContinueProbability", "Draft cut-off"],
    ["draftMinTokens", "Minimum draft tokens"],
    ["mtpDepth", "MTP depth"],
    ["idleMinutes", "Idle minutes"],
  ];
  const parsed: Partial<Record<keyof EnginePresetForm, number>> = {};
  for (const [key, label] of numbers) {
    const raw = String(form[key] ?? "").trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) return { error: `${label} must be a number.` };
    parsed[key] = value;
  }
  const controls: Record<string, unknown> = {};
  for (const key of ["logitBias", "bannedStrings", "stopSequences"] as const) {
    if (!form[key].trim()) continue;
    try {
      controls[key] = JSON.parse(form[key]);
    } catch {
      return { error: `${key === "stopSequences" ? "Stop sequences" : key}: enter valid JSON.` };
    }
  }
  const alias = form.alias.trim();
  const candidate = {
    model: form.model.trim(),
    ...controls,
    ...advancedLoadFields(form, true),
    ...(alias ? { alias } : {}),
    ...(form.excludeThinkingBlocks !== "inherit" ? { excludeThinkingBlocks: form.excludeThinkingBlocks === "exclude" } : {}),
    ...(form.systemPrompt ? { systemPrompt: form.systemPrompt } : {}),
    ...(parsed.temperature !== undefined ? { temperature: parsed.temperature } : {}),
    ...(parsed.topP !== undefined ? { topP: parsed.topP } : {}),
    ...(parsed.topK !== undefined ? { topK: parsed.topK } : {}),
    ...(parsed.minP !== undefined ? { minP: parsed.minP } : {}),
    ...(parsed.repetitionPenalty !== undefined
      ? { repetitionPenalty: parsed.repetitionPenalty }
      : {}),
    ...(parsed.presencePenalty !== undefined ? { presencePenalty: parsed.presencePenalty } : {}),
    ...(parsed.frequencyPenalty !== undefined ? { frequencyPenalty: parsed.frequencyPenalty } : {}),
    ...(parsed.dryMultiplier !== undefined ? { dryMultiplier: parsed.dryMultiplier } : {}),
    ...(parsed.dryBase !== undefined ? { dryBase: parsed.dryBase } : {}),
    ...(parsed.dryAllowedLength !== undefined ? { dryAllowedLength: parsed.dryAllowedLength } : {}),
    ...(parsed.dryPenaltyLastN !== undefined ? { dryPenaltyLastN: parsed.dryPenaltyLastN } : {}),
    ...(parsed.maxTokens !== undefined ? { maxTokens: parsed.maxTokens } : {}),
    ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
    ...(form.context !== "auto" ? { contextTokens: Number(form.context) } : {}),
    ...(form.kvBits === "turbo-quant-balanced"
      ? { kvCacheMode: "turbo-quant-balanced" as const }
      : form.kvBits !== "16"
        ? { kvBits: Number(form.kvBits) }
        : {}),
    ...(form.weightBits === "8" || form.weightBits === "4" ? { weightBits: Number(form.weightBits) } : {}),
    ...(form.draftModel ? { draftModel: form.draftModel } : {}),
    ...(form.draftModel && parsed.draftTokens !== undefined
      ? { draftTokens: parsed.draftTokens }
      : {}),
    ...adapterFields(form.adapter),
    ...(parsed.parallel !== undefined ? { parallel: parsed.parallel } : {}),
    ...(form.flashAttention !== "auto" ? { flashAttention: form.flashAttention } : {}),
    ...(parsed.prefillChunk !== undefined ? { prefillChunk: parsed.prefillChunk } : {}),
    ...(form.contextShift ? { contextShift: true } : {}),
    ...(form.compiledGraphs ? { compiledGraphs: true } : {}),
    ...(form.batchInvariant ? { batchInvariant: true } : {}),
    ...(parsed.gpuLayers !== undefined ? { gpuLayers: parsed.gpuLayers } : {}),
    ...(parsed.cpuThreads !== undefined ? { cpuThreads: parsed.cpuThreads } : {}),
    ...(parsed.powerLimitWatts !== undefined ? { powerLimitWatts: parsed.powerLimitWatts } : {}),
    ...(form.mmap !== "auto" ? { mmap: form.mmap } : {}),
    ...(form.mlock ? { mlock: true } : {}),
    ...(form.draftModel && parsed.draftMinContinueProbability !== undefined
      ? { draftMinContinueProbability: parsed.draftMinContinueProbability }
      : {}),
    ...(form.draftModel && parsed.draftMinTokens !== undefined
      ? { draftMinTokens: parsed.draftMinTokens }
      : {}),
    ...(parsed.mtpDepth !== undefined ? { mtpDepth: parsed.mtpDepth } : {}),
    // A tuned binding stays only while the depth it measured is unchanged.
    ...(form.mtpTuning && form.mtpTuning.depth === (parsed.mtpDepth ?? null) ? { mtpTuning: form.mtpTuning } : {}),
    ...(form.selfSpeculation ? { selfSpeculation: form.selfSpeculation } : {}),
    ...(form.keepLoaded ? { keepLoaded: true } : {}),
    ...(parsed.idleMinutes !== undefined
      ? { idleUnloadSeconds: Math.round(parsed.idleMinutes * 60) }
      : {}),
  };
  if (!candidate.model) return { error: "Choose a model." };
  const result = orvletEnginePresetSchema.safeParse(candidate);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue?.path.join(".") ?? "preset";
    return {
      error:
        field === "alias"
          ? "The name may use letters, digits, '.', '_', '-', ':' and '/', up to 64 characters."
          : `${field}: ${issue?.message ?? "invalid value"}`,
    };
  }
  const problem = orvletEnginePresetProblems([result.data])[0];
  return problem ? { error: problem } : { preset: result.data };
}

/** The list after saving `preset` at `index` (-1 adds it), or the first problem with the list. */
export function savePreset(
  presets: readonly OrvletEnginePreset[],
  preset: OrvletEnginePreset,
  index: number,
): { presets: OrvletEnginePreset[] } | { error: string } {
  const next =
    index >= 0 ? presets.map((item, at) => (at === index ? preset : item)) : [...presets, preset];
  const problem = orvletEnginePresetProblems(next)[0];
  return problem ? { error: problem } : { presets: next };
}

/** "temperature 0.2 · max 512 tokens · 32K context · 8-bit KV cache · draft … · kept loaded". */
export function describePreset(preset: OrvletEnginePreset): string {
  const parts = [
    preset.temperature !== undefined ? `temperature ${preset.temperature}` : undefined,
    preset.excludeThinkingBlocks === true ? "exclude prior thinking" : undefined,
    preset.systemPrompt ? "system prompt" : undefined,
    preset.stopSequences?.length
      ? `${preset.stopSequences.length} stop sequence${preset.stopSequences.length === 1 ? "" : "s"}`
      : undefined,
    preset.topP !== undefined ? `top P ${preset.topP}` : undefined,
    preset.topK !== undefined ? `top K ${preset.topK}` : undefined,
    preset.minP !== undefined ? `min P ${preset.minP}` : undefined,
    preset.repetitionPenalty !== undefined
      ? `repetition penalty ${preset.repetitionPenalty}`
      : undefined,
    preset.presencePenalty !== undefined ? `presence penalty ${preset.presencePenalty}` : undefined,
    preset.frequencyPenalty !== undefined ? `frequency penalty ${preset.frequencyPenalty}` : undefined,
    preset.dryMultiplier !== undefined && preset.dryMultiplier > 0
      ? `DRY ${preset.dryMultiplier}${preset.dryBase !== undefined ? ` base ${preset.dryBase}` : ""}${
          preset.dryAllowedLength !== undefined ? ` after ${preset.dryAllowedLength}` : ""
        }${preset.dryPenaltyLastN !== undefined ? ` window ${preset.dryPenaltyLastN}` : ""}`
      : undefined,
    preset.logitBias !== undefined
      ? `${Object.keys(preset.logitBias).length} token biases`
      : undefined,
    preset.bannedStrings !== undefined
      ? `${preset.bannedStrings.length} banned strings`
      : undefined,
    preset.maxTokens !== undefined ? `max ${preset.maxTokens} tokens` : undefined,
    preset.seed !== undefined ? `seed ${preset.seed}` : undefined,
    preset.contextTokens !== undefined
      ? `${Math.round(preset.contextTokens / 1024)}K context`
      : undefined,
    preset.kvCacheMode === "turbo-quant-balanced"
      ? "TurboQuant balanced KV cache"
      : preset.kvBits !== undefined && preset.kvBits !== 16
        ? `${preset.kvBits}-bit KV cache`
        : undefined,
    preset.weightBits !== undefined && preset.weightBits !== 16
      ? `${preset.weightBits}-bit weights (quantized at load)`
      : undefined,
    preset.draftModel
      ? `draft ${preset.draftModel}${preset.draftTokens ? ` (${preset.draftTokens} tokens)` : ""}`
      : undefined,
    preset.adapter ? `adapter ${preset.adapter}` : undefined,
    preset.adapters ? `adapters ${describeAdapterStack(preset.adapters)}` : undefined,
    preset.parallel !== undefined && preset.parallel > 1
      ? `${preset.parallel} requests at once`
      : undefined,
    preset.flashAttention && preset.flashAttention !== "auto"
      ? `flash attention ${preset.flashAttention}`
      : undefined,
    preset.prefillChunk !== undefined ? `prefill chunk ${preset.prefillChunk}` : undefined,
    preset.contextShift ? "context shift" : undefined,
    preset.compiledGraphs ? "compiled graphs" : undefined,
    preset.batchInvariant ? "batch-invariant results" : undefined,
    preset.gpuLayers !== undefined ? `${preset.gpuLayers} GPU layers` : undefined,
    preset.cpuThreads !== undefined ? `${preset.cpuThreads} CPU threads` : undefined,
    preset.moeCacheBytes !== undefined
      ? `${Math.round(preset.moeCacheBytes / (1024 * 1024))} MiB expert cache`
      : undefined,
    preset.powerLimitWatts !== undefined ? `GPU capped at ${preset.powerLimitWatts} W while generating` : undefined,
    preset.mmap && preset.mmap !== "auto" ? `memory mapping ${preset.mmap}` : undefined,
    preset.mlock ? "memory locked" : undefined,
    preset.draftMinContinueProbability !== undefined
      ? `adaptive draft below ${Math.round(preset.draftMinContinueProbability * 100)}%`
      : undefined,
    preset.mtpDepth !== undefined
      ? `native MTP depth ${preset.mtpDepth}${preset.mtpTuning ? " (tuned)" : ""}`
      : preset.mtpTuning
        ? "plain decoding (tuned)"
        : undefined,
    preset.selfSpeculation ? `self-speculation ${preset.selfSpeculation}` : undefined,
    preset.keepLoaded ? "kept loaded" : undefined,
    preset.idleUnloadSeconds === 0
      ? "never unloads when idle"
      : preset.idleUnloadSeconds !== undefined
        ? `unloads after ${formatIdle(preset.idleUnloadSeconds)} idle`
        : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join(" · ") : "No settings yet";
}
