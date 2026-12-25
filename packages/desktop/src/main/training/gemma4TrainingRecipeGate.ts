// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Main training-runner & preflight gate for Gemma 4 Studio & gemma-skills recipes (rows #3414,
 * #3415; specs/council-cpu-training-residency-gates.md). Reads optional checkpoint `tokenizer.json`
 * asynchronously to resolve real `<unused*>` slot IDs and delegates every invariant to the single
 * pure rule owner `@orvlet/shared/train-and-export/gemma4-studio-recipes`.
 */
import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  compileGemma4TrainingPlan,
  detectGemma4VariantFromModelId,
  type CompiledGemma4WorkerRecipe,
  type Gemma4RecipeConfig,
  type TrainingHyperparameters,
} from "@orvlet/shared/train-and-export";
import {
  computeLengthDesensitizedDpoLoss,
  resolveUnusedSlotTokenIds,
  validateAndCollateGemma4AudioLora,
  validateAndCollateGemma4VisionLora,
  type Gemma4AudioLoraInput,
  type Gemma4AudioLoraResult,
  type Gemma4VisionLoraInput,
  type Gemma4VisionLoraResult,
} from "@orvlet/shared/train-and-export/gemma4-studio-recipes";

const MAX_TOKENIZER_JSON_BYTES = 64 * 1024 * 1024;

export interface ResolvedGemma4WorkerConfig {
  readonly workerRecipe?: CompiledGemma4WorkerRecipe;
  readonly dpoLdAlpha?: number;
}

export type Gemma4RunnerGateResult =
  | { readonly ok: true; readonly config: ResolvedGemma4WorkerConfig }
  | { readonly ok: false; readonly code: string; readonly reason: string };

async function readCheckpointUnusedSlotMap(modelPath: string): Promise<Map<number, number> | undefined> {
  const tokenizerPath = join(modelPath, "tokenizer.json");
  try {
    const info = await stat(tokenizerPath);
    if (!info.isFile() || info.size > MAX_TOKENIZER_JSON_BYTES) return undefined;
    const raw = JSON.parse(await readFile(tokenizerPath, "utf8")) as {
      model?: { vocab?: Record<string, number> };
      added_tokens?: readonly { id?: number; content?: string }[];
    };
    const vocab: Record<string, number> = {};
    if (raw.model?.vocab && typeof raw.model.vocab === "object") {
      Object.assign(vocab, raw.model.vocab);
    }
    if (Array.isArray(raw.added_tokens)) {
      for (const entry of raw.added_tokens) {
        if (typeof entry?.content === "string" && typeof entry.id === "number" && Number.isInteger(entry.id)) {
          vocab[entry.content] = entry.id;
        }
      }
    }
    const map = resolveUnusedSlotTokenIds(vocab);
    return map.size > 0 ? map : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves and validates Gemma 4 Studio recipes and `ld_alpha` DPO settings before a worker starts.
 * Non-Gemma jobs without `gemma4Recipe` or `dpoLdAlpha` pass through unchanged.
 */
export async function resolveGemma4WorkerRecipe(input: {
  readonly modelPath: string;
  readonly baseModel?: string;
  readonly hyperparameters: TrainingHyperparameters;
}): Promise<Gemma4RunnerGateResult> {
  const hp = input.hyperparameters;
  const modelId = input.baseModel || basename(input.modelPath);
  const detected = detectGemma4VariantFromModelId(modelId);

  let effectiveConfig: Gemma4RecipeConfig | undefined = hp.gemma4Recipe;
  if (!effectiveConfig && detected) {
    const recipe = hp.pretrain
      ? "base-cpt-packed"
      : hp.method === "dpo" && hp.dpoLdAlpha !== undefined
        ? "ld-dpo"
        : hp.method === "grpo"
          ? "grpo"
          : detected.isMoe
            ? "moe-frozen-router-3d-lora"
            : "dense-lora";
    effectiveConfig = {
      variant: detected.variant,
      recipe,
      isMoe: detected.isMoe,
      hasPerLayerEmbeddings: detected.hasPerLayerEmbeddings,
      freezeRouter: true,
      ...(detected.hasPerLayerEmbeddings ? { freezePerLayerEmbeddings: true } : {}),
      ...(hp.pretrain
        ? {
            cpt: {
              replayRatio: Math.max(0.05, Math.min(0.1, hp.pretrain.replayShare || 0.08)),
              eosTokenId: 1,
              padTokenId: 0,
            },
          }
        : {}),
      ...(hp.dpoLdAlpha !== undefined ? { ldAlpha: hp.dpoLdAlpha } : {}),
    };
  }

  if (effectiveConfig) {
    const needsSlots = effectiveConfig.recipe === "reserved-slot-tokens" || effectiveConfig.reservedSlots !== undefined;
    const unusedSlotTokenIds = needsSlots ? await readCheckpointUnusedSlotMap(input.modelPath) : undefined;
    const compiled = compileGemma4TrainingPlan({
      config: effectiveConfig,
      baseModelId: modelId,
      learningRate: hp.learningRate,
      dpoBeta: hp.dpoBeta,
      ...(hp.dpoLdAlpha !== undefined ? { dpoLdAlpha: hp.dpoLdAlpha } : {}),
      ...(unusedSlotTokenIds ? { unusedSlotTokenIds } : {}),
    });
    if (!compiled.ok) return compiled;
    const dpoLdAlpha = compiled.workerRecipe.dpo?.ldAlpha ?? hp.dpoLdAlpha;
    return {
      ok: true,
      config: {
        workerRecipe: compiled.workerRecipe,
        ...(dpoLdAlpha !== undefined ? { dpoLdAlpha } : {}),
      },
    };
  }

  if (hp.method === "dpo" && hp.dpoLdAlpha !== undefined) {
    const probe = computeLengthDesensitizedDpoLoss({
      chosenPolicyLogps: [-0.4, -0.5, -0.6],
      chosenRefLogps: [-0.5, -0.5, -0.5],
      rejectedPolicyLogps: [-0.7, -0.8],
      rejectedRefLogps: [-0.5, -0.5],
      beta: hp.dpoBeta,
      ldAlpha: hp.dpoLdAlpha,
    });
    if (!probe.ok) return probe;
    return { ok: true, config: { dpoLdAlpha: hp.dpoLdAlpha } };
  }

  return { ok: true, config: {} };
}

/** Fail-closed Gemma 4 Vision LoRA soft-token budget & frozen vision tower gate (#3414). */
export function admitGemma4VisionLoraGate(input: Gemma4VisionLoraInput): Gemma4VisionLoraResult {
  return validateAndCollateGemma4VisionLora(input);
}

/** Fail-closed Gemma 4 Audio LoRA bf16, 16 kHz mono, <=30 s chunking & stem gate (#3414). */
export function admitGemma4AudioLoraGate(input: Gemma4AudioLoraInput): Gemma4AudioLoraResult {
  return validateAndCollateGemma4AudioLora(input);
}
