/**
 * Shadow-first bounded adaptive model routing (specs/shadow-adaptive-routing-row1545.md): the
 * setting, the decision record, the validity mask and the advisory ranking policy. The task's agent
 * runtime owns every decision; this module only computes.
 *
 * This module is pure: no file system, network, clock or randomness.
 */
import { z } from "zod";

export const ADAPTIVE_ROUTING_ARMS = ["shadow", "route", "full"] as const;
export type AdaptiveRoutingArm = (typeof ADAPTIVE_ROUTING_ARMS)[number];
export const ADAPTIVE_ROUTING_DEFAULT_MAX_SWITCHES = 2;
export const ADAPTIVE_ROUTING_MAX_SWITCHES = 4;
export const ADAPTIVE_ROUTING_MAX_RECORDS = 200;
export const ADAPTIVE_ROUTING_MAX_RANKING = 6;
export const ADAPTIVE_ROUTING_SESSION_ENTRY = "runtime/adaptive_routing";

const modelRefSchema = z
  .object({
    providerId: z.string().trim().min(1).max(200),
    modelId: z.string().trim().min(1).max(400),
  })
  .strict();
export type AdaptiveModelRef = z.infer<typeof modelRefSchema>;

export const adaptiveRoutingSettingSchema = z
  .object({
    arm: z.enum(ADAPTIVE_ROUTING_ARMS),
    maxSwitchesPerTurn: z
      .number()
      .int()
      .min(1)
      .max(ADAPTIVE_ROUTING_MAX_SWITCHES)
      .default(ADAPTIVE_ROUTING_DEFAULT_MAX_SWITCHES),
    promotion: z
      .object({
        confirmed: z.literal(true),
        at: z.number().int().nonnegative(),
        note: z.string().trim().max(300).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type AdaptiveRoutingSetting = z.infer<typeof adaptiveRoutingSettingSchema>;

/** Why a setting cannot be stored, or null. Route and full need an explicit promotion. */
export function adaptiveRoutingSettingProblem(
  setting: AdaptiveRoutingSetting,
  candidateCount: number,
): "promotionRequired" | "noCandidates" | null {
  if (candidateCount < 2) return "noCandidates";
  if (setting.arm !== "shadow" && setting.promotion?.confirmed !== true) return "promotionRequired";
  return null;
}

export type AdaptiveMaskReason = "unavailable" | "stale" | "budget" | "lead-locked";

export interface AdaptiveCandidate {
  model: AdaptiveModelRef;
  /** Where the model comes from in the task's routing. */
  source: "editor" | "lead" | "planner" | "handoff";
  /** Set when the candidate can never be chosen at this decision point. */
  masked?: AdaptiveMaskReason;
}

export interface AdaptiveModelStats {
  ok: number;
  failed: number;
}

export interface AdaptiveRouteInput {
  arm: AdaptiveRoutingArm;
  candidates: readonly AdaptiveCandidate[];
  /** The static rules' model for this step. */
  staticModel: AdaptiveModelRef;
  /** The model the step would otherwise run on (the loop's current model). */
  currentModel: AdaptiveModelRef;
  stepIndex: number;
  planMode: boolean;
  /** The previous step of this turn: its tool calls and how many failed. */
  previousStep?: { model: AdaptiveModelRef; toolCalls: number; failedToolCalls: number };
  /** Consecutive failed steps in this turn, per model key. */
  consecutiveFailures?: Readonly<Record<string, number>>;
  /** Verified step outcomes of this task, per model key. */
  stats?: Readonly<Record<string, AdaptiveModelStats>>;
  /**
   * Predictive scores in [-1, 1] per model key (specs/predictive-router-and-harness-rows1594-1596.md).
   * Absent: ranking is exactly the row-1545 policy. Values outside [-1, 1] are clamped.
   */
  predictiveBonus?: Readonly<Record<string, number>>;
}

export interface AdaptiveRankedCandidate {
  model: AdaptiveModelRef;
  score: number;
  masked?: AdaptiveMaskReason;
  reasons: string[];
}

export interface AdaptiveRouteDecision {
  ranking: AdaptiveRankedCandidate[];
  /** The policy's model: the best valid candidate, or the static model when none is valid. */
  policyModel: AdaptiveModelRef;
  /** Whether the policy model differs from the static model. */
  agreesWithStatic: boolean;
  /** Set when no candidate was valid. */
  reason?: string;
}

export function adaptiveModelKey(model: AdaptiveModelRef): string {
  return `${model.providerId}\u0000${model.modelId}`;
}

export function sameAdaptiveModel(left: AdaptiveModelRef, right: AdaptiveModelRef): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId;
}

function round(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

/**
 * Ranks the admitted candidates. Deterministic: score, then the static model, then candidate order.
 * Masked candidates are ranked last and never chosen.
 */
export function rankAdaptiveRoute(input: AdaptiveRouteInput): AdaptiveRouteDecision {
  const previousFailed = (input.previousStep?.failedToolCalls ?? 0) > 0;
  const scored = input.candidates.map((candidate, order) => {
    const key = adaptiveModelKey(candidate.model);
    const reasons: string[] = [];
    let score = 0;
    if (sameAdaptiveModel(candidate.model, input.staticModel)) {
      score += 1;
      reasons.push("static rule");
    }
    const stats = input.stats?.[key];
    const successes = stats?.ok ?? 0;
    const failures = stats?.failed ?? 0;
    const reliability = (2 * (successes + 1)) / (successes + failures + 2) - 1;
    score += reliability;
    if (successes + failures > 0) reasons.push(`${successes} ok / ${failures} failed`);
    if (
      input.arm === "full" &&
      previousFailed &&
      input.previousStep &&
      !sameAdaptiveModel(candidate.model, input.previousStep.model)
    ) {
      score += 1.5;
      reasons.push("repair escalation");
    }
    const predictive = input.predictiveBonus?.[key];
    if (predictive !== undefined && Number.isFinite(predictive)) {
      score += Math.max(-1, Math.min(1, predictive));
      reasons.push("predictive score");
    }
    const streak = input.consecutiveFailures?.[key] ?? 0;
    if (streak > 0) {
      score -= 0.25 * streak;
      reasons.push(`${streak} failed step${streak === 1 ? "" : "s"} this turn`);
    }
    if (candidate.masked) reasons.push(`masked: ${candidate.masked}`);
    return { candidate, order, score: round(score), reasons };
  });
  scored.sort((left, right) => {
    const leftValid = left.candidate.masked ? 1 : 0;
    const rightValid = right.candidate.masked ? 1 : 0;
    if (leftValid !== rightValid) return leftValid - rightValid;
    if (right.score !== left.score) return right.score - left.score;
    const leftStatic = sameAdaptiveModel(left.candidate.model, input.staticModel) ? 0 : 1;
    const rightStatic = sameAdaptiveModel(right.candidate.model, input.staticModel) ? 0 : 1;
    if (leftStatic !== rightStatic) return leftStatic - rightStatic;
    return left.order - right.order;
  });
  const ranking: AdaptiveRankedCandidate[] = scored.map((entry) => ({
    model: entry.candidate.model,
    score: entry.score,
    ...(entry.candidate.masked ? { masked: entry.candidate.masked } : {}),
    reasons: entry.reasons,
  }));
  const best = scored.find((entry) => !entry.candidate.masked);
  const policyModel = best ? best.candidate.model : input.staticModel;
  return {
    ranking,
    policyModel,
    agreesWithStatic: sameAdaptiveModel(policyModel, input.staticModel),
    ...(best
      ? {}
      : { reason: "No admitted candidate is valid at this step; the static route applies." }),
  };
}

/**
 * Masks the candidates for one decision point (deterministic authorization). `available` is the
 * runtime's catalog check; switching is refused once the turn's switch budget or step limit is used.
 */
export function maskAdaptiveCandidates(input: {
  candidates: readonly AdaptiveCandidate[];
  currentModel: AdaptiveModelRef;
  available: (model: AdaptiveModelRef) => boolean;
  decidedRevision: string;
  currentRevision: string;
  switchesUsed: number;
  maxSwitches: number;
  stepLimitReached: boolean;
  leadTurn: boolean;
  leadModel?: AdaptiveModelRef;
}): AdaptiveCandidate[] {
  const stale = input.decidedRevision !== input.currentRevision;
  const budgetSpent = input.switchesUsed >= input.maxSwitches || input.stepLimitReached;
  return input.candidates.map((candidate) => {
    const isCurrent = sameAdaptiveModel(candidate.model, input.currentModel);
    let masked: AdaptiveMaskReason | undefined;
    if (stale) masked = "stale";
    else if (!input.available(candidate.model)) masked = "unavailable";
    else if (
      input.leadTurn &&
      input.leadModel &&
      !sameAdaptiveModel(candidate.model, input.leadModel)
    )
      masked = "lead-locked";
    else if (budgetSpent && !isCurrent) masked = "budget";
    return masked ? { ...candidate, masked } : { ...candidate };
  });
}

/** The admitted candidates of a routing setting, in fixed order and without duplicates. */
export function adaptiveCandidatesFor(
  taskModel: AdaptiveModelRef,
  routing:
    | {
        lead?: { model: AdaptiveModelRef };
        planner?: { model: AdaptiveModelRef };
        confidenceHandoff?: { model: AdaptiveModelRef };
      }
    | null
    | undefined,
): AdaptiveCandidate[] {
  const list: AdaptiveCandidate[] = [{ model: taskModel, source: "editor" }];
  const add = (model: AdaptiveModelRef | undefined, source: AdaptiveCandidate["source"]) => {
    if (!model || list.some((entry) => sameAdaptiveModel(entry.model, model))) return;
    list.push({ model: { providerId: model.providerId, modelId: model.modelId }, source });
  };
  add(routing?.lead?.model, "lead");
  add(routing?.planner?.model, "planner");
  add(routing?.confidenceHandoff?.model, "handoff");
  return list;
}

/** A stable revision of a stored routing setting (a 32-bit FNV-1a of its canonical JSON). */
export function adaptiveRoutingRevision(routing: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .sort()
          .filter(
            (key) =>
              key !== "leadTurnsUsed" && key !== "adaptiveSummary" && key !== "confidenceReceipts",
          )
          .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
      );
    }
    return value;
  };
  const text = JSON.stringify(canonical(routing ?? null));
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** The verified outcome of a finished step, from its tool calls; null when it made none. */
export function adaptiveStepOutcome(step: {
  toolCalls: number;
  failedToolCalls: number;
}): "ok" | "failed" | null {
  if (step.toolCalls <= 0) return null;
  return step.failedToolCalls > 0 ? "failed" : "ok";
}

export const adaptiveDecisionRecordSchema = z
  .object({
    at: z.number().int().nonnegative(),
    turn: z.string().min(1).max(200),
    step: z.number().int().nonnegative(),
    arm: z.enum(ADAPTIVE_ROUTING_ARMS),
    revision: z.string().min(1).max(32),
    staticModel: modelRefSchema,
    chosenModel: modelRefSchema,
    ranking: z
      .array(
        z
          .object({
            model: modelRefSchema,
            score: z.number(),
            masked: z.enum(["unavailable", "stale", "budget", "lead-locked"]).optional(),
          })
          .strict(),
      )
      .max(ADAPTIVE_ROUTING_MAX_RANKING),
    applied: z.boolean(),
    reason: z.string().max(300).optional(),
    outcome: z.enum(["ok", "failed", "unresolved"]).optional(),
  })
  .strict();
export type AdaptiveDecisionRecord = z.infer<typeof adaptiveDecisionRecordSchema>;

export const adaptiveRoutingLedgerSchema = z
  .object({
    version: z.literal(1),
    records: z.array(adaptiveDecisionRecordSchema).max(ADAPTIVE_ROUTING_MAX_RECORDS),
  })
  .strict();
export type AdaptiveRoutingLedger = z.infer<typeof adaptiveRoutingLedgerSchema>;

export function emptyAdaptiveRoutingLedger(): AdaptiveRoutingLedger {
  return { version: 1, records: [] };
}

/** Appends a record, keeping the newest ADAPTIVE_ROUTING_MAX_RECORDS. */
export function appendAdaptiveDecision(
  ledger: AdaptiveRoutingLedger,
  record: AdaptiveDecisionRecord,
): AdaptiveRoutingLedger {
  return { version: 1, records: [...ledger.records, record].slice(-ADAPTIVE_ROUTING_MAX_RECORDS) };
}

/** Resolves the newest record of `turn` without an outcome. Records of other turns are untouched. */
export function resolveAdaptiveDecision(
  ledger: AdaptiveRoutingLedger,
  turn: string,
  step: number,
  outcome: "ok" | "failed",
): AdaptiveRoutingLedger {
  let index = -1;
  for (let position = ledger.records.length - 1; position >= 0; position -= 1) {
    const record = ledger.records[position]!;
    if (record.turn === turn && record.step === step && record.outcome === undefined) {
      index = position;
      break;
    }
  }
  if (index < 0) return ledger;
  const records = ledger.records.slice();
  records[index] = { ...records[index]!, outcome };
  return { version: 1, records };
}

/**
 * Marks records left without an outcome by an earlier process as unresolved, so they are never
 * counted or resolved later (crash recovery never replays a step).
 */
export function sealUnresolvedAdaptiveDecisions(
  ledger: AdaptiveRoutingLedger,
): AdaptiveRoutingLedger {
  if (!ledger.records.some((record) => record.outcome === undefined)) return ledger;
  return {
    version: 1,
    records: ledger.records.map((record) =>
      record.outcome === undefined ? { ...record, outcome: "unresolved" } : record,
    ),
  };
}

/** Verified outcomes per model: only resolved records of the model that actually ran the step count. */
export function adaptiveStatsFromLedger(
  ledger: AdaptiveRoutingLedger,
): Record<string, AdaptiveModelStats> {
  const stats: Record<string, AdaptiveModelStats> = {};
  for (const record of ledger.records) {
    if (record.outcome !== "ok" && record.outcome !== "failed") continue;
    const ran = record.applied ? record.chosenModel : record.staticModel;
    const key = adaptiveModelKey(ran);
    const entry = (stats[key] ??= { ok: 0, failed: 0 });
    entry[record.outcome] += 1;
  }
  return stats;
}

export interface AdaptiveRoutingSummary {
  decisions: number;
  agreements: number;
  applied: number;
  resolved: number;
}

export function summarizeAdaptiveRouting(ledger: AdaptiveRoutingLedger): AdaptiveRoutingSummary {
  let agreements = 0;
  let applied = 0;
  let resolved = 0;
  for (const record of ledger.records) {
    if (sameAdaptiveModel(record.chosenModel, record.staticModel)) agreements += 1;
    if (record.applied) applied += 1;
    if (record.outcome === "ok" || record.outcome === "failed") resolved += 1;
  }
  return { decisions: ledger.records.length, agreements, applied, resolved };
}
