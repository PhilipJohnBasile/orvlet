/**
 * Predictive model routing (rows 1594/1595,
 * specs/predictive-router-and-harness-rows1594-1596.md): local request classification, the
 * qualified-revision capability registry, hard-constraint masking, cost/latency/quality scoring,
 * a majority/evaluator consensus rule and per-decision receipts. Pure: no I/O, clock or
 * randomness. The task runtime owns every request; this module only computes.
 */
import { z } from "zod";
import {
  adaptiveModelKey,
  sameAdaptiveModel,
  type AdaptiveModelRef,
  type AdaptiveModelStats,
} from "./adaptive-routing.js";
import { computeUsageCostUsd } from "./model-cost.js";
import { modelPriceDataSchema, type ModelPriceData } from "./model-config.js";
import { catalogBindingsSchema } from "./predictive-registry-binding.js";
import { PREDICTIVE_HISTORY_DEFAULT_MIN_SAMPLES, PREDICTIVE_HISTORY_DEFAULT_WEIGHT, predictiveHistoryFor, predictiveHistoryMeanLatencyMs, type PredictiveOutcomeHistory } from "./predictive-history.js";

export { PREDICTIVE_HISTORY_DEFAULT_MIN_SAMPLES, PREDICTIVE_HISTORY_DEFAULT_WEIGHT, PREDICTIVE_OUTCOME_HISTORY_MAX_ENTRIES, emptyPredictiveOutcomeHistory, predictiveHistoryFor, predictiveHistoryMeanLatencyMs, predictiveOutcomeHistoryEntrySchema, predictiveOutcomeHistorySchema, recordPredictiveOutcome, type PredictiveOutcomeHistory, type PredictiveOutcomeHistoryEntry, type PredictiveOutcomeRecord } from "./predictive-history.js";

export const PREDICTIVE_TASK_CLASSES = [
  "coding",
  "reasoning",
  "writing",
  "vision",
  "tools",
  "long-context",
  "general",
] as const;
export type PredictiveTaskClass = (typeof PREDICTIVE_TASK_CLASSES)[number];
export const PREDICTIVE_COMPLEXITIES = ["low", "medium", "high", "extreme"] as const;
export type PredictiveComplexity = (typeof PREDICTIVE_COMPLEXITIES)[number];
export const PREDICTIVE_STRATEGIES = [
  "cost_saving",
  "balanced",
  "max_intelligence",
  "manual",
] as const;
export type PredictiveStrategy = (typeof PREDICTIVE_STRATEGIES)[number];
export const PREDICTIVE_MODALITIES = ["text", "image", "video", "audio", "pdf"] as const;
export type PredictiveModality = (typeof PREDICTIVE_MODALITIES)[number];

const modelRefSchema = z
  .object({
    providerId: z.string().trim().min(1).max(200),
    modelId: z.string().trim().min(1).max(400),
  })
  .strict();

// ── Capability registry (exact qualified revisions only) ──

export const capabilityRegistryEntrySchema = z
  .object({
    model: modelRefSchema,
    /** The exact provider/model revision that was qualified. */
    revision: z.string().trim().min(1).max(200),
    /** Primary provider/model-card source for this revision. */
    source: z
      .string()
      .max(2048)
      .url()
      .refine((value) => value.startsWith("https://"), "Use an https:// address"),
    qualifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "Use a date such as 2026-10-19"),
    location: z.enum(["local", "cloud"]),
    contextWindow: z.number().int().positive(),
    modalities: z.array(z.enum(PREDICTIVE_MODALITIES)).min(1).max(PREDICTIVE_MODALITIES.length),
    supportsTools: z.boolean(),
    /** The user's own price; absent means no price is known. */
    price: modelPriceDataSchema.optional(),
    /** Measured on this machine/provider at the qualified revision; absent means unmeasured. */
    measured: z
      .object({
        ttftMs: z.number().positive().optional(),
        outputTokensPerSecond: z.number().positive().optional(),
      })
      .strict()
      .optional(),
    /** Task success (0–1) on Orvlet's own versioned eval sets; absent classes are unmeasured. */
    quality: z.partialRecord(z.enum(PREDICTIVE_TASK_CLASSES), z.number().min(0).max(1)).optional(),
    available: z.boolean().default(true),
    /**
     * Catalog forms that serve exactly this measured artifact (derived by the qualification gate,
     * never configured): a live candidate binds when its model id matches and its provider id is
     * the family or the family plus a numeric suffix. See `bindRegistryToCandidates`.
     */
    catalogBindings: catalogBindingsSchema.optional(),
  })
  .strict();
export type CapabilityRegistryEntry = z.infer<typeof capabilityRegistryEntrySchema>;

export { bindRegistryToCandidates } from "./predictive-registry-binding.js";

/** Registry entries by model key; a later entry for the same model replaces an earlier one. */
export function buildCapabilityRegistry(
  entries: readonly CapabilityRegistryEntry[],
): ReadonlyMap<string, CapabilityRegistryEntry> {
  const registry = new Map<string, CapabilityRegistryEntry>();
  for (const entry of entries) registry.set(adaptiveModelKey(entry.model), entry);
  return registry;
}

// ── Request classification (local, deterministic) ──

export interface PredictiveRequestFeatures {
  taskClass: PredictiveTaskClass;
  complexity: PredictiveComplexity;
  requiresTools: boolean;
  modalities: PredictiveModality[];
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  localOnly: boolean;
  maxCostUsd?: number;
  maxTtftMs?: number;
  /** Signals that decided the classification, for the receipt. */
  signals: string[];
}

const CODING_TERMS =
  /\b(refactor|debug|implement|fix|compile|test|function|class|typescript|python|swift|bug|error|stack trace)\b/iu;
const REASONING_TERMS =
  /\b(prove|derive|architecture|concurrency|race condition|protocol|trade-?off|design|plan)\b/iu;
const WRITING_TERMS = /\b(write|draft|rewrite|summari[sz]e|essay|letter|email|translate)\b/iu;
const TOOL_TERMS = /\b(run|execute|search|fetch|browse|install|deploy|terminal|shell|command)\b/iu;
const COMPLEX_TERMS =
  /\b(refactor|architecture|migrate|redesign|multi-file|concurrency|race condition|protocol|isolate)\b/iu;

/** Roughly 4 characters per token; an estimate for budgeting, never a measured count. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function classifyPredictiveRequest(input: {
  prompt: string;
  attachmentCount?: number;
  imageCount?: number;
  pdfCount?: number;
  historyTokens?: number;
  localOnly?: boolean;
  maxCostUsd?: number;
  maxTtftMs?: number;
}): PredictiveRequestFeatures {
  const prompt = input.prompt;
  const signals: string[] = [];
  const modalities: PredictiveModality[] = ["text"];
  if ((input.imageCount ?? 0) > 0) {
    modalities.push("image");
    signals.push("image attachment");
  }
  if ((input.pdfCount ?? 0) > 0) {
    modalities.push("pdf");
    signals.push("pdf attachment");
  }
  const hasCodeFence = /```/u.test(prompt);
  if (hasCodeFence) signals.push("code fence");
  let taskClass: PredictiveTaskClass = "general";
  if (modalities.includes("image")) taskClass = "vision";
  else if (hasCodeFence || CODING_TERMS.test(prompt)) taskClass = "coding";
  else if (REASONING_TERMS.test(prompt)) taskClass = "reasoning";
  else if (WRITING_TERMS.test(prompt)) taskClass = "writing";
  else if (TOOL_TERMS.test(prompt)) taskClass = "tools";
  signals.push(`task class: ${taskClass}`);
  const estimatedInputTokens = estimateTokens(prompt) + (input.historyTokens ?? 0);
  if (estimatedInputTokens > 32_768 && taskClass === "general") {
    taskClass = "long-context";
    signals.push("long context");
  }
  const attachments = input.attachmentCount ?? 0;
  let complexity: PredictiveComplexity = "low";
  if (COMPLEX_TERMS.test(prompt) || attachments >= 4 || estimatedInputTokens > 16_384)
    complexity = "high";
  else if (attachments > 0 || estimatedInputTokens > 2_048 || prompt.length > 500)
    complexity = "medium";
  if (complexity === "high" && attachments >= 8) complexity = "extreme";
  signals.push(`complexity: ${complexity}`);
  return {
    taskClass,
    complexity,
    requiresTools: taskClass === "tools" || taskClass === "coding" || TOOL_TERMS.test(prompt),
    modalities,
    estimatedInputTokens,
    estimatedOutputTokens: complexity === "low" ? 512 : complexity === "medium" ? 1_024 : 2_048,
    localOnly: input.localOnly === true,
    ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
    ...(input.maxTtftMs !== undefined ? { maxTtftMs: input.maxTtftMs } : {}),
    signals,
  };
}

// ── Predictive ranking ──

export type PredictiveMaskReason =
  | "unavailable"
  | "not-qualified"
  | "cloud-blocked"
  | "modality"
  | "tools"
  | "context"
  | "cost-budget"
  | "latency-budget";

export interface PredictiveRankedCandidate {
  model: AdaptiveModelRef;
  score: number;
  masked?: PredictiveMaskReason;
  estimatedCostUsd?: number;
  reasons: string[];
}

export interface PredictiveRouteDecision {
  features: PredictiveRequestFeatures;
  strategy: PredictiveStrategy;
  ranking: PredictiveRankedCandidate[];
  /** The would-have-chosen (shadow) or chosen model. */
  chosenModel: AdaptiveModelRef;
  /** False in shadow mode and whenever no promotion allows applying the choice. */
  applied: boolean;
  /** Set when the choice is the fallback because nothing valid remained. */
  reason?: string;
}

const STRATEGY_WEIGHTS: Record<
  Exclude<PredictiveStrategy, "manual">,
  { quality: number; latency: number; cost: number; reliability: number }
> = {
  cost_saving: { quality: 1, latency: 2, cost: 3, reliability: 1 },
  balanced: { quality: 2, latency: 1, cost: 1, reliability: 1 },
  max_intelligence: { quality: 4, latency: 0.25, cost: 0.25, reliability: 1 },
};

/**
 * Quality beyond what the complexity needs earns no extra credit outside `max_intelligence`:
 * simple work goes to the fastest sufficient model (specs/task-based-model-router.md).
 */
const SUFFICIENCY_CAP: Record<PredictiveComplexity, number> = {
  low: 0.6,
  medium: 0.75,
  high: 0.9,
  extreme: 1,
};

function round(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function maskFor(
  entry: CapabilityRegistryEntry | undefined,
  features: PredictiveRequestFeatures,
  estimatedCostUsd: number | undefined,
): PredictiveMaskReason | undefined {
  if (!entry) return "not-qualified";
  if (!entry.available) return "unavailable";
  if (features.localOnly && entry.location === "cloud") return "cloud-blocked";
  if (features.modalities.some((modality) => !entry.modalities.includes(modality)))
    return "modality";
  if (features.requiresTools && !entry.supportsTools) return "tools";
  if (entry.contextWindow < features.estimatedInputTokens + features.estimatedOutputTokens)
    return "context";
  if (
    features.maxCostUsd !== undefined &&
    (estimatedCostUsd === undefined || estimatedCostUsd > features.maxCostUsd)
  )
    return "cost-budget";
  if (
    features.maxTtftMs !== undefined &&
    (entry.measured?.ttftMs === undefined || entry.measured.ttftMs > features.maxTtftMs)
  ) {
    return "latency-budget";
  }
  return undefined;
}

export function predictRoute(input: {
  features: PredictiveRequestFeatures;
  /** Admitted models only; the router never invents a candidate. */
  candidates: readonly AdaptiveModelRef[];
  registry: ReadonlyMap<string, CapabilityRegistryEntry>;
  strategy: PredictiveStrategy;
  /** The user's own model: wins under `manual`, and the fallback when nothing is valid. */
  manualModel: AdaptiveModelRef;
  /** Verified local outcome history per model key (row 1545 statistics shape). */
  stats?: Readonly<Record<string, AdaptiveModelStats>>;
  /**
   * Persisted outcome history per exact qualified revision (row 1595). When supplied, a candidate
   * whose registry revision matches a history entry is scored from that entry instead of `stats`.
   */
  history?: PredictiveOutcomeHistory;
  /** Scales the history reliability term, 0–2 (default 1; 0 makes history neutral for ranking). */
  historyWeight?: number;
  /** Sample floor for full-strength history and observed-latency use, 1–20 (default 3). */
  minHistorySamples?: number;
  /** Deterministic bounded bonus for under-sampled qualified candidates, 0–0.5 (default 0). */
  explorationBound?: number;
  arm?: "shadow" | "route" | "full";
  promotionConfirmed?: boolean;
}): PredictiveRouteDecision {
  const { features } = input;
  const applied =
    (input.arm === "route" || input.arm === "full") && input.promotionConfirmed === true;
  if (input.strategy === "manual") {
    return {
      features,
      strategy: "manual",
      ranking: [],
      chosenModel: input.manualModel,
      applied: true,
      reason: "Manual choice",
    };
  }
  const weights = STRATEGY_WEIGHTS[input.strategy];
  const scored = input.candidates.map((model, order) => {
    const key = adaptiveModelKey(model);
    const entry = input.registry.get(key);
    const estimatedCostUsd = entry
      ? computeUsageCostUsd(
          {
            inputTokens: features.estimatedInputTokens,
            outputTokens: features.estimatedOutputTokens,
          },
          entry.price as ModelPriceData | undefined,
        )
      : undefined;
    const masked = maskFor(entry, features, estimatedCostUsd);
    const reasons: string[] = [];
    let score = 0;
    const historyEntry = entry ? predictiveHistoryFor(input.history, model, entry.revision) : undefined;
    const historySamples = historyEntry ? historyEntry.ok + historyEntry.failed : 0;
    const minSamples = Math.min(
      20,
      Math.max(1, Math.floor(input.minHistorySamples ?? PREDICTIVE_HISTORY_DEFAULT_MIN_SAMPLES)),
    );
    if (entry) {
      const quality = entry.quality?.[features.taskClass];
      if (quality !== undefined) {
        const effective =
          input.strategy === "max_intelligence"
            ? quality
            : Math.min(quality, SUFFICIENCY_CAP[features.complexity]);
        score += weights.quality * (2 * effective - 1);
        reasons.push(`${features.taskClass} quality ${quality}`);
      } else {
        reasons.push(`${features.taskClass} quality unmeasured`);
      }
      const observedLatencyMs =
        historyEntry && historySamples >= minSamples
          ? predictiveHistoryMeanLatencyMs(historyEntry)
          : undefined;
      const ttft = observedLatencyMs ?? entry.measured?.ttftMs;
      if (ttft !== undefined) {
        score -= weights.latency * Math.min(1, ttft / 5_000);
        reasons.push(
          observedLatencyMs !== undefined
            ? `history mean latency ${observedLatencyMs}ms (${historySamples} samples)`
            : `measured ttft ${ttft}ms`,
        );
      } else {
        reasons.push("latency unmeasured");
      }
      if (estimatedCostUsd !== undefined) {
        // Saturates at $0.10 estimated per request, so priced cloud calls are never "free".
        score -= weights.cost * Math.min(1, estimatedCostUsd / 0.1);
        reasons.push(`estimated cost $${estimatedCostUsd.toFixed(4)}`);
      } else if (entry.location === "local") {
        reasons.push("local, no per-token price");
      } else {
        reasons.push("cost unpriced");
      }
      if (historyEntry && historySamples > 0) {
        const historyWeight = Math.min(
          2,
          Math.max(0, input.historyWeight ?? PREDICTIVE_HISTORY_DEFAULT_WEIGHT),
        );
        const shrink = Math.min(1, historySamples / minSamples);
        const smoothed = (2 * (historyEntry.ok + 1)) / (historySamples + 2) - 1;
        score += weights.reliability * historyWeight * shrink * smoothed;
        reasons.push(
          `history ${historyEntry.ok} ok / ${historyEntry.failed} failed at ${entry.revision}` +
            (shrink < 1 ? ` (shrunk x${round(shrink)}, below ${minSamples} samples)` : ""),
        );
      } else {
        const stats = input.stats?.[key];
        if (stats && stats.ok + stats.failed > 0) {
          score += weights.reliability * ((2 * (stats.ok + 1)) / (stats.ok + stats.failed + 2) - 1);
          reasons.push(`${stats.ok} ok / ${stats.failed} failed`);
        }
      }
      const explorationBound = Math.min(0.5, Math.max(0, input.explorationBound ?? 0));
      if (!masked && explorationBound > 0 && historySamples < minSamples) {
        const bonus = explorationBound * (1 - historySamples / minSamples);
        score += bonus;
        reasons.push(`exploration +${round(bonus)} (${historySamples}/${minSamples} samples)`);
      }
    }
    if (masked) reasons.push(`masked: ${masked}`);
    return { model, order, score: round(score), masked, estimatedCostUsd, reasons };
  });
  scored.sort((left, right) => {
    const maskDelta = (left.masked ? 1 : 0) - (right.masked ? 1 : 0);
    if (maskDelta !== 0) return maskDelta;
    if (right.score !== left.score) return right.score - left.score;
    const manualDelta =
      (sameAdaptiveModel(left.model, input.manualModel) ? 0 : 1) -
      (sameAdaptiveModel(right.model, input.manualModel) ? 0 : 1);
    if (manualDelta !== 0) return manualDelta;
    return left.order - right.order;
  });
  const ranking: PredictiveRankedCandidate[] = scored.map((entry) => ({
    model: entry.model,
    score: entry.score,
    ...(entry.masked ? { masked: entry.masked } : {}),
    ...(entry.estimatedCostUsd !== undefined ? { estimatedCostUsd: entry.estimatedCostUsd } : {}),
    reasons: entry.reasons,
  }));
  const best = scored.find((entry) => !entry.masked);
  return {
    features,
    strategy: input.strategy,
    ranking,
    chosenModel: best ? best.model : input.manualModel,
    applied: best ? applied : false,
    ...(best
      ? {}
      : { reason: "No admitted candidate passes the hard constraints; the manual model applies." }),
  };
}

// ── Live wiring setting (row 1595) ──

export const PREDICTIVE_ROUTING_MAX_REGISTRY_ENTRIES = 64;
export const PREDICTIVE_ROUTING_SESSION_ENTRY = "runtime/predictive_routing";

/**
 * The explicit user setting that may turn the decision layer live. Absent, or `enabled: false`, is
 * off: no live task is routed and no receipt is written. `enabled: true` is the confirmed promotion
 * `predictRoute` requires before a decision may apply.
 */
export const predictiveRoutingSettingSchema = z
  .object({
    enabled: z.boolean(),
    strategy: z.enum(PREDICTIVE_STRATEGIES).default("balanced"),
    localOnly: z.boolean().optional(),
    /** Outcome-history policy (row 1595); absent fields use the documented defaults. */
    historyWeight: z.number().min(0).max(2).optional(),
    minHistorySamples: z.number().int().min(1).max(20).optional(),
    explorationBound: z.number().min(0).max(0.5).optional(),
    /** Qualified revisions only (row 1594); absent or empty masks every candidate. */
    registry: z
      .array(capabilityRegistryEntrySchema)
      .max(PREDICTIVE_ROUTING_MAX_REGISTRY_ENTRIES)
      .optional(),
  })
  .strict();
export type PredictiveRoutingSetting = z.infer<typeof predictiveRoutingSettingSchema>;

/** Per-model bonus in [-1, 1] for `rankAdaptiveRoute`, normalized from a predictive ranking. */
export function predictiveBonusForAdaptive(
  decision: PredictiveRouteDecision,
): Record<string, number> {
  const valid = decision.ranking.filter((entry) => !entry.masked);
  if (valid.length === 0) return {};
  const scores = valid.map((entry) => entry.score);
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  const bonus: Record<string, number> = {};
  for (const entry of valid) {
    bonus[adaptiveModelKey(entry.model)] =
      max === min ? 0 : round(((entry.score - min) / (max - min)) * 2 - 1);
  }
  return bonus;
}
