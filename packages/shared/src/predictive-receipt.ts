/**
 * Per-decision receipts for predictive routing (row 1595,
 * specs/predictive-router-and-harness-rows1594-1596.md): features used, candidates considered
 * with masks and scores, the winner, estimates and, when the caller supplies them, actual
 * latency, cost and outcome. Ids and numbers only — no prompt or answer text.
 */
import { z } from "zod";
import type { AdaptiveModelRef } from "./adaptive-routing.js";
import {
  bindRegistryToCandidates,
  buildCapabilityRegistry,
  classifyPredictiveRequest,
  PREDICTIVE_COMPLEXITIES,
  PREDICTIVE_STRATEGIES,
  PREDICTIVE_TASK_CLASSES,
  predictRoute,
  type PredictiveOutcomeHistory,
  type PredictiveRouteDecision,
  type PredictiveRoutingSetting,
} from "./predictive-routing.js";

const modelRefSchema = z
  .object({
    providerId: z.string().trim().min(1).max(200),
    modelId: z.string().trim().min(1).max(400),
  })
  .strict();

// ── Receipts ──

export const predictiveDecisionReceiptSchema = z
  .object({
    at: z.number().int().nonnegative(),
    taskClass: z.enum(PREDICTIVE_TASK_CLASSES),
    complexity: z.enum(PREDICTIVE_COMPLEXITIES),
    strategy: z.enum(PREDICTIVE_STRATEGIES),
    localOnly: z.boolean(),
    signals: z.array(z.string().max(200)).max(16),
    candidates: z
      .array(
        z
          .object({
            model: modelRefSchema,
            score: z.number(),
            masked: z
              .enum([
                "unavailable",
                "not-qualified",
                "cloud-blocked",
                "modality",
                "tools",
                "context",
                "cost-budget",
                "latency-budget",
              ])
              .optional(),
            estimatedCostUsd: z.number().nonnegative().optional(),
            /** Why this candidate scored as it did (row 1595 outcome-history explainability). */
            reasons: z.array(z.string().max(200)).max(8).optional(),
          })
          .strict(),
      )
      .max(32),
    chosenModel: modelRefSchema,
    applied: z.boolean(),
    reason: z.string().max(300).optional(),
    actual: z
      .object({
        latencyMs: z.number().nonnegative().optional(),
        costUsd: z.number().nonnegative().optional(),
        outcome: z.enum(["ok", "failed"]).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PredictiveDecisionReceipt = z.infer<typeof predictiveDecisionReceiptSchema>;

// ── Live first-turn resolution (row 1595) ──

export interface PredictiveFirstTurnResolution {
  /** The model the first turn runs on: the router's valid pick, or the task's own model. */
  model: AdaptiveModelRef;
  /** True only when the setting was on, no manual pick applied, and a valid pick was chosen. */
  routed: boolean;
  /** The receipt to persist; present whenever the setting was on and the router was consulted. */
  receipt?: PredictiveDecisionReceipt;
}

/**
 * The one live decision (specs/predictive-router-and-harness-rows1594-1596.md, "Live wiring"):
 * off keeps the task's model and writes nothing; a manual pick always wins; an empty or
 * unqualified registry falls back to the task's model. Pure: the caller owns applying and storing.
 */
export function resolvePredictiveFirstTurn(input: {
  setting: PredictiveRoutingSetting | null | undefined;
  prompt: string;
  attachmentCount?: number;
  imageCount?: number;
  pdfCount?: number;
  /** Models of the user's configured, enabled providers; the router chooses from nothing else. */
  candidates: readonly AdaptiveModelRef[];
  /** The task's own model: kept when off, manual, or nothing valid remains. */
  manualModel: AdaptiveModelRef;
  /** The submission explicitly picked a model, or a stored lead turn binds this turn. */
  manualOverride?: boolean;
  /** Persisted outcome history (row 1595); absent leaves ranking exactly as before. */
  history?: PredictiveOutcomeHistory;
  at: number;
}): PredictiveFirstTurnResolution {
  const setting = input.setting;
  if (!setting?.enabled) return { model: input.manualModel, routed: false };
  const features = classifyPredictiveRequest({
    prompt: input.prompt,
    ...(input.attachmentCount !== undefined ? { attachmentCount: input.attachmentCount } : {}),
    ...(input.imageCount !== undefined ? { imageCount: input.imageCount } : {}),
    ...(input.pdfCount !== undefined ? { pdfCount: input.pdfCount } : {}),
    ...(setting.localOnly !== undefined ? { localOnly: setting.localOnly } : {}),
  });
  const decision = predictRoute({
    features,
    candidates: input.candidates,
    registry: buildCapabilityRegistry(
      bindRegistryToCandidates(setting.registry ?? [], [...input.candidates, input.manualModel]),
    ),
    strategy: input.manualOverride ? "manual" : (setting.strategy ?? "balanced"),
    manualModel: input.manualModel,
    ...(input.history ? { history: input.history } : {}),
    ...(setting.historyWeight !== undefined ? { historyWeight: setting.historyWeight } : {}),
    ...(setting.minHistorySamples !== undefined
      ? { minHistorySamples: setting.minHistorySamples }
      : {}),
    ...(setting.explorationBound !== undefined
      ? { explorationBound: setting.explorationBound }
      : {}),
    // `enabled: true` is the user's explicit promotion; without it this point is never reached.
    arm: "route",
    promotionConfirmed: true,
  });
  const routed =
    decision.applied &&
    (decision.chosenModel.providerId !== input.manualModel.providerId ||
      decision.chosenModel.modelId !== input.manualModel.modelId);
  return {
    model: decision.applied ? decision.chosenModel : input.manualModel,
    routed,
    receipt: predictiveReceipt(decision, input.at),
  };
}

/** Builds the stored receipt of a decision. Ids and numbers only; no prompt or answer text. */
export function predictiveReceipt(
  decision: PredictiveRouteDecision,
  at: number,
  actual?: PredictiveDecisionReceipt["actual"],
): PredictiveDecisionReceipt {
  return predictiveDecisionReceiptSchema.parse({
    at,
    taskClass: decision.features.taskClass,
    complexity: decision.features.complexity,
    strategy: decision.strategy,
    localOnly: decision.features.localOnly,
    signals: decision.features.signals,
    candidates: decision.ranking.map((entry) => ({
      model: entry.model,
      score: entry.score,
      ...(entry.masked ? { masked: entry.masked } : {}),
      ...(entry.estimatedCostUsd !== undefined ? { estimatedCostUsd: entry.estimatedCostUsd } : {}),
      ...(entry.reasons.length > 0 ? { reasons: entry.reasons } : {}),
    })),
    chosenModel: decision.chosenModel,
    applied: decision.applied,
    ...(decision.reason ? { reason: decision.reason } : {}),
    ...(actual ? { actual } : {}),
  });
}
