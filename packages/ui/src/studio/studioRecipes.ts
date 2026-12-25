/**
 * The six Studio outcomes and the run recipes behind them (specs/studio.md, S-2 and S-3). Pure: the card list, the recipe each
 * job belongs to, the output size a transformation is expected to write, and the prefill a Fork starts from. Nothing here reads
 * a file, starts a job or invents a number.
 */
import {
  defaultGemma4LoraTargets,
  detectGemma4VariantFromModelId,
  GEMMA4_VISION_SOFT_TOKEN_BUDGETS,
  planGemma4MoeExpertLora,
  routeGemma4TrainerSkill,
  type Gemma4RecipeConfig,
  type Gemma4StudioRecipeId,
  type Gemma4Variant,
  type TrainingAdapterView,
  type TrainingJob,
  type TrainingRequest,
} from "@orvlet/shared";

export const STUDIO_OUTCOME_IDS = ["better", "smaller", "combine", "compare", "convert", "scratch"] as const;
export type StudioOutcomeId = (typeof STUDIO_OUTCOME_IDS)[number];

export interface StudioOutcomeCard {
  readonly id: StudioOutcomeId;
  readonly title: string;
  readonly description: string;
}

/** The six cards, in the order the design asks for: the everyday job first, then change, combine, check, convert, create. */
export const STUDIO_OUTCOMES: readonly StudioOutcomeCard[] = [
  { id: "better", title: "Adapt a model to your task", description: "Fine-tune a local model on your own examples. Three steps; nothing leaves this Mac." },
  { id: "smaller", title: "Make a model smaller or faster", description: "Quantize, prune, or distill a local model, with the expected size before it starts." },
  { id: "combine", title: "Combine models", description: "Fold a trained or imported PEFT LoRA adapter natively into a local MLX build." },
  { id: "compare", title: "Check or compare models", description: "Pick two models and compare them side by side or in a blind arena." },
  { id: "convert", title: "Convert a model", description: "Turn a GGUF chat model from the Library into an MLX build this Mac can run." },
  { id: "scratch", title: "Start from scratch", description: "Train a small model on your own text, with its license recorded." },
];

export type StudioRecipeId = "better" | "optimize" | "combine" | "convert" | "scratch";

/** The recipe names shown on a run row and its result card. */
export const RECIPE_LABELS: Readonly<Record<string, string>> = {
  train: "Fine-tune",
  fuse: "Merge",
  quantize: "Quantize or convert",
  prune: "Prune",
  distill: "Distill",
  pretrain: "Pretrain",
  gguf: "GGUF export",
  vlm: "Vision-language fine-tune",
  mtp: "MTP adapter",
  palettize: "Core ML palettize",
  diffusion: "Diffusion adapter",
  drafter: "Shortlist drafter",
  surgery: "Model surgery",
  environment: "Environment",
};
export type StudioOptimizeMethod = "quantize" | "prune" | "distill";

export function outcomeRecipe(id: StudioOutcomeId): StudioRecipeId | "compare" {
  switch (id) {
    case "better": return "better";
    case "smaller": return "optimize";
    case "combine": return "combine";
    case "convert": return "convert";
    case "scratch": return "scratch";
    case "compare": return "compare";
  }
}

const JOB_RECIPES: Readonly<Record<string, StudioRecipeId>> = {
  train: "better",
  vlm: "better",
  mtp: "better",
  fuse: "combine",
  gguf: "combine",
  quantize: "optimize",
  prune: "optimize",
  distill: "optimize",
  pretrain: "scratch",
};

/** Which Studio recipe a job came from, so its row can offer Fork in the same flow. */
export function recipeForJob(job: Pick<TrainingJob, "kind">): StudioRecipeId | undefined {
  return JOB_RECIPES[job.kind];
}

export interface StudioRecipePrefill {
  readonly recipe: StudioRecipeId;
  readonly method?: StudioOptimizeMethod;
  readonly name?: string;
  readonly model?: string;
  readonly teacherModel?: string;
  readonly adapterId?: string;
  readonly bits?: number;
  readonly groupSize?: number;
}

/**
 * What a Fork can copy from a finished job without re-reading the machine: the recipe, the model, the adapter, the quantization
 * and a new name. Dataset paths live in the job's request and are asked for again, so a fork never silently trains on a file the
 * person did not choose in this flow.
 */
export function forkPrefill(job: TrainingJob): StudioRecipePrefill | undefined {
  const recipe = recipeForJob(job);
  if (!recipe) return undefined;
  const name = `${job.name} fork`.replace(/\s+/gu, " ").slice(0, 80);
  if (job.kind === "fuse") return { recipe, adapterId: job.adapterId, name };
  if (job.kind === "distill") return { recipe, method: "distill", model: job.baseModel, name };
  if (job.kind === "prune") return { recipe, method: "prune", model: job.baseModel, name };
  if (job.kind === "quantize") {
    const convert = (job.baseModel ?? "").toLowerCase().includes("gguf");
    return { recipe: convert ? "convert" : recipe, method: convert ? undefined : "quantize", model: job.baseModel, bits: job.bits, groupSize: job.groupSize, name };
  }
  if (job.kind === "pretrain") return { recipe, name };
  return { recipe, ...(job.baseModel ? { model: job.baseModel } : {}), name };
}

/** A safe output/project name for a model id, a recipe and (for the optimize card) the method. */
export function defaultRecipeName(modelId: string | undefined, recipe: StudioRecipeId, method?: StudioOptimizeMethod): string {
  const leaf = (modelId ?? "").split("/").at(-1)?.replace(/[^A-Za-z0-9 ._-]/gu, "-").replace(/\s+/gu, " ").trim() || "model";
  const suffix = recipe === "combine" ? "merged"
    : recipe === "convert" ? "mlx"
      : recipe === "optimize" ? (method === "prune" ? "pruned" : method === "distill" ? "distilled" : "quantized")
        : recipe === "scratch" ? "tiny" : "adapter";
  return `${leaf} ${suffix}`.slice(0, 80);
}

/** The expected on-disk size of a quantized or pruned build, from the source bytes. Never used as a quality claim. */
export function expectedOutputBytes(sourceBytes: number | undefined, bits: number, groupSize = 64): number | undefined {
  if (sourceBytes === undefined || !(sourceBytes > 0)) return undefined;
  // Affine 4/8-bit MLX stores one scale and one bias per group; about 32 bits of overhead per group of `groupSize` weights.
  const weightBits = bits + 32 / Math.max(groupSize, 1);
  return Math.round(sourceBytes * (weightBits / 16));
}

/** Builds the validated Main `TrainingRequest` for one Studio recipe launch (pure). */
export function buildStudioRecipeRequest(input: {
  readonly recipe: Exclude<StudioRecipeId, "better" | "scratch">;
  readonly method: StudioOptimizeMethod;
  readonly projectName: string;
  readonly model: string;
  readonly teacherModel: string;
  readonly chosenAdapter?: TrainingAdapterView;
  readonly effectiveCombineBase: string;
  readonly isPeftNative: boolean;
  readonly calibrationPath: string;
  readonly bits: number;
  readonly groupSize: number;
  readonly heldOut: string;
  readonly dataset: string;
  readonly pruneLayerIndex: number;
  readonly maxLossRatio: number;
}): TrainingRequest {
  if (input.recipe === "combine") {
    if (!input.chosenAdapter) throw new Error("Choose an adapter to merge.");
    const targetBase = input.effectiveCombineBase || input.chosenAdapter.record.baseModel;
    return {
      op: "fuse",
      adapterId: input.chosenAdapter.record.id,
      name: input.projectName,
      ...(targetBase && targetBase !== input.chosenAdapter.record.baseModel ? { baseModel: targetBase } : {}),
      ...(input.isPeftNative ? { fuseMode: "native" as const } : {}),
      ...(input.isPeftNative && input.calibrationPath ? { calibrationPath: input.calibrationPath } : {}),
    };
  }
  if (input.recipe === "convert") {
    return { op: "convertGgufToMlx", model: input.model, name: input.projectName, bits: input.bits === 8 ? 8 : 4 };
  }
  if (input.method === "quantize") {
    return {
      op: "quantizeMlx",
      model: input.model,
      name: input.projectName,
      bits: input.bits as 2 | 3 | 4 | 5 | 6 | 8,
      groupSize: input.groupSize as 32 | 64 | 128,
      method: "uniform",
    };
  }
  if (input.method === "prune") {
    return {
      op: "pruneModel",
      model: input.model,
      name: input.projectName,
      heldOutPath: input.heldOut,
      policy: {
        layers: { remove: [input.pruneLayerIndex] },
        importance: "magnitude",
        qualityFloor: { maxLossRatio: input.maxLossRatio },
        recovery: { mode: "none" },
      },
    };
  }
  return {
    op: "startDistillation",
    name: input.projectName,
    teacherModel: input.teacherModel,
    studentModel: input.model,
    objective: { kind: "logit", payload: "full", temperature: 2, hardLabelWeight: 0 },
    trainPath: input.dataset,
    heldOutPath: input.heldOut,
    training: {
      iterations: 12,
      batchSize: 1,
      learningRate: 0.0002,
      rank: 8,
      scale: 20,
      numLayers: 16,
      maxSequenceLength: 128,
      seed: 1553,
    },
  };
}

export const GEMMA4_STUDIO_RECIPE_LABELS: Readonly<Record<Gemma4StudioRecipeId, string>> = {
  "dense-lora": "Dense LoRA (frozen PLE)",
  "moe-frozen-router-3d-lora": "MoE 3D expert LoRA (frozen router)",
  "vision-soft-token-lora": "Vision soft-token LoRA (frozen tower)",
  "audio-bf16-lora": "Audio bfloat16 LoRA (16 kHz mono)",
  "base-cpt-packed": "Continued pre-training (base only, 5x lower embed LR)",
  "custom-chatml-sft": "Custom ChatML SFT ({% generation %} mask)",
  "ld-dpo": "Length-desensitized DPO (ld_alpha=0.1)",
  grpo: "GRPO verifiable rewards",
  "reserved-slot-tokens": "Reserved-slot tokens (<unused0>..<unused6226>)",
};

export type Gemma4StudioObjectiveChoice = "sft" | "cpt" | "custom-chatml" | "dpo" | "grpo" | "unused-tokens";

export interface ResolvedGemma4StudioPlan {
  readonly variant: Gemma4Variant;
  readonly isMoe: boolean;
  readonly isInstruct: boolean;
  readonly hasPerLayerEmbeddings: boolean;
  readonly ok: boolean;
  readonly recipe?: Gemma4StudioRecipeId;
  readonly label?: string;
  readonly minRamGb?: number;
  readonly routerFrozen: boolean;
  readonly pleFrozen: boolean;
  readonly reason?: string;
  readonly config?: Gemma4RecipeConfig;
  readonly recommendedLdAlpha?: number;
}

/**
 * Pure Studio helper backed by `@orvlet/shared/train-and-export/gemma4-studio-recipes`:
 * resolves the routed Gemma 4 recipe, Apple Silicon unified-memory requirement, frozen-router /
 * frozen-PLE LoRA contract, and ready-to-submit `gemma4Recipe` payload for `StudioFineTuneFlow`.
 */
export function resolveGemma4StudioPlan(input: {
  readonly modelId: string;
  readonly method: "sft" | "dpo" | "grpo";
  readonly objective?: Gemma4StudioObjectiveChoice;
  readonly datasetModality?: "text" | "vision" | "audio";
  readonly appleSiliconRamGb?: number;
  readonly visionMaxSoftTokens?: (typeof GEMMA4_VISION_SOFT_TOKEN_BUDGETS)[number];
  readonly reservedSlotTokens?: readonly string[];
  readonly ldAlpha?: number;
}): ResolvedGemma4StudioPlan | null {
  const detected = detectGemma4VariantFromModelId(input.modelId);
  if (!detected) return null;

  const objective: Gemma4StudioObjectiveChoice =
    input.objective ?? (input.method === "dpo" ? "dpo" : input.method === "grpo" ? "grpo" : "sft");
  const ramGb = input.appleSiliconRamGb && input.appleSiliconRamGb > 0 ? input.appleSiliconRamGb : 64;

  const routed = routeGemma4TrainerSkill({
    variant: detected.variant,
    isMoe: detected.isMoe,
    isInstruct: detected.isInstruct,
    modalities: detected.modalities,
    appleSiliconRamGb: ramGb,
    objective,
    ...(input.datasetModality ? { datasetModality: input.datasetModality } : {}),
  });
  if (!routed.ok) {
    return {
      variant: detected.variant,
      isMoe: detected.isMoe,
      isInstruct: detected.isInstruct,
      hasPerLayerEmbeddings: detected.hasPerLayerEmbeddings,
      ok: false,
      routerFrozen: true,
      pleFrozen: detected.hasPerLayerEmbeddings,
      reason: routed.reason,
    };
  }

  const targets = defaultGemma4LoraTargets(detected.variant, detected.isMoe);
  const loraPlan = planGemma4MoeExpertLora({
    variant: detected.variant,
    isMoe: detected.isMoe,
    hasPerLayerEmbeddings: detected.hasPerLayerEmbeddings,
    freezeRouter: true,
    freezePerLayerEmbeddings: detected.hasPerLayerEmbeddings,
    trainableTargets: targets,
  });
  if (!loraPlan.ok) {
    return {
      variant: detected.variant,
      isMoe: detected.isMoe,
      isInstruct: detected.isInstruct,
      hasPerLayerEmbeddings: detected.hasPerLayerEmbeddings,
      ok: false,
      routerFrozen: true,
      pleFrozen: detected.hasPerLayerEmbeddings,
      reason: loraPlan.reason,
    };
  }

  const effectiveLdAlpha = routed.recipe === "ld-dpo" ? (input.ldAlpha ?? 0.1) : undefined;
  const slotTokens = (input.reservedSlotTokens ?? ["<|domain_tag|>"]).filter((t) => t.trim().length > 0);
  const config: Gemma4RecipeConfig = {
    variant: detected.variant,
    recipe: routed.recipe,
    isMoe: detected.isMoe,
    hasPerLayerEmbeddings: detected.hasPerLayerEmbeddings,
    freezeRouter: true,
    ...(detected.hasPerLayerEmbeddings ? { freezePerLayerEmbeddings: true } : {}),
    trainableTargets: [...loraPlan.trainableTargets],
    ...(routed.recipe === "vision-soft-token-lora"
      ? { visionMaxSoftTokens: input.visionMaxSoftTokens ?? 280, freezeVisionTower: true }
      : {}),
    ...(routed.recipe === "audio-bf16-lora"
      ? {
          audioPrecision: "bfloat16",
          audioStem: detected.variant === "12b" ? "encoder-free" : "encoder-based",
          audioAutoResample16kMono: true,
        }
      : {}),
    ...(routed.recipe === "reserved-slot-tokens"
      ? {
          reservedSlots: {
            vocabSize: 262_144,
            resizeTokenEmbeddings: false,
            embeddingDim: 16,
            tokens: slotTokens.map((token, idx) => ({ token, slotIndex: idx })),
          },
        }
      : {}),
    ...(routed.recipe === "base-cpt-packed"
      ? { cpt: { isInstructCheckpoint: detected.isInstruct, replayRatio: 0.08, eosTokenId: 1, padTokenId: 0 } }
      : {}),
    ...(routed.recipe === "custom-chatml-sft"
      ? {
          customChatMl: {
            renderedTemplateWithTags: "<|im_start|>user\nhi<|im_end|>\n<|im_start|>assistant\n{% generation %}hello{% endgeneration %}<|im_end|>",
            stopStrings: [{ text: "<|im_end|>", tokenIds: [151_645, 198] }],
            multiTokenStopHookRegistered: true,
          },
        }
      : {}),
    ...(effectiveLdAlpha !== undefined ? { ldAlpha: effectiveLdAlpha } : {}),
  };

  return {
    variant: detected.variant,
    isMoe: detected.isMoe,
    isInstruct: detected.isInstruct,
    hasPerLayerEmbeddings: detected.hasPerLayerEmbeddings,
    ok: true,
    recipe: routed.recipe,
    label: GEMMA4_STUDIO_RECIPE_LABELS[routed.recipe],
    minRamGb: routed.minRamGb,
    routerFrozen: loraPlan.routerFrozen,
    pleFrozen: loraPlan.pleFrozen,
    config,
    ...(effectiveLdAlpha !== undefined ? { recommendedLdAlpha: effectiveLdAlpha } : {}),
  };
}
