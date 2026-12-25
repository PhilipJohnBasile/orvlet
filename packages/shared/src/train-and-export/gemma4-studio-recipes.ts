// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Gemma 4 Tuning Studio & gemma-skills Pure-CPU Recipes (rows #3414, #3415, #3416;
 * specs/council-cpu-training-residency-gates.md). Pure domain planners, collators, and guards.
 */
import { resolveReservedSlotTokenId } from "./gemma4-unused-slots.js";
export { GEMMA4_UNUSED_SLOT_RUNS, gemma4UnusedSlotTokenId, resolveReservedSlotTokenId, resolveUnusedSlotTokenIds } from "./gemma4-unused-slots.js";

export const IGNORE_INDEX = -100 as const;
export const GEMMA4_FIXED_VOCAB_SIZE = 262_144 as const;
export const GEMMA4_MAX_UNUSED_SLOT = 6_226 as const;
export const GEMMA4_UNUSED_SLOT_COUNT = 6_227 as const;
export const GEMMA4_VISION_SOFT_TOKEN_BUDGETS = [70, 140, 280, 560, 1_120] as const;
export const GEMMA4_AUDIO_MASKED_TOKEN_IDS = [256_000, 258_881, 258_883] as const;
export const GEMMA4_VARIANTS = ["e2b", "e4b", "12b", "26b-a4b", "27b"] as const;

export type Gemma4Variant = (typeof GEMMA4_VARIANTS)[number];
export type Gemma4VisionSoftTokenBudget = (typeof GEMMA4_VISION_SOFT_TOKEN_BUDGETS)[number];
export type Gemma4AudioStemKind = "encoder-based" | "encoder-free";
export type GateFailure<Code extends string = string> = { readonly ok: false; readonly code: Code; readonly reason: string };

const fail = <C extends string>(code: C, reason: string): GateFailure<C> => ({ ok: false, code, reason });

const ROUTER_PARAM_RE = /(?:^|[./])(?:router|moe_router|top_k_gate|router_logits|shared_expert_gate)(?:[./]|$)|(?:^|[./])(?:mlp|moe|block_sparse_moe|feed_forward)\.gate(?:[./]|$)|(?:^|\.)gate(?:\.weight|\.bias)?$/u;
const PLE_PARAM_RE = /(?:^|[./])(?:per_layer_embeddings?|embed_tokens_per_layer|per_layer_model_projection|per_layer_input_gate|ple_embed)(?:[./]|$)/u;
const VISION_TOWER_PARAM_RE = /(?:^|[./])(?:vision_tower|vision_stem|vision_encoder)(?:[./]|$)/u;
const INSTRUCT_TAG_RE = /(?:^|[-_/])(?:it|instruct|chat)(?:$|[-_/])/iu;
const ALLOWED_LORA_TARGET_RE = /(?:^|[./])(?:experts\.(?:gate_up_proj|down_proj)|shared_expert(?:\.(?:gate_proj|up_proj|down_proj|gate_up_proj))?|(?:q|k|v|o)_proj)(?:[./]|$)/u;
const isPleVariant = (variant: Gemma4Variant, explicitPle?: boolean): boolean => explicitPle ?? (variant === "e2b" || variant === "e4b");

// ---- 1. MoE Frozen-Router 3D Expert LoRA Planner (#3414) --------------------------------------

export interface Gemma4MoeLoraPlanInput {
  readonly variant: Gemma4Variant; readonly isMoe?: boolean; readonly hasPerLayerEmbeddings?: boolean;
  readonly numRoutedExperts?: number; readonly freezeRouter?: boolean; readonly freezePerLayerEmbeddings?: boolean;
  readonly trainableTargets: readonly string[]; readonly candidateParameters?: readonly { readonly name: string; readonly trainable: boolean }[];
}
export type Gemma4MoeLoraErrorCode = "ROUTER_TRAINABLE_FORBIDDEN" | "PLE_FREEZE_REQUIRED" | "EMPTY_TRAINABLE_TARGETS" | "MISSING_MOE_3D_EXPERT_TARGETS" | "UNSUPPORTED_TARGET_PARAMETER";
export type Gemma4MoeLoraPlanResult =
  | { readonly ok: true; readonly groupedGemm3d: boolean; readonly numRoutedExperts: number; readonly routerFrozen: true; readonly trainableRouterParams: 0; readonly pleFrozen: boolean; readonly trainableTargets: readonly string[]; readonly frozenContract: readonly string[] }
  | GateFailure<Gemma4MoeLoraErrorCode>;

export function isRouterParameterPath(paramPath: string): boolean {
  if (/(?:^|[./])(?:experts|shared_expert)\.(?:gate_up_proj|gate_proj|up_proj|down_proj)(?:[./]|$)/u.test(paramPath)) return false;
  return ROUTER_PARAM_RE.test(paramPath.trim());
}

export function planGemma4MoeExpertLora(input: Gemma4MoeLoraPlanInput): Gemma4MoeLoraPlanResult {
  if (input.freezeRouter === false) return fail("ROUTER_TRAINABLE_FORBIDDEN", "MoE router must remain strictly frozen during LoRA.");
  const hasPle = isPleVariant(input.variant, input.hasPerLayerEmbeddings);
  if (hasPle && input.freezePerLayerEmbeddings === false) return fail("PLE_FREEZE_REQUIRED", "Gemma 4 E2B/E4B Per-Layer Embeddings must remain frozen during LoRA.");
  if (input.trainableTargets.length === 0) return fail("EMPTY_TRAINABLE_TARGETS", "At least one valid LoRA target parameter must be specified.");
  for (const target of input.trainableTargets) {
    if (isRouterParameterPath(target)) return fail("ROUTER_TRAINABLE_FORBIDDEN", `Router parameter '${target}' cannot be trainable.`);
    if (hasPle && PLE_PARAM_RE.test(target)) return fail("PLE_FREEZE_REQUIRED", `PLE parameter '${target}' must remain frozen on ${input.variant}.`);
    if (!ALLOWED_LORA_TARGET_RE.test(target)) return fail("UNSUPPORTED_TARGET_PARAMETER", `Target '${target}' is outside verified Gemma 4 LoRA targets.`);
  }
  for (const param of input.candidateParameters ?? []) {
    if (!param.trainable) continue;
    if (isRouterParameterPath(param.name)) return fail("ROUTER_TRAINABLE_FORBIDDEN", `Manifest marks router '${param.name}' trainable.`);
    if (hasPle && PLE_PARAM_RE.test(param.name)) return fail("PLE_FREEZE_REQUIRED", `Manifest marks PLE '${param.name}' trainable.`);
  }
  const isMoe = input.isMoe ?? input.variant === "26b-a4b";
  if (isMoe) {
    const hasAll = input.trainableTargets.some((t) => t.includes("experts.gate_up_proj")) && input.trainableTargets.some((t) => t.includes("experts.down_proj")) && input.trainableTargets.some((t) => t.includes("shared_expert"));
    if (!hasAll) return fail("MISSING_MOE_3D_EXPERT_TARGETS", "MoE LoRA requires experts.gate_up_proj, experts.down_proj, and shared_expert.");
  }
  const numRoutedExperts = isMoe ? (input.numRoutedExperts ?? 128) : 0;
  if (isMoe && (!Number.isInteger(numRoutedExperts) || numRoutedExperts <= 0)) return fail("MISSING_MOE_3D_EXPERT_TARGETS", "MoE checkpoint requires a positive integer numRoutedExperts.");
  return { ok: true, groupedGemm3d: isMoe, numRoutedExperts, routerFrozen: true, trainableRouterParams: 0, pleFrozen: hasPle, trainableTargets: [...new Set(input.trainableTargets)], frozenContract: ["router", ...(hasPle ? ["per_layer_embeddings"] : [])] };
}

// ---- 2. Multimodal Vision & Audio LoRA Collators/Validators (#3414) ---------------------------

export interface StudioSequenceToken { readonly id: number; readonly text?: string }
export interface Gemma4VisionLoraInput {
  readonly maxSoftTokens: number; readonly imageSoftTokenCount: number; readonly freezeVisionTower?: boolean;
  readonly trainableParameters?: readonly string[]; readonly assistantStartIndex: number; readonly padTokenId: number;
  readonly imageTokenIds?: readonly number[]; readonly sequence: readonly StudioSequenceToken[];
}
export type Gemma4VisionLoraResult =
  | { readonly ok: true; readonly maxSoftTokens: Gemma4VisionSoftTokenBudget; readonly visionTowerFrozen: true; readonly labels: readonly number[]; readonly supervisedTokenCount: number }
  | GateFailure<"INVALID_VISION_SOFT_TOKEN_BUDGET" | "VISION_TOWER_MUST_BE_FROZEN" | "VISION_SOFT_TOKEN_OVERFLOW" | "ZERO_SUPERVISED_TOKENS">;

const IMAGE_TOKEN_TEXT_SET = new Set(["<|image|>", "<image|>", "<image_soft_token>"]);

export function validateAndCollateGemma4VisionLora(input: Gemma4VisionLoraInput): Gemma4VisionLoraResult {
  if (!(GEMMA4_VISION_SOFT_TOKEN_BUDGETS as readonly number[]).includes(input.maxSoftTokens)) return fail("INVALID_VISION_SOFT_TOKEN_BUDGET", `maxSoftTokens (${input.maxSoftTokens}) must be 70, 140, 280, 560, or 1120.`);
  if (input.freezeVisionTower === false || (input.trainableParameters ?? []).some((p) => VISION_TOWER_PARAM_RE.test(p))) return fail("VISION_TOWER_MUST_BE_FROZEN", "Vision tower/stem parameters must stay frozen during Vision LoRA.");
  if (!Number.isInteger(input.imageSoftTokenCount) || input.imageSoftTokenCount <= 0 || input.imageSoftTokenCount > input.maxSoftTokens) return fail("VISION_SOFT_TOKEN_OVERFLOW", `imageSoftTokenCount (${input.imageSoftTokenCount}) exceeds budget ${input.maxSoftTokens}.`);
  const imageIds = new Set(input.imageTokenIds ?? []);
  const labels = input.sequence.map((tok, idx) => {
    if (idx < input.assistantStartIndex || tok.id === input.padTokenId || tok.text === "<pad>") return IGNORE_INDEX;
    return imageIds.has(tok.id) || (tok.text !== undefined && IMAGE_TOKEN_TEXT_SET.has(tok.text)) ? IGNORE_INDEX : tok.id;
  });
  const supervisedTokenCount = labels.filter((id) => id !== IGNORE_INDEX).length;
  if (supervisedTokenCount === 0) return fail("ZERO_SUPERVISED_TOKENS", "Vision LoRA sequence has zero supervised completion tokens.");
  return { ok: true, maxSoftTokens: input.maxSoftTokens as Gemma4VisionSoftTokenBudget, visionTowerFrozen: true, labels, supervisedTokenCount };
}

export interface Gemma4AudioChunk { readonly startSec: number; readonly endSec: number; readonly durationSec: number; readonly softTokens: number }
export interface Gemma4AudioLoraInput {
  readonly variant: Gemma4Variant; readonly requestedAudioStem?: Gemma4AudioStemKind; readonly precision: string;
  readonly sourceSampleRateHz: number; readonly sourceChannels: number; readonly autoResample16kMono?: boolean;
  readonly clipDurationSec: number; readonly silenceBoundariesSec?: readonly number[];
  readonly assistantStartIndex: number; readonly padTokenId: number; readonly sequence: readonly StudioSequenceToken[];
}
export type Gemma4AudioLoraResult =
  | { readonly ok: true; readonly precision: "bfloat16"; readonly audioStem: Gemma4AudioStemKind; readonly resampleSpec: { readonly resampled: boolean; readonly sampleRateHz: 16_000; readonly channels: 1 }; readonly chunks: readonly Gemma4AudioChunk[]; readonly labels: readonly number[]; readonly supervisedTokenCount: number }
  | GateFailure<"AUDIO_PRECISION_MUST_BE_BF16" | "AUDIO_RESAMPLE_16K_MONO_REQUIRED" | "AUDIO_CHUNK_EXCEEDS_30S" | "AUDIO_STEM_MISMATCH" | "ZERO_SUPERVISED_TOKENS">;

const AUDIO_MASKED_ID_SET = new Set<number>(GEMMA4_AUDIO_MASKED_TOKEN_IDS);
const AUDIO_TOKEN_TEXT_SET = new Set(["<|audio|>", "<audio|>", "<audio_soft_token>"]);

export function chunkAudioAtSilenceBoundaries(durationSec: number, silenceBoundariesSec: readonly number[] = [], maxChunkSec = 30): readonly Gemma4AudioChunk[] | null {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return null;
  const points = [...new Set(silenceBoundariesSec.filter((t) => Number.isFinite(t) && t > 0 && t < durationSec))].sort((a, b) => a - b);
  points.push(durationSec);
  const chunks: Gemma4AudioChunk[] = [];
  let cursor = 0;
  let idx = 0;
  while (cursor < durationSec - 1e-9) {
    let bestEnd = -1;
    while (idx < points.length && points[idx]! - cursor <= maxChunkSec + 1e-9) bestEnd = points[idx++]!;
    if (bestEnd <= cursor) return null;
    const dur = Number((bestEnd - cursor).toFixed(6));
    chunks.push({ startSec: cursor, endSec: bestEnd, durationSec: dur, softTokens: Math.ceil(dur * 25) });
    cursor = bestEnd;
  }
  return chunks;
}

export function validateAndCollateGemma4AudioLora(input: Gemma4AudioLoraInput): Gemma4AudioLoraResult {
  if (input.precision !== "bfloat16") return fail("AUDIO_PRECISION_MUST_BE_BF16", `Audio LoRA requires mandatory bfloat16 precision; '${input.precision}' overflows.`);
  const expectedStem: Gemma4AudioStemKind | null = input.variant === "e2b" || input.variant === "e4b" ? "encoder-based" : input.variant === "12b" ? "encoder-free" : null;
  if (!expectedStem || (input.requestedAudioStem !== undefined && input.requestedAudioStem !== expectedStem)) return fail("AUDIO_STEM_MISMATCH", `Variant '${input.variant}' requires '${expectedStem ?? "supported"}' audio stem.`);
  const needsResample = input.sourceSampleRateHz !== 16_000 || input.sourceChannels !== 1;
  if (needsResample && input.autoResample16kMono !== true) return fail("AUDIO_RESAMPLE_16K_MONO_REQUIRED", "Audio clip requires 16000 Hz mono resampling.");
  const chunks = chunkAudioAtSilenceBoundaries(input.clipDurationSec, input.silenceBoundariesSec, 30);
  if (!chunks) return fail("AUDIO_CHUNK_EXCEEDS_30S", "Audio clip exceeds 30 s without valid silence boundaries.");
  const labels = input.sequence.map((tok, idx) => {
    if (idx < input.assistantStartIndex || tok.id === input.padTokenId || tok.text === "<pad>") return IGNORE_INDEX;
    return AUDIO_MASKED_ID_SET.has(tok.id) || (tok.text !== undefined && AUDIO_TOKEN_TEXT_SET.has(tok.text)) ? IGNORE_INDEX : tok.id;
  });
  const supervisedTokenCount = labels.filter((id) => id !== IGNORE_INDEX).length;
  if (supervisedTokenCount === 0) return fail("ZERO_SUPERVISED_TOKENS", "Audio LoRA sequence has zero supervised completion tokens.");
  return { ok: true, precision: "bfloat16", audioStem: expectedStem, resampleSpec: { resampled: needsResample, sampleRateHz: 16_000, channels: 1 }, chunks, labels, supervisedTokenCount };
}

// ---- 3. Reserved-Slot Adaptation, Base-Only CPT, ChatML, Tool-Thought SFT & ld_alpha DPO (#3415)

export interface ReservedSlotTokenSpec { readonly token: string; readonly slotIndex?: number; readonly subwordEmbeddings: readonly (readonly number[])[] }
export interface ReservedSlotAllocation { readonly token: string; readonly unusedToken: string; readonly slotIndex: number; readonly tokenId: number; readonly initializedEmbedding: readonly number[] }
export interface Gemma4ReservedSlotInput {
  readonly vocabSize?: number; readonly resizeTokenEmbeddings?: boolean; readonly embeddingDim: number;
  /** Tokenizer slot -> ID map (resolveUnusedSlotTokenIds) wins; unusedBaseTokenId only for a truly contiguous custom vocab. */
  readonly unusedSlotTokenIds?: ReadonlyMap<number, number>;
  readonly unusedBaseTokenId?: number; readonly maxTrainableParams?: number; readonly tokens: readonly ReservedSlotTokenSpec[];
}

export type Gemma4ReservedSlotResult =
  | { readonly ok: true; readonly vocabSize: typeof GEMMA4_FIXED_VOCAB_SIZE; readonly embeddingsResized: false; readonly allocations: readonly ReservedSlotAllocation[]; readonly trainableTokenIndices: readonly number[]; readonly trainableParamCount: number; readonly fullEmbeddingParamCount: number }
  | GateFailure<"VOCAB_RESIZE_FORBIDDEN" | "INVALID_UNUSED_SLOT_RANGE" | "SUBWORD_EMBEDDING_INVALID" | "TRAINABLE_TOKEN_BUDGET_EXCEEDED">;

export function planGemma4ReservedSlotAdaptation(input: Gemma4ReservedSlotInput): Gemma4ReservedSlotResult {
  const vocabSize = input.vocabSize ?? GEMMA4_FIXED_VOCAB_SIZE;
  if (input.resizeTokenEmbeddings === true || vocabSize !== GEMMA4_FIXED_VOCAB_SIZE) return fail("VOCAB_RESIZE_FORBIDDEN", "Reserved-slot adaptation forbids resize_token_embeddings(); vocab must stay 262,144.");
  if (!Number.isInteger(input.embeddingDim) || input.embeddingDim <= 0 || input.tokens.length === 0) return fail("SUBWORD_EMBEDDING_INVALID", "Positive embeddingDim and non-empty token specs are required.");
  const baseTokenId = input.unusedBaseTokenId;
  if (input.unusedSlotTokenIds === undefined && baseTokenId !== undefined && (baseTokenId < 0 || baseTokenId + GEMMA4_MAX_UNUSED_SLOT >= GEMMA4_FIXED_VOCAB_SIZE)) return fail("INVALID_UNUSED_SLOT_RANGE", "unusedBaseTokenId places <unused*> outside 262,144 vocabulary.");
  const slotTokenId = (slot: number) => resolveReservedSlotTokenId(slot, input.unusedSlotTokenIds, baseTokenId);
  const usedTokenIds = new Set<number>();
  const usedSlots = new Set<number>();
  const seenTokens = new Set<string>();
  let nextSlot = 0;
  const allocations: ReservedSlotAllocation[] = [];
  for (const spec of input.tokens) {
    if (!spec.token || seenTokens.has(spec.token)) return fail("INVALID_UNUSED_SLOT_RANGE", `Duplicate or empty token '${spec.token}'.`);
    seenTokens.add(spec.token);
    while (spec.slotIndex === undefined && usedSlots.has(nextSlot)) nextSlot++;
    const slot = spec.slotIndex ?? nextSlot;
    if (!Number.isInteger(slot) || slot < 0 || slot > GEMMA4_MAX_UNUSED_SLOT || usedSlots.has(slot)) return fail("INVALID_UNUSED_SLOT_RANGE", `Slot ${slot} is outside <unused0>..<unused6226> or collided.`);
    usedSlots.add(slot);
    if (spec.subwordEmbeddings.length === 0) return fail("SUBWORD_EMBEDDING_INVALID", `Token '${spec.token}' lacks subword embeddings.`);
    const mean = Array.from({ length: input.embeddingDim }, () => 0);
    for (const vec of spec.subwordEmbeddings) {
      if (vec.length !== input.embeddingDim || vec.some((v) => !Number.isFinite(v))) return fail("SUBWORD_EMBEDDING_INVALID", `Subword vector invalid on '${spec.token}'.`);
      for (let d = 0; d < input.embeddingDim; d++) mean[d]! += vec[d]!;
    }
    for (let d = 0; d < input.embeddingDim; d++) mean[d] = mean[d]! / spec.subwordEmbeddings.length;
    const tokenId = slotTokenId(slot);
    if (tokenId === null || !Number.isInteger(tokenId) || tokenId < 0 || tokenId >= GEMMA4_FIXED_VOCAB_SIZE || usedTokenIds.has(tokenId)) return fail("INVALID_UNUSED_SLOT_RANGE", `<unused${slot}> has no unique token ID inside the 262,144 vocabulary.`);
    usedTokenIds.add(tokenId);
    allocations.push({ token: spec.token, unusedToken: `<unused${slot}>`, slotIndex: slot, tokenId, initializedEmbedding: mean });
  }
  const trainableTokenIndices = allocations.map((a) => a.tokenId).sort((a, b) => a - b);
  const trainableParamCount = trainableTokenIndices.length * input.embeddingDim;
  const fullEmbeddingParamCount = GEMMA4_FIXED_VOCAB_SIZE * input.embeddingDim;
  if (trainableParamCount >= (input.maxTrainableParams ?? 100_000)) return fail("TRAINABLE_TOKEN_BUDGET_EXCEEDED", `Trainable params (${trainableParamCount}) exceed row-isolation cap.`);
  return { ok: true, vocabSize: GEMMA4_FIXED_VOCAB_SIZE, embeddingsResized: false, allocations, trainableTokenIndices, trainableParamCount, fullEmbeddingParamCount };
}

export interface Gemma4CptPlanInput {
  readonly checkpointId: string; readonly isInstructCheckpoint?: boolean; readonly seqLength: number;
  readonly eosTokenId: number; readonly padTokenId: number; readonly trunkLearningRate: number;
  readonly explicitEmbeddingLearningRate?: number; readonly replayRatio: number;
  readonly domainDocuments: readonly (readonly number[])[]; readonly replayDocuments: readonly (readonly number[])[];
}
export type Gemma4CptPlanResult =
  | { readonly ok: true; readonly packedSequences: readonly (readonly number[])[]; readonly domainBlockCount: number; readonly replayBlockCount: number; readonly realizedReplayRatio: number; readonly padTokenCount: 0; readonly lrGroups: { readonly trunkLr: number; readonly embeddingLr: number } }
  | GateFailure<"CPT_INSTRUCT_CHECKPOINT_FORBIDDEN" | "CPT_PAD_TOKEN_FORBIDDEN" | "CPT_EMBEDDING_LR_RATIO_INVALID" | "CPT_REPLAY_RATIO_OUT_OF_RANGE" | "CPT_INSUFFICIENT_TOKENS">;

function packDocsEosZeroPad(docs: readonly (readonly number[])[], eosId: number, padId: number, seqLen: number): number[][] | "PAD" {
  const flat: number[] = [];
  for (const doc of docs) {
    if (doc.length === 0) continue;
    for (const tok of doc) {
      if (tok === padId) return "PAD";
      flat.push(tok);
    }
    flat.push(eosId);
  }
  const blocks: number[][] = [];
  for (let off = 0; off + seqLen <= flat.length; off += seqLen) blocks.push(flat.slice(off, off + seqLen));
  return blocks;
}

export function planGemma4ContinuedPretraining(input: Gemma4CptPlanInput): Gemma4CptPlanResult {
  if (input.isInstructCheckpoint === true || INSTRUCT_TAG_RE.test(input.checkpointId)) return fail("CPT_INSTRUCT_CHECKPOINT_FORBIDDEN", `Checkpoint '${input.checkpointId}' is instruction-tuned; CPT requires a base checkpoint.`);
  if (!Number.isFinite(input.replayRatio) || input.replayRatio < 0.05 || input.replayRatio > 0.1) return fail("CPT_REPLAY_RATIO_OUT_OF_RANGE", `replayRatio (${input.replayRatio}) must be in 0.05..0.10 (5%–10%).`);
  if (!Number.isFinite(input.trunkLearningRate) || input.trunkLearningRate <= 0 || !Number.isInteger(input.seqLength) || input.seqLength < 2) return fail("CPT_INSUFFICIENT_TOKENS", "Positive trunkLearningRate and seqLength >= 2 are required.");
  const expectedEmbedLr = input.trunkLearningRate / 5;
  if (input.explicitEmbeddingLearningRate !== undefined && Math.abs(input.trunkLearningRate / input.explicitEmbeddingLearningRate - 5) > 1e-6) return fail("CPT_EMBEDDING_LR_RATIO_INVALID", "CPT embedding LR group must be 5x lower than trunk LR.");
  const domainBlocks = packDocsEosZeroPad(input.domainDocuments, input.eosTokenId, input.padTokenId, input.seqLength);
  const replayBlocks = packDocsEosZeroPad(input.replayDocuments, input.eosTokenId, input.padTokenId, input.seqLength);
  if (domainBlocks === "PAD" || replayBlocks === "PAD" || input.eosTokenId === input.padTokenId) return fail("CPT_PAD_TOKEN_FORBIDDEN", "CPT EOS packing forbids <pad> tokens.");
  if (domainBlocks.length === 0 || replayBlocks.length === 0) return fail("CPT_INSUFFICIENT_TOKENS", "Domain and replay corpora must yield >= 1 packed sequence.");
  const neededReplay = Math.max(1, Math.round((domainBlocks.length * input.replayRatio) / (1 - input.replayRatio)));
  const realizedReplayRatio = neededReplay / (domainBlocks.length + neededReplay);
  if (realizedReplayRatio < 0.05 - 1e-9 || realizedReplayRatio > 0.1 + 1e-9) return fail("CPT_REPLAY_RATIO_OUT_OF_RANGE", `Realized replay share (${realizedReplayRatio.toFixed(4)}) outside 5%–10%.`);
  const mixed: number[][] = [];
  const stride = Math.max(1, Math.floor(domainBlocks.length / neededReplay));
  let rIdx = 0;
  for (let dIdx = 0; dIdx < domainBlocks.length; dIdx++) {
    mixed.push(domainBlocks[dIdx]!);
    if ((dIdx + 1) % stride === 0 && rIdx < neededReplay) mixed.push(replayBlocks[rIdx++ % replayBlocks.length]!);
  }
  while (rIdx < neededReplay) mixed.push(replayBlocks[rIdx++ % replayBlocks.length]!);
  return { ok: true, packedSequences: mixed, domainBlockCount: domainBlocks.length, replayBlockCount: neededReplay, realizedReplayRatio, padTokenCount: 0, lrGroups: { trunkLr: input.trunkLearningRate, embeddingLr: expectedEmbedLr } };
}

export interface ChatMlStopStringSpec { readonly text: string; readonly tokenIds: readonly number[] }

export function extractChatMlGenerationMask(input: {
  readonly renderedTemplateWithTags: string; readonly tokenizeSegment: (segmentText: string) => readonly number[];
  readonly stopStrings: readonly ChatMlStopStringSpec[]; readonly multiTokenStopHookRegistered?: boolean;
}):
  | { readonly ok: true; readonly inputIds: readonly number[]; readonly labels: readonly number[]; readonly generationSpanCount: number; readonly registeredMultiTokenStops: readonly ChatMlStopStringSpec[] }
  | GateFailure<"INVALID_GENERATION_DIRECTIVE" | "MULTI_TOKEN_STOP_REGISTRATION_REQUIRED"> {
  if (input.stopStrings.length === 0 || input.stopStrings.some((s) => !s.text || s.tokenIds.length === 0)) return fail("MULTI_TOKEN_STOP_REGISTRATION_REQUIRED", "At least one tokenized stop string (e.g. <|im_end|>) is required.");
  if (input.stopStrings.some((s) => s.tokenIds.length >= 2) && input.multiTokenStopHookRegistered === false) return fail("MULTI_TOKEN_STOP_REGISTRATION_REQUIRED", "Multi-token stop strings require explicit multi-token stop registration.");
  const tagRe = /\{%-?\s*(generation|endgeneration)\s*-?%\}/gu;
  const inputIds: number[] = [];
  const labels: number[] = [];
  let inGen = false;
  let cursor = 0;
  let generationSpanCount = 0;
  for (const match of input.renderedTemplateWithTags.matchAll(tagRe)) {
    const seg = input.renderedTemplateWithTags.slice(cursor, match.index!);
    for (const id of seg.length > 0 ? input.tokenizeSegment(seg) : []) {
      inputIds.push(id);
      labels.push(inGen ? id : IGNORE_INDEX);
    }
    if (match[1] === "generation") {
      if (inGen) return fail("INVALID_GENERATION_DIRECTIVE", "Nested {% generation %} blocks are forbidden.");
      inGen = true;
      generationSpanCount++;
    } else {
      if (!inGen) return fail("INVALID_GENERATION_DIRECTIVE", "Unmatched {% endgeneration %} directive.");
      inGen = false;
    }
    cursor = match.index! + match[0].length;
  }
  if (inGen || generationSpanCount === 0) return fail("INVALID_GENERATION_DIRECTIVE", "Template requires balanced {% generation %} blocks.");
  const tail = input.renderedTemplateWithTags.slice(cursor);
  for (const id of tail.length > 0 ? input.tokenizeSegment(tail) : []) {
    inputIds.push(id);
    labels.push(IGNORE_INDEX);
  }
  if (!labels.some((l) => l !== IGNORE_INDEX)) return fail("INVALID_GENERATION_DIRECTIVE", "Generation spans yielded zero supervised tokens.");
  return { ok: true, inputIds, labels, generationSpanCount, registeredMultiTokenStops: input.stopStrings };
}

export function collateGemma4ToolThoughtSft(input: {
  readonly examples: readonly { readonly promptTokens: readonly StudioSequenceToken[]; readonly assistantTokens: readonly StudioSequenceToken[] }[];
  readonly padTokenId: number; readonly enforceThinkingBalance?: boolean; readonly minThinkingRatio?: number; readonly maxThinkingRatio?: number;
}): { readonly ok: true; readonly collatedLabels: readonly (readonly number[])[]; readonly thinkingRatio: number } | GateFailure<"UNBALANCED_TOOL_OR_THINK_TAGS" | "THINKING_TRACE_IMBALANCE" | "ZERO_SUPERVISED_TOKENS"> {
  if (input.examples.length === 0) return fail("ZERO_SUPERVISED_TOKENS", "Tool/thought SFT dataset cannot be empty.");
  let thinkingCount = 0;
  const collatedLabels: number[][] = [];
  for (const ex of input.examples) {
    let inToolResp = false;
    let inThink = false;
    let sawThink = false;
    const labels: number[] = ex.promptTokens.map(() => IGNORE_INDEX);
    for (const tok of ex.assistantTokens) {
      const txt = tok.text ?? "";
      if (txt === "<|tool_response|>") {
        if (inToolResp) return fail("UNBALANCED_TOOL_OR_THINK_TAGS", "Nested <|tool_response|> tag.");
        inToolResp = true;
        labels.push(IGNORE_INDEX);
        continue;
      }
      if (txt === "<tool_response|>" || txt === "</|tool_response|>") {
        if (!inToolResp) return fail("UNBALANCED_TOOL_OR_THINK_TAGS", "Unmatched <tool_response|> closing tag.");
        inToolResp = false;
        labels.push(IGNORE_INDEX);
        continue;
      }
      if (txt === "<|think|>") {
        if (inThink) return fail("UNBALANCED_TOOL_OR_THINK_TAGS", "Nested <|think|> tag.");
        inThink = true;
        sawThink = true;
      } else if (txt === "<think|>" || txt === "</|think|>") {
        if (!inThink) return fail("UNBALANCED_TOOL_OR_THINK_TAGS", "Unmatched <think|> closing tag.");
        inThink = false;
      }
      labels.push(inToolResp || tok.id === input.padTokenId || txt === "<pad>" ? IGNORE_INDEX : tok.id);
    }
    if (inToolResp || inThink) return fail("UNBALANCED_TOOL_OR_THINK_TAGS", "Unclosed <|tool_response|> or <|think|> block.");
    if (!labels.some((l) => l !== IGNORE_INDEX)) return fail("ZERO_SUPERVISED_TOKENS", "Zero supervised tokens after tool masking.");
    if (sawThink) thinkingCount++;
    collatedLabels.push(labels);
  }
  const thinkingRatio = thinkingCount / input.examples.length;
  const minR = input.minThinkingRatio ?? 0.1;
  const maxR = input.maxThinkingRatio ?? 0.9;
  if (input.enforceThinkingBalance !== false && (thinkingRatio < minR - 1e-9 || thinkingRatio > maxR + 1e-9)) return fail("THINKING_TRACE_IMBALANCE", `Thinking share (${thinkingRatio.toFixed(3)}) outside [${minR}, ${maxR}].`);
  return { ok: true, collatedLabels, thinkingRatio };
}

export function computeLengthDesensitizedDpoLoss(input: {
  readonly chosenPolicyLogps: readonly number[]; readonly chosenRefLogps: readonly number[];
  readonly rejectedPolicyLogps: readonly number[]; readonly rejectedRefLogps: readonly number[];
  readonly beta?: number; readonly ldAlpha?: number;
}):
  | { readonly ok: true; readonly loss: number; readonly margin: number; readonly rewardChosen: number; readonly rewardRejected: number; readonly minLength: number; readonly chosenExcessTokens: number; readonly rejectedExcessTokens: number }
  | GateFailure<"INVALID_DPO_INPUT"> {
  const beta = input.beta ?? 0.1;
  const ldAlpha = input.ldAlpha ?? 0.1;
  const { chosenPolicyLogps: cp, chosenRefLogps: cr, rejectedPolicyLogps: rp, rejectedRefLogps: rr } = input;
  if (!Number.isFinite(beta) || beta <= 0 || !Number.isFinite(ldAlpha) || ldAlpha < 0 || ldAlpha > 1 || cp.length === 0 || rp.length === 0 || cp.length !== cr.length || rp.length !== rr.length || [...cp, ...cr, ...rp, ...rr].some((v) => !Number.isFinite(v))) {
    return fail("INVALID_DPO_INPUT", "DPO inputs must be finite, non-empty, equal-length log-prob arrays with beta > 0 and ldAlpha in [0, 1].");
  }
  const minLength = Math.min(cp.length, rp.length);
  const sumDelta = (pol: readonly number[], ref: readonly number[]) => pol.reduce((acc, p, idx) => acc + (idx < minLength ? 1 : ldAlpha) * (p - ref[idx]!), 0);
  const rewardChosen = beta * sumDelta(cp, cr);
  const rewardRejected = beta * sumDelta(rp, rr);
  const margin = rewardChosen - rewardRejected;
  const loss = margin >= 0 ? Math.log1p(Math.exp(-margin)) : -margin + Math.log1p(Math.exp(margin));
  return { ok: true, loss, margin, rewardChosen, rewardRejected, minLength, chosenExcessTokens: cp.length - minLength, rejectedExcessTokens: rp.length - minLength };
}

// ---- 4. Trainer Agent Skill Router, Dataset Validator, Apple Silicon bf16 & .litertlm (#3416) -

export type Gemma4StudioRecipeId = "dense-lora" | "moe-frozen-router-3d-lora" | "vision-soft-token-lora" | "audio-bf16-lora" | "base-cpt-packed" | "custom-chatml-sft" | "ld-dpo" | "grpo" | "reserved-slot-tokens";
const VARIANT_MIN_TRAIN_RAM_GB: Readonly<Record<Gemma4Variant, number>> = { e2b: 8, e4b: 12, "12b": 24, "26b-a4b": 36, "27b": 36 };

export function routeGemma4TrainerSkill(input: {
  readonly variant: Gemma4Variant; readonly isMoe?: boolean; readonly isInstruct?: boolean;
  readonly modalities: readonly ("text" | "vision" | "audio")[]; readonly appleSiliconRamGb: number;
  readonly objective: "sft" | "cpt" | "custom-chatml" | "dpo" | "grpo" | "unused-tokens"; readonly datasetModality?: "text" | "vision" | "audio";
}): { readonly ok: true; readonly recipe: Gemma4StudioRecipeId; readonly minRamGb: number } | GateFailure<"INSUFFICIENT_APPLE_SILICON_RAM" | "INCOMPATIBLE_CHECKPOINT_RECIPE"> {
  const modality = input.datasetModality ?? "text";
  const isMoe = input.isMoe ?? input.variant === "26b-a4b";
  const minRamGb = VARIANT_MIN_TRAIN_RAM_GB[input.variant] + (modality === "audio" ? 4 : 0);
  if (!Number.isFinite(input.appleSiliconRamGb) || input.appleSiliconRamGb < minRamGb) return fail("INSUFFICIENT_APPLE_SILICON_RAM", `Variant '${input.variant}' (${modality}) needs >= ${minRamGb} GB unified memory.`);
  if (input.objective === "cpt") return input.isInstruct ? fail("INCOMPATIBLE_CHECKPOINT_RECIPE", "CPT requires a base checkpoint.") : { ok: true, recipe: "base-cpt-packed", minRamGb };
  if (input.objective === "unused-tokens") return { ok: true, recipe: "reserved-slot-tokens", minRamGb };
  if (input.objective === "custom-chatml") return { ok: true, recipe: "custom-chatml-sft", minRamGb };
  if (input.objective === "dpo") return { ok: true, recipe: "ld-dpo", minRamGb };
  if (input.objective === "grpo") return { ok: true, recipe: "grpo", minRamGb };
  if (modality === "audio") return input.modalities.includes("audio") ? { ok: true, recipe: "audio-bf16-lora", minRamGb } : fail("INCOMPATIBLE_CHECKPOINT_RECIPE", "Checkpoint lacks audio stem.");
  if (modality === "vision") return input.modalities.includes("vision") ? { ok: true, recipe: "vision-soft-token-lora", minRamGb } : fail("INCOMPATIBLE_CHECKPOINT_RECIPE", "Checkpoint lacks vision tower.");
  return { ok: true, recipe: isMoe ? "moe-frozen-router-3d-lora" : "dense-lora", minRamGb };
}

export type DatasetFormatKind = "json" | "jsonl" | "csv" | "parquet";
const SUPPORTED_DATASET_FORMATS = new Set<DatasetFormatKind>(["json", "jsonl", "csv", "parquet"]);

export function validateGemma4DatasetTurns(input: {
  readonly format: string; readonly conversations: readonly (readonly { readonly role: string; readonly content: string }[])[];
  readonly formattedTurnStrings?: readonly string[];
}): { readonly ok: true; readonly format: DatasetFormatKind; readonly validatedRows: number } | GateFailure<"UNSUPPORTED_DATASET_FORMAT" | "INVALID_CHAT_TURN_ROLES" | "MALFORMED_GEMMA4_TURN_MARKERS"> {
  if (!SUPPORTED_DATASET_FORMATS.has(input.format as DatasetFormatKind)) return fail("UNSUPPORTED_DATASET_FORMAT", `Dataset format '${input.format}' must be json, jsonl, csv, or parquet.`);
  if (input.conversations.length === 0) return fail("INVALID_CHAT_TURN_ROLES", "Dataset contains zero conversations.");
  for (const conv of input.conversations) {
    const startIdx = conv[0]?.role === "system" ? 1 : 0;
    if (conv.length - startIdx < 2 || conv[startIdx]?.role !== "user") return fail("INVALID_CHAT_TURN_ROLES", "Conversation must start with optional system then user.");
    let prevRole = "system";
    for (let i = startIdx; i < conv.length; i++) {
      const turn = conv[i]!;
      if (!turn.content || turn.content.trim().length === 0) return fail("INVALID_CHAT_TURN_ROLES", "Turn content cannot be empty.");
      const norm = turn.role === "model" ? "assistant" : turn.role;
      if (norm !== "user" && norm !== "assistant" && norm !== "tool") return fail("INVALID_CHAT_TURN_ROLES", `Unsupported role '${turn.role}'.`);
      if ((norm === "user" && prevRole === "user") || (norm === "tool" && prevRole !== "assistant")) return fail("INVALID_CHAT_TURN_ROLES", "Invalid turn role transition.");
      prevRole = norm;
    }
    if (prevRole !== "assistant") return fail("INVALID_CHAT_TURN_ROLES", "Conversation must end on an assistant/model turn.");
  }
  for (const raw of input.formattedTurnStrings ?? []) {
    const opens = (raw.match(/<\|turn>/gu) ?? []).length;
    const closes = (raw.match(/<turn\|>/gu) ?? []).length;
    if (opens === 0 || opens !== closes) return fail("MALFORMED_GEMMA4_TURN_MARKERS", "Unbalanced <|turn>...<turn|> markers.");
  }
  return { ok: true, format: input.format as DatasetFormatKind, validatedRows: input.conversations.length };
}

export function selectAppleSiliconDistillationDtype(input: {
  readonly platform: string; readonly arch: string; readonly backend: "mlx" | "mps" | "cuda" | "cpu";
  readonly usesCudaIsBf16SupportedCheck?: boolean; readonly requestedDtype?: string;
}): { readonly ok: true; readonly dtype: "bfloat16"; readonly backend: "mlx" | "mps" } | GateFailure<"CUDA_BF16_FALLBACK_FORBIDDEN" | "UNSUPPORTED_APPLE_SILICON_BACKEND"> {
  if (input.platform !== "darwin" || input.arch !== "arm64" || (input.backend !== "mlx" && input.backend !== "mps")) return fail("UNSUPPORTED_APPLE_SILICON_BACKEND", "Apple Silicon distillation requires darwin/arm64 with mlx or mps.");
  if (input.usesCudaIsBf16SupportedCheck === true) return fail("CUDA_BF16_FALLBACK_FORBIDDEN", "torch.cuda.is_bf16_supported() silently falls back to fp16 on macOS; use MLX/MPS bfloat16.");
  if (input.requestedDtype !== undefined && input.requestedDtype !== "bfloat16" && input.requestedDtype !== "bf16") return fail("CUDA_BF16_FALLBACK_FORBIDDEN", `Dtype '${input.requestedDtype}' is forbidden on Apple Silicon; bfloat16 is required.`);
  return { ok: true, dtype: "bfloat16", backend: input.backend };
}

export function planGemma4LitertLmExport(input: {
  readonly modelName: string; readonly variant: Gemma4Variant; readonly hasPerLayerEmbeddings?: boolean;
  readonly quantization: "int4" | "int8"; readonly externalizeEmbedder?: boolean;
}):
  | { readonly ok: true; readonly bundleFile: string; readonly externalizedEmbedderFile: string | null; readonly externalizeEmbedder: boolean; readonly cliArgs: readonly string[] }
  | GateFailure<"PLE_EXTERNALIZE_EMBEDDER_REQUIRED" | "INVALID_EXPORT_MODEL_NAME"> {
  const cleanName = input.modelName.trim();
  if (!cleanName || /[/\\]/u.test(cleanName)) return fail("INVALID_EXPORT_MODEL_NAME", "modelName must be a clean basename.");
  const hasPle = isPleVariant(input.variant, input.hasPerLayerEmbeddings);
  const externalize = input.externalizeEmbedder ?? hasPle;
  if (hasPle && !externalize) return fail("PLE_EXTERNALIZE_EMBEDDER_REQUIRED", `Variant '${input.variant}' requires --externalize_embedder for .litertlm export.`);
  const bundleFile = `${cleanName}-${input.quantization}.litertlm`;
  const externalizedEmbedderFile = externalize ? `${cleanName}.ple_embedder.bin` : null;
  const cliArgs = [`--output_file=${bundleFile}`, `--quantization=${input.quantization}`, ...(externalize ? ["--externalize_embedder", `--embedder_output_file=${externalizedEmbedderFile}`] : [])];
  return { ok: true, bundleFile, externalizedEmbedderFile, externalizeEmbedder: externalize, cliArgs };
}
