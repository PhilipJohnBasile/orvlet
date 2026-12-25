/**
 * External PEFT and GGUF LoRA adapter validation and native MLX fold planning
 * (specs/train-and-export.md, "External adapter import"; specs/studio.md, "Combine models").
 * Pure: no I/O, no Node-only globals so both Main and UI can import it cleanly.
 */
import { z } from "zod";
export { parseGgufLoRAHeader, type ParsedGgufLoRAHeader } from "./ggufLoraHeader.js";

export const ADAPTER_FORMATS = ["mlx", "peft", "gguf"] as const;
export const adapterFormatSchema = z.enum(ADAPTER_FORMATS);
export type AdapterFormat = z.infer<typeof adapterFormatSchema>;

export const ADAPTER_SOURCE_KINDS = ["trained", "imported", "super-adapter"] as const;
export const adapterSourceKindSchema = z.enum(ADAPTER_SOURCE_KINDS);
export type AdapterSourceKind = z.infer<typeof adapterSourceKindSchema>;

export const FUSE_MODES = ["auto", "native", "python"] as const;
export const fuseModeSchema = z.enum(FUSE_MODES);
export type FuseMode = z.infer<typeof fuseModeSchema>;

/** Validated single filename inside an adapter folder (no directory separators or traversal). */
export const adapterWeightFileSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);

export const externalAdapterPatternSchema = z.record(z.string().min(1).max(200), z.number().finite().positive().max(65_536));
export const externalAdapterRankPatternSchema = z.record(z.string().min(1).max(200), z.number().int().positive().max(4096));

export interface ExternalAdapterInspection {
  readonly ok: boolean;
  readonly error?: string;
  readonly sourcePath: string;
  readonly adapterFormat?: AdapterFormat;
  readonly weightFile?: string;
  readonly suggestedName?: string;
  readonly suggestedBaseModel?: string;
  readonly rank?: number;
  readonly loraAlpha?: number;
  readonly targetModules?: readonly string[];
  readonly rankPattern?: Readonly<Record<string, number>>;
  readonly alphaPattern?: Readonly<Record<string, number>>;
  readonly useRslora?: boolean;
  readonly useDora?: boolean;
  readonly ggufArchitecture?: string;
  readonly ggufTensorCount?: number;
  readonly sizeBytes?: number;
  readonly sourceKind?: Exclude<AdapterSourceKind, "trained">;
  readonly warnings?: readonly string[];
}

export interface ParsedPeftAdapterConfig {
  readonly ok: true;
  readonly adapterFormat: "peft" | "mlx";
  readonly rank: number;
  readonly loraAlpha: number;
  readonly scale: number;
  readonly dropout: number;
  readonly numLayers: number;
  readonly fineTuneType: "lora" | "dora";
  readonly targetModules?: readonly string[];
  readonly baseModel?: string;
  readonly useRslora?: boolean;
  readonly rankPattern?: Readonly<Record<string, number>>;
  readonly alphaPattern?: Readonly<Record<string, number>>;
  readonly warnings: readonly string[];
}

export interface FuseModeSelectionInput {
  readonly adapter: {
    readonly adapterFormat?: AdapterFormat;
    readonly weightFile?: string;
    readonly sourceKind?: AdapterSourceKind;
    readonly hyperparameters: { readonly fineTuneType?: "lora" | "dora" | "full" };
  };
  readonly baseModelFormat: string;
  readonly baseModelQuantized: boolean;
  readonly requestedMode?: FuseMode;
  readonly engineAvailable: boolean;
  readonly pythonAvailable: boolean;
}

export type FuseModeDecision =
  | { readonly mode: "native" }
  | { readonly mode: "python" }
  | { readonly mode: "refused"; readonly reason: string; readonly needsPython?: boolean };

const NO_ADDON_MESSAGE = "Choose a Python with mlx-lm in Train → Python add-on first.";
const MAX_TARGET_MODULES = 256;

/** Rejects raw path traversal segments (`..`) or embedded null bytes before any filesystem touch. */
export function hasPathTraversal(path: string): boolean {
  if (!path || path.includes("\0")) return true;
  return /(?:^|\/)\.\.(?:\/|$)/u.test(path.replace(/\\/gu, "/"));
}

/** Turns a folder or file stem into a valid `trainingOutputNameSchema` display name. */
export function suggestExternalAdapterName(rawName: string): string {
  const stem = rawName
    .replace(/\.(?:gguf|safetensors)$/iu, "")
    .replace(/[^A-Za-z0-9 ._-]+/gu, "-")
    .replace(/\s+/gu, " ")
    .replace(/^[^A-Za-z0-9]+/u, "")
    .trim()
    .slice(0, 80);
  return stem || "imported-adapter";
}

function parsePatternMap(
  raw: unknown,
  label: string,
  integerOnly: boolean,
): { ok: true; value?: Record<string, number> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: `adapter_config.json has an invalid ${label}; expected an object.` };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) return { ok: true };
  if (entries.length > 512) return { ok: false, error: `adapter_config.json ${label} has too many entries (max 512).` };
  const result: Record<string, number> = {};
  for (const [key, value] of entries) {
    if (!key.trim() || key.length > 200) return { ok: false, error: `adapter_config.json ${label} contains an invalid module key.` };
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      return { ok: false, error: `adapter_config.json ${label}["${key}"] must be a positive number.` };
    }
    if (integerOnly && (!Number.isInteger(value) || value > 4096)) {
      return { ok: false, error: `adapter_config.json ${label}["${key}"] must be an integer between 1 and 4096.` };
    }
    if (!integerOnly && value > 65_536) {
      return { ok: false, error: `adapter_config.json ${label}["${key}"] exceeds the maximum supported value.` };
    }
    result[key] = value;
  }
  return { ok: true, value: result };
}

/** Validates a PEFT or MLX-LM `adapter_config.json` object without touching disk. */
export function parsePeftAdapterConfig(
  raw: unknown,
  weightFile: string,
): ParsedPeftAdapterConfig | { readonly ok: false; readonly error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "adapter_config.json must be a JSON object." };
  }
  const config = raw as Record<string, unknown>;
  const warnings: string[] = [];

  const hasPeftFields = "peft_type" in config || "r" in config || "lora_alpha" in config;
  const mlxParams =
    typeof config.lora_parameters === "object" && config.lora_parameters !== null && !Array.isArray(config.lora_parameters)
      ? (config.lora_parameters as Record<string, unknown>)
      : undefined;

  if (!hasPeftFields && mlxParams) {
    const fineTuneType = config.fine_tune_type === "dora" ? "dora" : config.fine_tune_type === undefined || config.fine_tune_type === "lora" ? "lora" : null;
    if (!fineTuneType) return { ok: false, error: `Unsupported adapter fine_tune_type "${String(config.fine_tune_type)}". Only LoRA and DoRA adapters can be imported.` };
    const rank = mlxParams.rank;
    if (typeof rank !== "number" || !Number.isInteger(rank) || rank < 1 || rank > 4096) {
      return { ok: false, error: "adapter_config.json has no valid lora_parameters.rank (1–4096)." };
    }
    const scale = typeof mlxParams.scale === "number" && Number.isFinite(mlxParams.scale) && mlxParams.scale > 0 ? mlxParams.scale : 20;
    const dropout = typeof mlxParams.dropout === "number" && Number.isFinite(mlxParams.dropout) && mlxParams.dropout >= 0 && mlxParams.dropout <= 0.5 ? mlxParams.dropout : 0;
    const numLayers =
      typeof config.num_layers === "number" && Number.isInteger(config.num_layers) && config.num_layers >= -1 && config.num_layers <= 512 && config.num_layers !== 0
        ? config.num_layers
        : -1;
    const keys = Array.isArray(mlxParams.keys)
      ? mlxParams.keys.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, MAX_TARGET_MODULES)
      : undefined;
    return {
      ok: true,
      adapterFormat: weightFile === "adapter_model.safetensors" ? "peft" : "mlx",
      rank,
      loraAlpha: Math.min(65_536, Number((scale * rank).toFixed(4))),
      scale: Math.min(1000, scale),
      dropout,
      numLayers,
      fineTuneType,
      ...(keys && keys.length > 0 ? { targetModules: keys } : {}),
      warnings,
    };
  }

  if (config.peft_type !== undefined && (typeof config.peft_type !== "string" || config.peft_type.toUpperCase() !== "LORA")) {
    return { ok: false, error: `Unsupported PEFT adapter type "${String(config.peft_type)}". Only PEFT LoRA adapters are supported.` };
  }
  const rank = config.r;
  if (typeof rank !== "number" || !Number.isInteger(rank) || rank < 1 || rank > 4096) {
    return { ok: false, error: "adapter_config.json has no valid LoRA rank r (integer 1–4096)." };
  }
  const rawAlpha = config.lora_alpha;
  const loraAlpha = rawAlpha === undefined || rawAlpha === null ? rank : rawAlpha;
  if (typeof loraAlpha !== "number" || !Number.isFinite(loraAlpha) || loraAlpha <= 0 || loraAlpha > 65_536) {
    return { ok: false, error: "adapter_config.json has an invalid lora_alpha (must be a positive number)." };
  }
  const useRslora = config.use_rslora === true;
  const useDora = config.use_dora === true;
  const scale = useRslora ? loraAlpha / Math.sqrt(rank) : loraAlpha / rank;
  const dropout =
    typeof config.lora_dropout === "number" && Number.isFinite(config.lora_dropout) && config.lora_dropout >= 0 && config.lora_dropout <= 0.5
      ? config.lora_dropout
      : 0;

  let targetModules: string[] | undefined;
  if (typeof config.target_modules === "string" && config.target_modules.trim()) {
    targetModules = [config.target_modules.trim().slice(0, 200)];
  } else if (Array.isArray(config.target_modules)) {
    const cleaned = config.target_modules
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim().slice(0, 200))
      .slice(0, MAX_TARGET_MODULES);
    if (cleaned.length > 0) targetModules = cleaned;
  }

  const rankPattern = parsePatternMap(config.rank_pattern, "rank_pattern", true);
  if (!rankPattern.ok) return rankPattern;
  const alphaPattern = parsePatternMap(config.alpha_pattern, "alpha_pattern", false);
  if (!alphaPattern.ok) return alphaPattern;

  if (useDora) warnings.push("DoRA adapters cannot be folded onto a fixed 4-bit MLX affine grid.");
  if (config.fan_in_fan_out === true) warnings.push("fan_in_fan_out is enabled; native MLX fold currently refuses fan_in_fan_out adapters.");
  if (typeof config.bias === "string" && config.bias !== "none") {
    warnings.push(`Trained biases (bias: "${config.bias}") are not supported by native 4-bit MLX folding.`);
  }
  if (Array.isArray(config.modules_to_save) && config.modules_to_save.length > 0) {
    warnings.push("modules_to_save replaces whole modules and cannot be folded onto a fixed 4-bit MLX grid.");
  }
  if (weightFile === "adapters.safetensors") {
    warnings.push("Weight file is named adapters.safetensors; native orvlet-engine lora-merge expects PEFT adapter_model.safetensors.");
  }

  const baseModel =
    typeof config.base_model_name_or_path === "string" && config.base_model_name_or_path.trim()
      ? config.base_model_name_or_path.trim().slice(0, 2048)
      : undefined;

  return {
    ok: true,
    adapterFormat: "peft",
    rank,
    loraAlpha,
    scale: Math.max(1e-6, Math.min(1000, scale)),
    dropout,
    numLayers: -1,
    fineTuneType: useDora ? "dora" : "lora",
    ...(targetModules ? { targetModules } : {}),
    ...(baseModel ? { baseModel } : {}),
    ...(useRslora ? { useRslora: true } : {}),
    ...(rankPattern.value ? { rankPattern: rankPattern.value } : {}),
    ...(alphaPattern.value ? { alphaPattern: alphaPattern.value } : {}),
    warnings,
  };
}

/** Concise badge/summary text such as `PEFT LoRA · r=96 · α=192` or `GGUF LoRA · α=192`. */
export function adapterFormatSummary(record: {
  readonly adapterFormat?: AdapterFormat;
  readonly rank?: number;
  readonly loraAlpha?: number;
  readonly hyperparameters?: { readonly fineTuneType?: "lora" | "dora" | "full"; readonly rank?: number; readonly scale?: number };
}): string {
  const format = record.adapterFormat;
  const fineTuneType = record.hyperparameters?.fineTuneType ?? "lora";
  if (fineTuneType === "full") return "Full fine-tune";
  const prefix =
    format === "peft"
      ? fineTuneType === "dora" ? "PEFT DoRA" : "PEFT LoRA"
      : format === "gguf"
        ? "GGUF LoRA"
        : fineTuneType === "dora" ? "MLX DoRA" : "MLX LoRA";
  const rank = record.rank ?? record.hyperparameters?.rank;
  const alpha = record.loraAlpha;
  const parts = [prefix];
  if (rank !== undefined && rank > 0) parts.push(`r=${rank}`);
  if (alpha !== undefined && alpha > 0) parts.push(`α=${Number.isInteger(alpha) ? alpha : Number(alpha.toFixed(2))}`);
  return parts.join(" · ");
}

/** True when an adapter is eligible for native zero-Python `orvlet-engine lora-merge` into quantized MLX. */
export function isNativeFoldablePeftAdapter(record: {
  readonly adapterFormat?: AdapterFormat;
  readonly weightFile?: string;
  readonly hyperparameters?: { readonly fineTuneType?: "lora" | "dora" | "full" };
}): boolean {
  const fineTuneType = record.hyperparameters?.fineTuneType ?? "lora";
  if (fineTuneType !== "lora") return false;
  if (record.weightFile === "adapters.safetensors") return false;
  return (
    record.adapterFormat === "peft" ||
    record.adapterFormat === "gguf" ||
    record.weightFile === "adapter_model.safetensors" ||
    Boolean(record.weightFile?.toLowerCase().endsWith(".gguf"))
  );
}

/** Exact argument list for `orvlet-engine lora-merge` (row 1705, zero Python). */
export function buildNativeLoraMergeArgs(input: {
  readonly modelPath: string;
  readonly adapterDirectory: string;
  readonly outputDirectory: string;
  readonly calibrationPath?: string;
  readonly damp?: number;
}): string[] {
  const args = ["lora-merge", input.modelPath, input.adapterDirectory, input.outputDirectory];
  if (input.damp !== undefined) args.push("--damp", String(input.damp));
  if (input.calibrationPath) args.push("--calibration", input.calibrationPath);
  else args.push("--no-calibration");
  return args;
}

/**
 * Pure execution gate deciding whether `op: "fuse"` runs natively through `orvlet-engine lora-merge`
 * (requiring NO Python add-on and NO dense bf16 base) or through Python `mlx-lm`.
 */
export function selectFuseExecutionMode(input: FuseModeSelectionInput): FuseModeDecision {
  const requested = input.requestedMode ?? "auto";
  const format = input.adapter.adapterFormat;
  const fineTuneType = input.adapter.hyperparameters.fineTuneType ?? "lora";
  const isGgufNativeCandidate = format === "gguf" || Boolean(input.adapter.weightFile?.toLowerCase().endsWith(".gguf"));
  const isPeftNativeCandidate = format === "peft" || input.adapter.weightFile === "adapter_model.safetensors";
  const isNativeCandidate = isPeftNativeCandidate || isGgufNativeCandidate;

  if (requested === "native") {
    if (!input.engineAvailable) {
      return { mode: "refused", reason: "This build does not include the Orvlet Engine, which runs native MLX LoRA folding." };
    }
    if (fineTuneType !== "lora") {
      return { mode: "refused", reason: "Native 4-bit MLX folding supports LoRA adapters only (DoRA and full fine-tunes need the Python add-on)." };
    }
    if (!isNativeCandidate || input.adapter.weightFile === "adapters.safetensors") {
      return { mode: "refused", reason: "Native orvlet-engine lora-merge expects a PEFT (adapter_model.safetensors) or GGUF LoRA adapter. Use Python fuse for MLX-trained adapters." };
    }
    if (input.baseModelFormat !== "mlx" || !input.baseModelQuantized) {
      return { mode: "refused", reason: "Native MLX LoRA folding requires a quantized (4-bit) local MLX base model." };
    }
    return { mode: "native" };
  }

  if (requested === "python") {
    if (isGgufNativeCandidate || (isPeftNativeCandidate && input.adapter.weightFile === "adapter_model.safetensors")) {
      return { mode: "refused", reason: "PEFT and GGUF LoRA adapters fold natively with orvlet-engine lora-merge rather than Python mlx-lm." };
    }
    if (!input.pythonAvailable) return { mode: "refused", reason: NO_ADDON_MESSAGE, needsPython: true };
    return { mode: "python" };
  }

  if (isNativeCandidate) {
    if (fineTuneType !== "lora") {
      return { mode: "refused", reason: "DoRA adapters cannot be folded onto a fixed 4-bit MLX grid." };
    }
    if (!isGgufNativeCandidate && input.adapter.weightFile === "adapters.safetensors") {
      if (!input.pythonAvailable) {
        return { mode: "refused", reason: "This adapter uses adapters.safetensors rather than PEFT adapter_model.safetensors, so fusing needs the Python add-on.", needsPython: true };
      }
      return { mode: "python" };
    }
    if (!input.engineAvailable) {
      return { mode: "refused", reason: "This build does not include the Orvlet Engine, which natively folds PEFT and GGUF LoRA adapters into quantized MLX models." };
    }
    if (input.baseModelFormat !== "mlx" || !input.baseModelQuantized) {
      return { mode: "refused", reason: "Native LoRA folding requires a quantized (4-bit) local MLX base model." };
    }
    return { mode: "native" };
  }

  if (!input.pythonAvailable) return { mode: "refused", reason: NO_ADDON_MESSAGE, needsPython: true };
  return { mode: "python" };
}

/** Shared request schemas for inspecting and importing local PEFT/GGUF LoRA adapters. */
export function externalAdapterRequestSchemasFor(
  absolutePath: z.ZodType<string>,
  modelId: z.ZodType<string>,
  outputName: z.ZodType<string>,
) {
  return [
    z.object({ op: z.literal("inspectExternalAdapter"), path: absolutePath }).strict(),
    z.object({
      op: z.literal("importExternalAdapter"),
      path: absolutePath,
      name: outputName.optional(),
      baseModel: modelId.optional(),
      sourceKind: z.enum(["imported", "super-adapter"]).optional(),
    }).strict(),
  ] as const;
}
