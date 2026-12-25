/**
 * Fine-tuning settings, presets and the memory estimate (specs/train-and-export.md, "Fine-tuning").
 */
import { z } from "zod";
import { continuedPretrainingSchema } from "./continuedPretrainingRow2801.js";
import { gemma4RecipeConfigSchema } from "./gemma4RecipeConfig.js";
import { qatSchema } from "./qatRow2802.js";
import { estimateModelFit, type ModelFitEstimate } from "../local-model-fit.js";

/** What the worker trains (specs/train-training-modes-row1555.md): LoRA or DoRA adapters, or the layers' own weights. */
export const TRAINING_FINE_TUNE_TYPES = ["lora", "dora", "full"] as const;
export const trainingFineTuneTypeSchema = z.enum(TRAINING_FINE_TUNE_TYPES);
export type TrainingFineTuneType = z.infer<typeof trainingFineTuneTypeSchema>;
/** The optimizers mlx-lm 0.31's trainer builds, each with its library defaults. */
/** Row 2794: the loss a preference (pair) job minimises; DPO is what every earlier job used. */
export const PREFERENCE_OBJECTIVES = ["dpo", "ipo", "simpo", "orpo", "kto", "cpo"] as const;
export const preferenceObjectiveSchema = z.enum(PREFERENCE_OBJECTIVES);
export type PreferenceObjective = z.infer<typeof preferenceObjectiveSchema>;
export const PREFERENCE_OBJECTIVE_LABELS: Record<PreferenceObjective, string> = {
  dpo: "DPO (reference model)", ipo: "IPO (reference model, bounded margin)", simpo: "SimPO (no reference, length-normalised)",
  orpo: "ORPO (no reference, odds ratio)", kto: "KTO (reference model, prospect-theory loss)", cpo: "CPO (no reference, contrastive)",
};

export const TRAINING_OPTIMIZERS = ["adam", "adamw", "sgd", "adafactor", "muon"] as const;
export const trainingOptimizerSchema = z.enum(TRAINING_OPTIMIZERS);
export type TrainingOptimizer = z.infer<typeof trainingOptimizerSchema>;

export const FINE_TUNE_TYPE_LABELS: Readonly<Record<TrainingFineTuneType, string>> = { lora: "LoRA", dora: "DoRA", full: "Full fine-tuning" };
export const OPTIMIZER_LABELS: Readonly<Record<TrainingOptimizer, string>> = { adam: "Adam", adamw: "AdamW", sgd: "SGD", adafactor: "Adafactor", muon: "Muon" };

/** The training loops the worker runs; `decision` is the row 1431 candidate-distribution objective. */
export const TRAINING_METHODS = ["sft", "dpo", "grpo", "decision"] as const;
export type TrainingMethod = (typeof TRAINING_METHODS)[number];

/** Row 2795: group-relative RL variants the worker's text GRPO loop implements. */
export const GRPO_VARIANTS = ["grpo", "dr_grpo", "dapo", "gspo", "rloo"] as const;
export const grpoVariantSchema = z.enum(GRPO_VARIANTS);
export type GrpoVariant = z.infer<typeof grpoVariantSchema>;
export const GRPO_VARIANT_LABELS: Readonly<Record<GrpoVariant, string>> = {
  grpo: "GRPO (std-normalised group advantage)",
  dr_grpo: "Dr. GRPO (no std or length normalisation)",
  dapo: "DAPO (dynamic filtering, clip-higher, token loss)",
  gspo: "GSPO (sequence-level importance ratio)",
  rloo: "RLOO (leave-one-out baseline)",
};
/** A verifier is a .py file directly inside the job's dataset folder, spoken to over JSON lines. */
export const grpoVerifierSchema = z
  .string()
  .min(4)
  .max(128)
  .regex(/^[^/\\.][^/\\]*\.py$/u, "The verifier must be a .py file name inside the dataset folder.");

/** The adapter types each method's training loop supports (DPO and GRPO are described in their specs). */
export const METHOD_FINE_TUNE_TYPES: Readonly<Record<TrainingMethod, readonly TrainingFineTuneType[]>> = {
  sft: ["lora", "dora", "full"],
  dpo: ["lora", "dora", "full"],
  grpo: ["lora"],
  decision: ["lora"],
};

/** The refusal that needs no model: the method's loop cannot train this adapter type, or packing with full weights. */
export function methodModeRefusal(value: {
  readonly method: TrainingMethod;
  readonly fineTuneType: TrainingFineTuneType;
  readonly sequencePacking?: boolean;
}): { readonly field: "fineTuneType"; readonly message: string } | undefined {
  const allowed = METHOD_FINE_TUNE_TYPES[value.method];
  if (!allowed.includes(value.fineTuneType)) {
    const method = { sft: "SFT", dpo: "DPO", grpo: "GRPO", decision: "Decision training" }[value.method];
    const reason =
      value.method === "grpo"
        ? value.fineTuneType === "dora"
          ? "its frozen reference policy is the base model only while the adapter's output can be switched off, which DoRA's magnitude vector prevents"
          : "its frozen reference policy needs the unchanged base weights"
        : "this loop does not train it";
    return { field: "fineTuneType", message: `${method} trains ${allowed.map((type) => FINE_TUNE_TYPE_LABELS[type]).join(" and ")} only: ${reason}.` };
  }
  if (value.method === "sft" && value.sequencePacking === true && value.fineTuneType === "full") {
    return { field: "fineTuneType", message: "Sequence packing trains LoRA or DoRA only; turn packing off for full fine-tuning." };
  }
  return undefined;
}

export const trainingHyperparametersSchema = z
  .object({
    method: z.enum(TRAINING_METHODS).default("sft"),
    /** Row 1431: weight of the multiclass Brier term next to log loss; bounded to the range the worker validates. */
    decisionBrierCoefficient: z.number().finite().min(0).max(2).default(0.5),
    /** Missing in a job saved before row 1555 means LoRA, which is what every earlier job trained. */
    fineTuneType: trainingFineTuneTypeSchema.default("lora"),
    /** Missing in an older job means Adam, which every earlier worker used. */
    optimizer: trainingOptimizerSchema.default("adam"),
    /** Missing in an older saved job means the historical stock SFT batching path. */
    sequencePacking: z.boolean().default(false),
    dpoBeta: z.number().min(0.01).max(1).default(0.1),
    /** Row 3415: optional length-desensitized DPO excess-token damping factor (`ld_alpha`, e.g. `0.1`). */
    dpoLdAlpha: z.number().finite().min(0).max(1).optional(),
    /** Missing in a job saved before row 2794 means DPO. */
    preferenceObjective: preferenceObjectiveSchema.default("dpo"),
    grpoGroupSize: z.number().int().min(2).max(8).default(4),
    grpoTemperature: z.number().min(0.1).max(2).default(0.7),
    grpoClipEpsilon: z.number().min(0.05).max(0.4).default(0.2),
    grpoKlCoefficient: z.number().min(0).max(1).default(0.04),
    grpoEpochs: z.number().int().min(1).max(4).default(2),
    /** Consecutive all-uniform-reward batches (skipped, no update) before GRPO stops early (specs/train-grpo.md). */
    grpoUniformBatchLimit: z.number().int().min(1).max(64).default(8),
    /** Row 2795: which group-relative estimator the text GRPO loop uses; GRPO is what every earlier job used. */
    grpoVariant: grpoVariantSchema.default("grpo"),
    /** Row 2795: DAPO's upper clip bound (clip-higher); ignored by the other variants. */
    grpoClipEpsilonHigh: z.number().finite().min(0.05).max(0.4).default(0.28),
    /** Row 2795: optional local verifier script inside the dataset folder; missing means exact-match rewards. */
    grpoVerifier: grpoVerifierSchema.optional(),
    /**
     * Row 2811: stop when held-out loss has not improved by `earlyStopMinDelta` for this many validations
     * in a row (specs/train-early-stopping-row-2811.md). 0 turns it off, which is what every earlier job did.
     */
    earlyStopPatience: z.number().int().min(0).max(100).default(0),
    earlyStopMinDelta: z.number().finite().min(0).max(10).default(0),
    /**
     * Row 2003: split the LoRA rank into a stable block and a dynamic block inside the same adapter.
     * Missing means plain LoRA. The stable block trains first; it is then frozen and the dynamic
     * block fits the residual. Admitted for SFT LoRA without sequence packing only.
     */
    dtLora: z
      .object({
        stableRank: z.number().int().min(1).max(255),
        stableFraction: z.number().min(0.1).max(0.9).default(0.5),
      })
      .strict()
      .optional(),
    /**
     * Row 2801: the data directory holds raw text; the worker packs it into fixed-length sequences, mixes in replay
     * text and reports held-out loss on both. Missing means a normal instruction-style job. SFT without packing only.
     */
    pretrain: continuedPretrainingSchema.optional(),
    /**
     * Row 2802: train with fake quantization (straight-through estimator) at this bit width and group size.
     * Missing means normal training. SFT with LoRA or full weights, no dropout, no DT-LoRA.
     */
    qat: qatSchema.optional(),
    /** Rows 3414–3415: validated Gemma 4 Studio recipe configuration (frozen-router 3D expert LoRA, vision/audio, reserved-slot, CPT, custom ChatML, ld_alpha DPO). */
    gemma4Recipe: gemma4RecipeConfigSchema.optional(),
    iterations: z.number().int().min(1).max(100_000),
    batchSize: z.number().int().min(1).max(64),
    learningRate: z.number().positive().max(0.01),
    /** mlx-lm's `num_layers`: the last N transformer blocks; -1 trains all of them. */
    numLayers: z.number().int().min(-1).max(512).refine((value) => value !== 0, "Train at least one layer."),
    rank: z.number().int().min(1).max(256),
    scale: z.number().positive().max(1_000),
    dropout: z.number().min(0).max(0.5),
    maxSequenceLength: z.number().int().min(64).max(32_768),
    stepsPerEval: z.number().int().min(1).max(100_000),
    validationBatches: z.number().int().min(-1).max(10_000),
    saveEvery: z.number().int().min(1).max(100_000),
    gradientCheckpointing: z.boolean(),
    maskPrompt: z.boolean(),
    /** Row 2701: compute loss on assistant tokens only for chat data. Missing in an older job means off. */
    assistantOnlyLoss: z.boolean().default(false),
    seed: z.number().int().min(0).max(4_294_967_295),
  })
  .strict()
  .superRefine((value, context) => {
    const refusal = methodModeRefusal(value);
    if (refusal) context.addIssue({ code: "custom", path: [refusal.field], message: refusal.message });
    if (value.earlyStopPatience > 0) {
      if (value.method === "grpo") context.addIssue({ code: "custom", path: ["earlyStopPatience"], message: "GRPO validates reward, not loss; early stopping on held-out loss is not available for it." });
      if (value.validationBatches === 0) context.addIssue({ code: "custom", path: ["earlyStopPatience"], message: "Early stopping needs validation batches; set Validation batches to -1 (all) or at least 1." });
    }
    // Row 2003: DT-LoRA splits the LoRA rank and runs the stable-then-residual SFT schedule only.
    if (value.dtLora) {
      if (value.method !== "sft") context.addIssue({ code: "custom", path: ["dtLora"], message: "DT-LoRA is trained by SFT only." });
      if (value.fineTuneType !== "lora") context.addIssue({ code: "custom", path: ["dtLora"], message: "DT-LoRA splits LoRA rank; choose LoRA." });
      if (value.sequencePacking) context.addIssue({ code: "custom", path: ["dtLora"], message: "DT-LoRA does not support sequence packing; turn packing off." });
      if (value.dtLora.stableRank >= value.rank) {
        context.addIssue({ code: "custom", path: ["dtLora"], message: `DT-LoRA needs both branches: stableRank ${value.dtLora.stableRank} must be smaller than rank ${value.rank}.` });
      }
      if (value.iterations < 2) context.addIssue({ code: "custom", path: ["dtLora"], message: "DT-LoRA needs at least two iterations so both branches train." });
    }
    if (value.earlyStopPatience > 0 && value.method !== "sft" && value.method !== "dpo") {
      context.addIssue({ code: "custom", path: ["earlyStopPatience"], message: "Early stopping watches held-out loss: choose SFT or preference training, or set patience to 0." });
    }
    if (value.method !== "grpo" && (value.grpoVariant !== "grpo" || value.grpoVerifier !== undefined)) {
      context.addIssue({ code: "custom", path: ["grpoVariant"], message: "Group-relative variants and verifier scripts run in GRPO jobs only." });
    }
    if (value.dpoLdAlpha !== undefined && value.method !== "dpo") {
      context.addIssue({ code: "custom", path: ["dpoLdAlpha"], message: "Length-desensitized DPO (ld_alpha) applies to DPO jobs only." });
    }
    if (value.gemma4Recipe?.recipe === "ld-dpo" && value.method !== "dpo") {
      context.addIssue({ code: "custom", path: ["gemma4Recipe"], message: "The Gemma 4 ld_alpha DPO recipe requires method 'dpo'." });
    }
    if (value.gemma4Recipe?.recipe === "grpo" && value.method !== "grpo") {
      context.addIssue({ code: "custom", path: ["gemma4Recipe"], message: "The Gemma 4 GRPO recipe requires method 'grpo'." });
    }
    if (value.method === "grpo" && value.grpoClipEpsilonHigh < value.grpoClipEpsilon) {
      context.addIssue({ code: "custom", path: ["grpoClipEpsilonHigh"], message: "The upper clip bound must be at least grpoClipEpsilon." });
    }
    if (value.qat) {
      if (value.method !== "sft") context.addIssue({ code: "custom", path: ["qat"], message: "Quantization-aware training runs in SFT jobs only." });
      if (value.fineTuneType === "dora") context.addIssue({ code: "custom", path: ["qat"], message: "Quantization-aware training trains LoRA or full weights; DoRA's magnitude vector is not supported." });
      if (value.fineTuneType === "lora" && value.dropout > 0) context.addIssue({ code: "custom", path: ["qat"], message: "Quantization-aware LoRA trains the merged weight, which has no dropout; set dropout to 0." });
      if (value.dtLora) context.addIssue({ code: "custom", path: ["qat"], message: "Quantization-aware training does not combine with DT-LoRA." });
    }
    if (value.pretrain) {
      if (value.method !== "sft") context.addIssue({ code: "custom", path: ["pretrain"], message: "Continued pretraining is an SFT-style job; choose SFT." });
      if (value.fineTuneType === "full") context.addIssue({ code: "custom", path: ["pretrain"], message: "Continued pretraining trains LoRA or DoRA; choose one." });
      if (value.sequencePacking) context.addIssue({ code: "custom", path: ["pretrain"], message: "Continued pretraining packs sequences itself; turn sequence packing off." });
      if (value.dtLora) context.addIssue({ code: "custom", path: ["pretrain"], message: "Continued pretraining does not combine with DT-LoRA." });
    }
    // The decision loop (orvlet_decision.train_decision) runs Adam on the raw candidate logits:
    // other optimizers, sequence packing and gradient checkpointing have no implementation there.
    if (value.method === "decision") {
      if (value.optimizer !== "adam") context.addIssue({ code: "custom", path: ["optimizer"], message: "Decision training runs Adam; choose Adam for this method." });
      if (value.sequencePacking) context.addIssue({ code: "custom", path: ["sequencePacking"], message: "Decision training scores one prompt at a time; turn sequence packing off." });
      if (value.gradientCheckpointing) context.addIssue({ code: "custom", path: ["gradientCheckpointing"], message: "Decision training does not use gradient checkpointing; turn it off." });
    }
  });
export type TrainingHyperparameters = z.infer<typeof trainingHyperparametersSchema>;

export type TrainingPresetId = "quick" | "balanced" | "thorough";

const COMMON = {
  method: "sft",
  decisionBrierCoefficient: 0.5,
  fineTuneType: "lora",
  optimizer: "adam",
  sequencePacking: false,
  assistantOnlyLoss: false,
  dpoBeta: 0.1,
  preferenceObjective: "dpo",
  grpoGroupSize: 4,
  grpoTemperature: 0.7,
  grpoClipEpsilon: 0.2,
  grpoKlCoefficient: 0.04,
  grpoEpochs: 2,
  grpoUniformBatchLimit: 8,
  grpoVariant: "grpo",
  grpoClipEpsilonHigh: 0.28,
  earlyStopPatience: 0,
  earlyStopMinDelta: 0,
  batchSize: 4,
  learningRate: 1e-4,
  numLayers: 16,
  rank: 8,
  scale: 20,
  dropout: 0,
  maxSequenceLength: 2048,
  validationBatches: 25,
  gradientCheckpointing: false,
  maskPrompt: true,
  seed: 0,
} as const;

/** Sane starting points; every field stays editable. */
export const TRAINING_PRESETS: Readonly<Record<TrainingPresetId, { label: string; description: string; hyperparameters: TrainingHyperparameters }>> = {
  quick: {
    label: "Quick test",
    description: "100 iterations to check that the data and settings work.",
    hyperparameters: { ...COMMON, iterations: 100, stepsPerEval: 50, saveEvery: 50 },
  },
  balanced: {
    label: "Balanced",
    description: "600 iterations; a good first real run for a few hundred examples.",
    hyperparameters: { ...COMMON, iterations: 600, stepsPerEval: 100, saveEvery: 100 },
  },
  thorough: {
    label: "Thorough",
    description: "1,500 iterations with a larger rank; for thousands of examples.",
    hyperparameters: { ...COMMON, iterations: 1500, rank: 16, stepsPerEval: 200, saveEvery: 250, gradientCheckpointing: true },
  },
};

/** A copy of a preset's settings. */
export function presetHyperparameters(id: TrainingPresetId): TrainingHyperparameters {
  return { ...TRAINING_PRESETS[id].hyperparameters };
}

/** The base model's shape from its `config.json` (text config for multimodal checkpoints). */
export interface TrainingModelShape {
  readonly weightsBytes: number;
  readonly hiddenSize: number;
  readonly layers: number;
  readonly vocabularySize: number;
  readonly intermediateSize?: number;
  /** Bits of the stored weights when quantized (QLoRA). */
  readonly quantizationBits?: number;
  /** The config names experts: mixture-of-experts switch layers, which DoRA does not support. */
  readonly mixtureOfExperts?: boolean;
  /** Bytes per stored (unquantized) parameter, from the weight files' own dtype when readable, else `torch_dtype`; 2 when unknown. */
  readonly weightBytesPerParameter?: number;
  /** The stored weights' dominant dtype from their safetensors headers (a config's `torch_dtype` can disagree). */
  readonly weightDtype?: "float16" | "bfloat16" | "float32";
}

const GIB = 1024 ** 3;
/**
 * Activation bytes kept per token per trained layer at 16 bits, as 48 per hidden unit plus 16 per
 * MLP intermediate unit. Fitted to measured non-checkpointed LoRA peaks of four real dense models
 * (135M to 1.7B; specs/train-training-modes-row1555.md): the estimate lands between 1% under and
 * 19% over their peaks. Earlier builds used 34 per hidden unit alone, which read 0.5 to 0.7 of the
 * peak for the same models.
 */
const ACTIVATION_BYTES_PER_HIDDEN = 48;
const ACTIVATION_BYTES_PER_INTERMEDIATE = 16;
/** Full fine-tuning of float16 weights runs the trained layers in float32; measured 1.5x the layer activations. */
const FLOAT32_MASTER_ACTIVATION_FACTOR = 1.5;
/** The logits and their float32 gradient for every token. */
const LOGIT_BYTES_PER_VOCABULARY_ENTRY = 8;
/** A LoRA or DoRA parameter and its gradient are float32 (mlx-lm creates them so, whatever the base dtype). */
const ADAPTER_BYTES_PER_PARAMETER = 4;
/**
 * Optimizer state tensors per trainable parameter, each the size of the parameter (mlx's
 * `init_single` uses `zeros_like`): Adam and AdamW keep two moments, Muon one momentum buffer, SGD
 * keeps one momentum-shaped buffer even at its default momentum of 0 (measured), and Adafactor a
 * factored second moment (a row and a column vector per matrix), which is a rounding error next to
 * the parameters.
 */
export const OPTIMIZER_STATE_TENSORS: Readonly<Record<TrainingOptimizer, number>> = { adam: 2, adamw: 2, muon: 1, sgd: 1, adafactor: 0 };
/**
 * Bytes DoRA keeps per base weight element per adapted layer for the norm of the adapted weight:
 * measured 10.6 (about 2.5 float32 copies) on a 135M float16 model in the row 1555 receipt.
 */
const DORA_RETAINED_BYTES_PER_WEIGHT = 10;

/** The projections of one block, for the attention (q, k, v, o) and MLP (gate, up, down) of a dense model. */
function blockLinear(shape: TrainingModelShape) {
  const hidden = shape.hiddenSize;
  const intermediate = shape.intermediateSize ?? hidden * 4;
  // k and v may be smaller with grouped-query attention; counted full as an upper bound.
  const weights = 4 * hidden * hidden + 3 * hidden * intermediate;
  const outputs = 4 * hidden + 2 * intermediate + hidden;
  const loraPerRank = 4 * (hidden + hidden) + 3 * (hidden + intermediate);
  return { weights, outputs, loraPerRank, norms: 2 * hidden };
}

function trainedLayers(shape: TrainingModelShape, hp: TrainingHyperparameters): number {
  return hp.numLayers === -1 ? shape.layers : Math.min(hp.numLayers, shape.layers);
}

/**
 * Trainable parameters of the selected mode: LoRA is rank × (in + out) for the attention and MLP
 * projections of each trained layer; DoRA adds one magnitude per output row; full fine-tuning
 * trains those projections' own weights and the layer norms.
 */
export function estimateTrainableParameters(shape: TrainingModelShape, hp: TrainingHyperparameters): number {
  const layers = trainedLayers(shape, hp);
  const block = blockLinear(shape);
  if (hp.fineTuneType === "full") return layers * (block.weights + block.norms);
  const adapter = hp.rank * block.loraPerRank;
  return layers * (adapter + (hp.fineTuneType === "dora" ? block.outputs : 0));
}

/** Bytes the trainable parameters add beyond the stored weights: their gradients and optimizer state. */
export function estimateTrainableStateBytes(shape: TrainingModelShape, hp: TrainingHyperparameters): number {
  const parameters = estimateTrainableParameters(shape, hp);
  const slots = OPTIMIZER_STATE_TENSORS[hp.optimizer];
  if (hp.fineTuneType === "full") {
    // Full weights are the stored weights, so only gradients and state are new, in the weights' dtype.
    // The worker trains float16 weights as float32 copies (a float16 Adam update is NaN), which widens
    // the trained weights, their gradients and their state to four bytes. The update step builds the
    // new weights and state before the old ones are released, so one more copy of both is live then.
    const widened = shape.weightDtype === "float16";
    const bytes = widened ? 4 : (shape.weightBytesPerParameter ?? 2);
    return parameters * ((widened ? 4 - 2 : 0) + bytes * (1 + slots) + bytes * (1 + slots));
  }
  // The adapter weights themselves are new as well.
  return parameters * ADAPTER_BYTES_PER_PARAMETER * (2 + slots);
}

/** DoRA's norm of the adapted weight keeps one dense weight per adapted linear layer for the backward pass. */
function estimateDoraRetainedBytes(shape: TrainingModelShape, hp: TrainingHyperparameters): number {
  if (hp.fineTuneType !== "dora") return 0;
  const layers = hp.gradientCheckpointing ? 1 : trainedLayers(shape, hp);
  return layers * blockLinear(shape).weights * DORA_RETAINED_BYTES_PER_WEIGHT;
}

/**
 * The estimate row for a fine-tune: the shared `estimateModelFit`, with the activation memory of a
 * batch in place of the KV cache. An estimate; the job shows the measured peak.
 */
export function estimateTrainingMemory(
  shape: TrainingModelShape,
  hp: TrainingHyperparameters,
  totalMemoryBytes: number | undefined,
): ModelFitEstimate {
  const layers = trainedLayers(shape, hp);
  const storedLayers = hp.gradientCheckpointing ? 1 : layers;
  const intermediate = shape.intermediateSize ?? shape.hiddenSize * 4;
  const widened = hp.fineTuneType === "full" && shape.weightDtype === "float16" ? FLOAT32_MASTER_ACTIVATION_FACTOR : 1;
  const perToken =
    storedLayers * (shape.hiddenSize * ACTIVATION_BYTES_PER_HIDDEN + intermediate * ACTIVATION_BYTES_PER_INTERMEDIATE) * widened +
    shape.vocabularySize * LOGIT_BYTES_PER_VOCABULARY_ENTRY;
  const multiplier = hp.method === "dpo" ? 2 : hp.method === "grpo" ? hp.grpoGroupSize : 1;
  const tokens = hp.batchSize * multiplier * hp.maxSequenceLength;
  const trainable = estimateTrainableStateBytes(shape, hp) + estimateDoraRetainedBytes(shape, hp);
  return estimateModelFit({
    weightsBytes: shape.weightsBytes,
    kvCacheBytesPerToken: perToken,
    contextTokens: tokens,
    contextNote: `activations for a batch of ${hp.batchSize}${hp.method === "dpo" ? " pairs (two sequences each)" : hp.method === "grpo" ? ` prompts (${hp.grpoGroupSize} sampled sequences each)` : ""} × ${hp.maxSequenceLength} tokens, in place of a KV cache`,
    overheadBytes: GIB + trainable,
    ...(totalMemoryBytes !== undefined ? { totalMemoryBytes } : {}),
    kvCacheAssumed: true,
  });
}

/** Reads the shape from a `config.json` object; undefined when the fields are missing. */
export function trainingModelShape(config: unknown, weightsBytes: number): TrainingModelShape | undefined {
  if (!config || typeof config !== "object") return undefined;
  const root = config as Record<string, unknown>;
  const text = (root["text_config"] && typeof root["text_config"] === "object" ? root["text_config"] : root) as Record<string, unknown>;
  const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);
  const hiddenSize = number(text["hidden_size"]);
  const layers = number(text["num_hidden_layers"]);
  const vocabularySize = number(text["vocab_size"]) ?? number(root["vocab_size"]);
  if (!hiddenSize || !layers || !vocabularySize) return undefined;
  const quantization = (root["quantization"] ?? root["quantization_config"]) as Record<string, unknown> | undefined;
  const bits = number(quantization?.["bits"]);
  const intermediate = number(text["intermediate_size"]);
  const experts = ["num_experts", "num_local_experts", "n_routed_experts", "moe_num_experts"].some((key) => {
    const value = number(text[key]) ?? number(root[key]);
    return value !== undefined && value > 1;
  });
  const modelType = String(root["model_type"] ?? text["model_type"] ?? "").toLowerCase();
  const dtype = String(text["torch_dtype"] ?? root["torch_dtype"] ?? text["dtype"] ?? root["dtype"] ?? "").toLowerCase();
  const weightBytes = dtype.includes("float32") ? 4 : dtype.includes("16") ? 2 : undefined;
  return {
    weightsBytes,
    hiddenSize,
    layers,
    vocabularySize,
    ...(intermediate ? { intermediateSize: intermediate } : {}),
    ...(bits ? { quantizationBits: bits } : {}),
    ...(experts || /(^|_)moe($|_)|mixtral|olmoe/u.test(modelType) ? { mixtureOfExperts: true } : {}),
    ...(weightBytes ? { weightBytesPerParameter: weightBytes } : {}),
  };
}

/** One cell of the memory requirement table (specs/train-and-export.md, "Memory profiler"). */
export interface TrainingMemoryTableCell {
  readonly maxSequenceLength: number;
  readonly batchSize: number;
  readonly gradientCheckpointing: boolean;
  readonly requiredBytes?: number;
  readonly level: ModelFitEstimate["level"];
}

export const TRAINING_MEMORY_TABLE_SEQUENCES = [512, 1024, 2048, 4096] as const;
export const TRAINING_MEMORY_TABLE_BATCHES = [1, 4] as const;

/** The estimate at sequence lengths 512–4,096 × batch 1 and 4 × gradient checkpointing off and on. */
export function trainingMemoryTable(
  shape: TrainingModelShape,
  hp: TrainingHyperparameters,
  totalMemoryBytes: number | undefined,
): TrainingMemoryTableCell[] {
  const cells: TrainingMemoryTableCell[] = [];
  for (const maxSequenceLength of TRAINING_MEMORY_TABLE_SEQUENCES) {
    for (const batchSize of TRAINING_MEMORY_TABLE_BATCHES) {
      for (const gradientCheckpointing of [false, true]) {
        const estimate = estimateTrainingMemory(shape, { ...hp, maxSequenceLength, batchSize, gradientCheckpointing }, totalMemoryBytes);
        cells.push({
          maxSequenceLength,
          batchSize,
          gradientCheckpointing,
          ...(estimate.requiredBytes !== undefined ? { requiredBytes: estimate.requiredBytes } : {}),
          level: estimate.level,
        });
      }
    }
  }
  return cells;
}

/** What the selected adapter type and optimizer need from the exact model; the worker re-checks the loaded layers. */
export type TrainingModeAdmission =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "method-unsupported" | "shape-unknown" | "quantized-full" | "mixture-of-experts-dora";
      readonly message: string;
    };

/**
 * Admits a mode only when the exact model supports it (specs/train-training-modes-row1555.md):
 * the method's loop must train the adapter type, full fine-tuning needs unquantized weights, and
 * DoRA needs dense (non-expert) layers. An unreadable `config.json` admits LoRA only, because
 * nothing else can be verified.
 */
export function admitTrainingMode(hp: TrainingHyperparameters, shape: TrainingModelShape | undefined): TrainingModeAdmission {
  const method = methodModeRefusal(hp);
  if (method) return { ok: false, code: "method-unsupported", message: method.message };
  if (hp.fineTuneType === "lora") return { ok: true };
  const label = FINE_TUNE_TYPE_LABELS[hp.fineTuneType];
  if (!shape) {
    return { ok: false, code: "shape-unknown", message: `${label} needs the model's config.json to verify its layers; this model's shape could not be read, so only LoRA is available.` };
  }
  if (hp.fineTuneType === "full" && shape.quantizationBits !== undefined) {
    return {
      ok: false,
      code: "quantized-full",
      message: `Full fine-tuning needs unquantized weights, and this model is ${shape.quantizationBits}-bit quantized. Choose LoRA or DoRA (QLoRA), or a 16-bit or 32-bit model.`,
    };
  }
  if (hp.fineTuneType === "dora" && shape.mixtureOfExperts) {
    return { ok: false, code: "mixture-of-experts-dora", message: "DoRA does not support mixture-of-experts switch layers. Choose LoRA for this model." };
  }
  return { ok: true };
}
