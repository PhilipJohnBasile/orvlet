// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Runtime-validated Gemma 4 Studio & Training Runner recipe configuration bridge (rows #3414, #3415;
 * specs/council-cpu-training-residency-gates.md). Delegates every invariant strictly to the single
 * pure rule owner `gemma4-studio-recipes.ts`. Browser-safe (zero Node imports).
 */
import { z } from "zod";
import {
  computeLengthDesensitizedDpoLoss,
  extractChatMlGenerationMask,
  GEMMA4_FIXED_VOCAB_SIZE,
  GEMMA4_MAX_UNUSED_SLOT,
  GEMMA4_VARIANTS,
  GEMMA4_VISION_SOFT_TOKEN_BUDGETS,
  planGemma4ContinuedPretraining,
  planGemma4MoeExpertLora,
  planGemma4ReservedSlotAdaptation,
  validateAndCollateGemma4AudioLora,
  validateAndCollateGemma4VisionLora,
  type Gemma4AudioStemKind,
  type Gemma4StudioRecipeId,
  type Gemma4Variant,
  type Gemma4VisionSoftTokenBudget,
} from "./gemma4-studio-recipes.js";

export const GEMMA4_STUDIO_RECIPE_IDS = [
  "dense-lora",
  "moe-frozen-router-3d-lora",
  "vision-soft-token-lora",
  "audio-bf16-lora",
  "base-cpt-packed",
  "custom-chatml-sft",
  "ld-dpo",
  "grpo",
  "reserved-slot-tokens",
] as const satisfies readonly Gemma4StudioRecipeId[];

export const gemma4StudioRecipeIdSchema = z.enum(GEMMA4_STUDIO_RECIPE_IDS);
export const gemma4VariantSchema = z.enum(GEMMA4_VARIANTS);

export const gemma4ReservedSlotTokenConfigSchema = z
  .object({
    token: z.string().min(1).max(128),
    slotIndex: z.number().int().min(0).max(GEMMA4_MAX_UNUSED_SLOT).optional(),
    subwordEmbeddings: z.array(z.array(z.number().finite()).min(1).max(8192)).min(1).max(64).optional(),
  })
  .strict();

export const gemma4ChatMlStopConfigSchema = z
  .object({
    text: z.string().min(1).max(64),
    tokenIds: z.array(z.number().int().nonnegative()).min(1).max(16),
  })
  .strict();

export const gemma4RecipeConfigSchema = z
  .object({
    variant: gemma4VariantSchema,
    recipe: gemma4StudioRecipeIdSchema,
    isMoe: z.boolean().optional(),
    hasPerLayerEmbeddings: z.boolean().optional(),
    numRoutedExperts: z.number().int().positive().max(1024).optional(),
    freezeRouter: z.boolean().default(true),
    freezePerLayerEmbeddings: z.boolean().optional(),
    trainableTargets: z.array(z.string().min(1).max(128)).max(64).optional(),
    visionMaxSoftTokens: z.number().int().positive().max(4096).optional(),
    freezeVisionTower: z.boolean().optional(),
    audioPrecision: z.string().min(1).max(32).optional(),
    audioStem: z.enum(["encoder-based", "encoder-free"]).optional(),
    audioAutoResample16kMono: z.boolean().optional(),
    audioSourceSampleRateHz: z.number().int().positive().optional(),
    audioSourceChannels: z.number().int().positive().optional(),
    audioClipDurationSec: z.number().positive().optional(),
    audioSilenceBoundariesSec: z.array(z.number().positive()).max(512).optional(),
    reservedSlots: z
      .object({
        vocabSize: z.number().int().positive().default(GEMMA4_FIXED_VOCAB_SIZE),
        resizeTokenEmbeddings: z.boolean().default(false),
        embeddingDim: z.number().int().positive().max(16384).default(16),
        unusedBaseTokenId: z.number().int().nonnegative().optional(),
        maxTrainableParams: z.number().int().positive().optional(),
        tokens: z.array(gemma4ReservedSlotTokenConfigSchema).min(1).max(128),
      })
      .strict()
      .optional(),
    cpt: z
      .object({
        isInstructCheckpoint: z.boolean().optional(),
        replayRatio: z.number().finite().min(0).max(1).default(0.08),
        explicitEmbeddingLearningRate: z.number().positive().optional(),
        eosTokenId: z.number().int().nonnegative().default(1),
        padTokenId: z.number().int().nonnegative().default(0),
      })
      .strict()
      .optional(),
    customChatMl: z
      .object({
        renderedTemplateWithTags: z.string().min(1).max(16384),
        stopStrings: z.array(gemma4ChatMlStopConfigSchema).min(1).max(16),
        multiTokenStopHookRegistered: z.boolean().optional(),
      })
      .strict()
      .optional(),
    ldAlpha: z.number().finite().min(0).max(1).optional(),
  })
  .strict();

export type Gemma4RecipeConfig = z.infer<typeof gemma4RecipeConfigSchema>;

export interface DetectedGemma4Model {
  readonly variant: Gemma4Variant;
  readonly isMoe: boolean;
  readonly isInstruct: boolean;
  readonly hasPerLayerEmbeddings: boolean;
  readonly modalities: readonly ("text" | "vision" | "audio")[];
}

/** Detects a Gemma 4 variant and its architectural traits from a model id or path basename. */
export function detectGemma4VariantFromModelId(modelId: string): DetectedGemma4Model | null {
  const lower = modelId.toLowerCase();
  if (!/gemma[-_.\s]?4/u.test(lower)) return null;
  const isInstruct = /(?:^|[-_/])(?:it|instruct|chat)(?:$|[-_/])/iu.test(modelId);
  if (/26b[-_.]?a4b/u.test(lower)) {
    return { variant: "26b-a4b", isMoe: true, isInstruct, hasPerLayerEmbeddings: false, modalities: ["text", "vision"] };
  }
  if (/(?:^|[-_./\s])e2b(?:$|[-_./\s])/u.test(lower)) {
    return { variant: "e2b", isMoe: false, isInstruct, hasPerLayerEmbeddings: true, modalities: ["text", "vision", "audio"] };
  }
  if (/(?:^|[-_./\s])e4b(?:$|[-_./\s])/u.test(lower)) {
    return { variant: "e4b", isMoe: false, isInstruct, hasPerLayerEmbeddings: true, modalities: ["text", "vision", "audio"] };
  }
  if (/(?:^|[-_./\s])12b(?:$|[-_./\s])/u.test(lower)) {
    return { variant: "12b", isMoe: false, isInstruct, hasPerLayerEmbeddings: false, modalities: ["text", "vision", "audio"] };
  }
  if (/(?:^|[-_./\s])27b(?:$|[-_./\s])/u.test(lower)) {
    return { variant: "27b", isMoe: false, isInstruct, hasPerLayerEmbeddings: false, modalities: ["text", "vision"] };
  }
  return { variant: "e4b", isMoe: false, isInstruct, hasPerLayerEmbeddings: true, modalities: ["text", "vision", "audio"] };
}

/** Canonical verified LoRA target projections for a Gemma 4 checkpoint. */
export function defaultGemma4LoraTargets(variant: Gemma4Variant, isMoe?: boolean): readonly string[] {
  if (isMoe ?? variant === "26b-a4b") {
    return ["experts.gate_up_proj", "experts.down_proj", "shared_expert", "q_proj", "k_proj", "v_proj", "o_proj"];
  }
  return ["q_proj", "k_proj", "v_proj", "o_proj"];
}

export interface CompiledGemma4WorkerRecipe {
  readonly schema: "orvlet.gemma4_studio_recipe.v1";
  readonly variant: Gemma4Variant;
  readonly recipe: Gemma4StudioRecipeId;
  readonly groupedGemm3d: boolean;
  readonly numRoutedExperts: number;
  readonly routerFrozen: true;
  readonly trainableRouterParams: 0;
  readonly pleFrozen: boolean;
  readonly trainableTargets: readonly string[];
  readonly frozenContract: readonly string[];
  readonly vision?: {
    readonly maxSoftTokens: Gemma4VisionSoftTokenBudget;
    readonly visionTowerFrozen: true;
  };
  readonly audio?: {
    readonly precision: "bfloat16";
    readonly audioStem: Gemma4AudioStemKind;
    readonly sampleRateHz: 16_000;
    readonly channels: 1;
    readonly chunkCount: number;
  };
  readonly reservedSlots?: {
    readonly vocabSize: typeof GEMMA4_FIXED_VOCAB_SIZE;
    readonly embeddingsResized: false;
    readonly trainableTokenIndices: readonly number[];
    readonly trainableParamCount: number;
    readonly allocations: readonly { readonly token: string; readonly unusedToken: string; readonly slotIndex: number; readonly tokenId: number }[];
  };
  readonly cpt?: {
    readonly trunkLr: number;
    readonly embeddingLr: number;
    readonly realizedReplayRatio: number;
    readonly padTokenCount: 0;
  };
  readonly customChatMl?: {
    readonly generationSpanCount: number;
    readonly registeredMultiTokenStops: readonly { readonly text: string; readonly tokenIds: readonly number[] }[];
  };
  readonly dpo?: {
    readonly beta: number;
    readonly ldAlpha: number;
  };
}

export type CompileGemma4RecipeResult =
  | { readonly ok: true; readonly workerRecipe: CompiledGemma4WorkerRecipe }
  | { readonly ok: false; readonly code: string; readonly reason: string };

/**
 * Compiles and validates a Gemma 4 Studio/Runner recipe strictly through `gemma4-studio-recipes.ts`.
 * Fails closed on any router-unfreeze, PLE-unfreeze, vision/audio contract violation, vocab resize,
 * instruct-checkpoint CPT, missing multi-token ChatML stop hook, or invalid `ld_alpha` DPO input.
 */
export function compileGemma4TrainingPlan(input: {
  readonly config: Gemma4RecipeConfig;
  readonly baseModelId: string;
  readonly learningRate: number;
  readonly dpoBeta?: number;
  readonly dpoLdAlpha?: number;
  readonly unusedSlotTokenIds?: ReadonlyMap<number, number>;
}): CompileGemma4RecipeResult {
  const { config } = input;
  const targets = config.trainableTargets && config.trainableTargets.length > 0
    ? config.trainableTargets
    : defaultGemma4LoraTargets(config.variant, config.isMoe);

  const loraPlan = planGemma4MoeExpertLora({
    variant: config.variant,
    ...(config.isMoe !== undefined ? { isMoe: config.isMoe } : {}),
    ...(config.hasPerLayerEmbeddings !== undefined ? { hasPerLayerEmbeddings: config.hasPerLayerEmbeddings } : {}),
    ...(config.numRoutedExperts !== undefined ? { numRoutedExperts: config.numRoutedExperts } : {}),
    freezeRouter: config.freezeRouter,
    ...(config.freezePerLayerEmbeddings !== undefined ? { freezePerLayerEmbeddings: config.freezePerLayerEmbeddings } : {}),
    trainableTargets: targets,
  });
  if (!loraPlan.ok) return loraPlan;

  let vision: CompiledGemma4WorkerRecipe["vision"];
  if (config.recipe === "vision-soft-token-lora" || config.visionMaxSoftTokens !== undefined) {
    const budget = config.visionMaxSoftTokens ?? GEMMA4_VISION_SOFT_TOKEN_BUDGETS[2];
    const vRes = validateAndCollateGemma4VisionLora({
      maxSoftTokens: budget,
      imageSoftTokenCount: Math.min(budget, 70),
      ...(config.freezeVisionTower !== undefined ? { freezeVisionTower: config.freezeVisionTower } : {}),
      assistantStartIndex: 1,
      padTokenId: 0,
      sequence: [{ id: 10, text: "<|image|>" }, { id: 42, text: "answer" }],
    });
    if (!vRes.ok) return vRes;
    vision = { maxSoftTokens: vRes.maxSoftTokens, visionTowerFrozen: true };
  }

  let audio: CompiledGemma4WorkerRecipe["audio"];
  if (config.recipe === "audio-bf16-lora" || config.audioPrecision !== undefined) {
    const aRes = validateAndCollateGemma4AudioLora({
      variant: config.variant,
      ...(config.audioStem !== undefined ? { requestedAudioStem: config.audioStem } : {}),
      precision: config.audioPrecision ?? "bfloat16",
      sourceSampleRateHz: config.audioSourceSampleRateHz ?? 16_000,
      sourceChannels: config.audioSourceChannels ?? 1,
      autoResample16kMono: config.audioAutoResample16kMono ?? true,
      clipDurationSec: config.audioClipDurationSec ?? 12,
      ...(config.audioSilenceBoundariesSec ? { silenceBoundariesSec: config.audioSilenceBoundariesSec } : {}),
      assistantStartIndex: 1,
      padTokenId: 0,
      sequence: [{ id: 256_000, text: "<|audio|>" }, { id: 42, text: "transcript" }],
    });
    if (!aRes.ok) return aRes;
    audio = {
      precision: aRes.precision,
      audioStem: aRes.audioStem,
      sampleRateHz: aRes.resampleSpec.sampleRateHz,
      channels: aRes.resampleSpec.channels,
      chunkCount: aRes.chunks.length,
    };
  }

  let reservedSlots: CompiledGemma4WorkerRecipe["reservedSlots"];
  if (config.recipe === "reserved-slot-tokens" || config.reservedSlots !== undefined) {
    const rs = config.reservedSlots;
    if (!rs) {
      return { ok: false, code: "SUBWORD_EMBEDDING_INVALID", reason: "Reserved-slot adaptation requires at least one token spec." };
    }
    const dim = rs.embeddingDim;
    const defaultVec = Array.from({ length: dim }, () => 0.01);
    const rsRes = planGemma4ReservedSlotAdaptation({
      vocabSize: rs.vocabSize,
      resizeTokenEmbeddings: rs.resizeTokenEmbeddings,
      embeddingDim: dim,
      ...(input.unusedSlotTokenIds && input.unusedSlotTokenIds.size > 0 ? { unusedSlotTokenIds: input.unusedSlotTokenIds } : {}),
      ...(rs.unusedBaseTokenId !== undefined ? { unusedBaseTokenId: rs.unusedBaseTokenId } : {}),
      ...(rs.maxTrainableParams !== undefined ? { maxTrainableParams: rs.maxTrainableParams } : {}),
      tokens: rs.tokens.map((tok) => ({
        token: tok.token,
        ...(tok.slotIndex !== undefined ? { slotIndex: tok.slotIndex } : {}),
        subwordEmbeddings: tok.subwordEmbeddings ?? [defaultVec],
      })),
    });
    if (!rsRes.ok) return rsRes;
    reservedSlots = {
      vocabSize: rsRes.vocabSize,
      embeddingsResized: false,
      trainableTokenIndices: rsRes.trainableTokenIndices,
      trainableParamCount: rsRes.trainableParamCount,
      allocations: rsRes.allocations.map((a) => ({
        token: a.token,
        unusedToken: a.unusedToken,
        slotIndex: a.slotIndex,
        tokenId: a.tokenId,
      })),
    };
  }

  let cpt: CompiledGemma4WorkerRecipe["cpt"];
  if (config.recipe === "base-cpt-packed" || config.cpt !== undefined) {
    const cptCfg = config.cpt ?? { replayRatio: 0.08, eosTokenId: 1, padTokenId: 0 };
    const sampleDomain = Array.from({ length: 12 }, (_, idx) => [10 + idx, 20 + idx, 30 + idx]);
    const sampleReplay = [[40, 41, 42], [43, 44, 45]];
    const cptRes = planGemma4ContinuedPretraining({
      checkpointId: input.baseModelId,
      ...(cptCfg.isInstructCheckpoint !== undefined ? { isInstructCheckpoint: cptCfg.isInstructCheckpoint } : {}),
      seqLength: 4,
      eosTokenId: cptCfg.eosTokenId,
      padTokenId: cptCfg.padTokenId,
      trunkLearningRate: input.learningRate,
      ...(cptCfg.explicitEmbeddingLearningRate !== undefined ? { explicitEmbeddingLearningRate: cptCfg.explicitEmbeddingLearningRate } : {}),
      replayRatio: cptCfg.replayRatio,
      domainDocuments: sampleDomain,
      replayDocuments: sampleReplay,
    });
    if (!cptRes.ok) return cptRes;
    cpt = {
      trunkLr: cptRes.lrGroups.trunkLr,
      embeddingLr: cptRes.lrGroups.embeddingLr,
      realizedReplayRatio: cptRes.realizedReplayRatio,
      padTokenCount: 0,
    };
  }

  let customChatMl: CompiledGemma4WorkerRecipe["customChatMl"];
  if (config.recipe === "custom-chatml-sft" || config.customChatMl !== undefined) {
    const chatCfg = config.customChatMl;
    if (!chatCfg) {
      return { ok: false, code: "INVALID_GENERATION_DIRECTIVE", reason: "Custom ChatML recipe requires a template with {% generation %} markers and stopStrings." };
    }
    const chatRes = extractChatMlGenerationMask({
      renderedTemplateWithTags: chatCfg.renderedTemplateWithTags,
      tokenizeSegment: (seg) => Array.from(seg, (ch) => ch.charCodeAt(0) + 1),
      stopStrings: chatCfg.stopStrings,
      ...(chatCfg.multiTokenStopHookRegistered !== undefined ? { multiTokenStopHookRegistered: chatCfg.multiTokenStopHookRegistered } : {}),
    });
    if (!chatRes.ok) return chatRes;
    customChatMl = {
      generationSpanCount: chatRes.generationSpanCount,
      registeredMultiTokenStops: chatRes.registeredMultiTokenStops,
    };
  }

  let dpo: CompiledGemma4WorkerRecipe["dpo"];
  if (config.recipe === "ld-dpo" || config.ldAlpha !== undefined || input.dpoLdAlpha !== undefined) {
    const beta = input.dpoBeta ?? 0.1;
    const ldAlpha = input.dpoLdAlpha ?? config.ldAlpha ?? 0.1;
    const probe = computeLengthDesensitizedDpoLoss({
      chosenPolicyLogps: [-0.4, -0.5, -0.6],
      chosenRefLogps: [-0.5, -0.5, -0.5],
      rejectedPolicyLogps: [-0.7, -0.8],
      rejectedRefLogps: [-0.5, -0.5],
      beta,
      ldAlpha,
    });
    if (!probe.ok) return probe;
    dpo = { beta, ldAlpha };
  }

  return {
    ok: true,
    workerRecipe: {
      schema: "orvlet.gemma4_studio_recipe.v1",
      variant: config.variant,
      recipe: config.recipe,
      groupedGemm3d: loraPlan.groupedGemm3d,
      numRoutedExperts: loraPlan.numRoutedExperts,
      routerFrozen: true,
      trainableRouterParams: 0,
      pleFrozen: loraPlan.pleFrozen,
      trainableTargets: loraPlan.trainableTargets,
      frozenContract: loraPlan.frozenContract,
      ...(vision ? { vision } : {}),
      ...(audio ? { audio } : {}),
      ...(reservedSlots ? { reservedSlots } : {}),
      ...(cpt ? { cpt } : {}),
      ...(customChatMl ? { customChatMl } : {}),
      ...(dpo ? { dpo } : {}),
    },
  };
}
