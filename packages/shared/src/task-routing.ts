/**
 * Per-task model routing and review loops (specs/model-routing-and-review-loops.md): the setting
 * shared by the agent runtime (which applies it), the v4 protocol (which carries it) and the
 * renderer (which edits it), the pure routing decision and the parsers of the reviewers' answers.
 *
 * This module is pure: no file system, network or process access.
 */
import { z } from "zod";
import { adaptiveRoutingSettingSchema } from "./adaptive-routing.js";
import { autoRoutingSchema } from "./auto-routing.js";
import { extractJsonObjectWithKey } from "./change-review.js";

export * from "./adaptive-routing.js";

export const TASK_ROUTING_MAX_LEAD_TURNS = 20;
export const TASK_ROUTING_MAX_INSTRUCTIONS_LENGTH = 2_000;
export const TASK_ROUTING_MAX_SELF_CRITIQUE_ROUNDS = 3;
/** Blocks the advisor review may add to one turn before the turn ends anyway. */
export const ADVISOR_REVIEW_MAX_BLOCKS_PER_TURN = 2;
/** Confidence parts (specs/confidence-aware-handoff.md, specs/confidence-step-pruning.md). */
export const CONFIDENCE_MIN_THRESHOLD = 0.05;
export const CONFIDENCE_MAX_THRESHOLD = 0.99;
export const CONFIDENCE_MAX_PRUNE_RETRIES = 3;
/** Steps with fewer scored tokens are not judged. */
export const CONFIDENCE_MIN_TOKENS = 8;
export const CONFIDENCE_MAX_RECEIPTS = 20;

export const ADVISOR_REVIEW_QUERY_SOURCE = "advisor_review";
export const TOOL_CALL_REVIEW_QUERY_SOURCE = "tool_call_review";
export const SELF_CRITIQUE_QUERY_SOURCE = "self_critique";

export const taskRoutingModelRefSchema = z
  .object({
    providerId: z.string().trim().min(1).max(200),
    modelId: z.string().trim().min(1).max(400),
  })
  .strict();
export type TaskRoutingModelRef = z.infer<typeof taskRoutingModelRefSchema>;

export const taskRoutingSchema = z
  .object({
    lead: z
      .object({
        model: taskRoutingModelRefSchema,
        turns: z.number().int().min(1).max(TASK_ROUTING_MAX_LEAD_TURNS),
      })
      .strict()
      .optional(),
    planner: z.object({ model: taskRoutingModelRefSchema }).strict().optional(),
    refusalRetry: z.object({ model: taskRoutingModelRefSchema }).strict().optional(),
    advisorReview: z.object({ mode: z.enum(["concerns", "block"]) }).strict().optional(),
    toolCallReview: z
      .object({
        scope: z.enum(["changes", "all"]),
        instructions: z.string().trim().max(TASK_ROUTING_MAX_INSTRUCTIONS_LENGTH).optional(),
      })
      .strict()
      .optional(),
    selfCritique: z
      .object({ maxRounds: z.number().int().min(1).max(TASK_ROUTING_MAX_SELF_CRITIQUE_ROUNDS) })
      .strict()
      .optional(),
    confidencePruning: z
      .object({
        threshold: z.number().min(CONFIDENCE_MIN_THRESHOLD).max(CONFIDENCE_MAX_THRESHOLD),
        maxRetries: z.number().int().min(1).max(CONFIDENCE_MAX_PRUNE_RETRIES),
      })
      .strict()
      .optional(),
    confidenceHandoff: z
      .object({
        model: taskRoutingModelRefSchema,
        threshold: z.number().min(CONFIDENCE_MIN_THRESHOLD).max(CONFIDENCE_MAX_THRESHOLD),
      })
      .strict()
      .optional(),
    /** Shadow-first adaptive routing (specs/shadow-adaptive-routing-row1545.md). */
    adaptive: adaptiveRoutingSettingSchema.optional(),
    /** Automatic model routing by task difficulty with an effort tier (specs/auto-model-routing-row2565.md). */
    autoRouting: autoRoutingSchema.optional(),
  })
  .strict();
export type TaskRouting = z.infer<typeof taskRoutingSchema>;

/** A confidence decision that changed something, or a turn without a signal (specs/confidence-aware-handoff.md). */
export const confidenceReceiptSchema = z
  .object({
    at: z.number().int().nonnegative(),
    action: z.enum(["handoff", "prune", "noSignal"]),
    model: taskRoutingModelRefSchema,
    toModel: taskRoutingModelRefSchema.optional(),
    confidence: z.number().min(0).max(1).optional(),
    estimate: z.number().min(0).max(1).optional(),
    threshold: z.number().min(0).max(1),
    calibrated: z.boolean(),
    /** Calibration entries the estimate used (0 when uncalibrated). */
    evidence: z.number().int().nonnegative(),
    tokens: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ConfidenceReceipt = z.infer<typeof confidenceReceiptSchema>;

/** What the snapshot shows: the setting plus how many lead turns were used and recent receipts. */
export const taskRoutingStateSchema = taskRoutingSchema.extend({
  leadTurnsUsed: z.number().int().min(0),
  confidenceReceipts: z.array(confidenceReceiptSchema).max(CONFIDENCE_MAX_RECEIPTS).optional(),
  /** Shadow decisions recorded so far (specs/shadow-adaptive-routing-row1545.md). */
  adaptiveSummary: z
    .object({
      decisions: z.number().int().min(0),
      agreements: z.number().int().min(0),
      applied: z.number().int().min(0),
      resolved: z.number().int().min(0),
    })
    .strict()
    .optional(),
});
export type TaskRoutingState = z.infer<typeof taskRoutingStateSchema>;

export const TASK_ROUTING_PARTS = [
  "lead",
  "planner",
  "refusalRetry",
  "advisorReview",
  "toolCallReview",
  "selfCritique",
  "confidencePruning",
  "confidenceHandoff",
  "adaptive",
  "autoRouting",
] as const;
export type TaskRoutingPart = (typeof TASK_ROUTING_PARTS)[number];

/** The parts that are on, in display order. */
export function activeTaskRoutingParts(routing: TaskRouting | null | undefined): TaskRoutingPart[] {
  if (!routing) return [];
  return TASK_ROUTING_PARTS.filter((part) => routing[part] !== undefined);
}

/** Null when nothing is on (the stored "off" value). */
export function normalizeTaskRouting(routing: TaskRouting | null | undefined): TaskRouting | null {
  if (!routing) return null;
  const normalized: TaskRouting = {};
  for (const part of TASK_ROUTING_PARTS) {
    if (routing[part] !== undefined) (normalized as Record<string, unknown>)[part] = routing[part];
  }
  if (normalized.toolCallReview?.instructions === "") {
    const { instructions: _drop, ...rest } = normalized.toolCallReview;
    normalized.toolCallReview = rest;
  }
  return activeTaskRoutingParts(normalized).length > 0 ? normalized : null;
}

/** Every model the setting names, in part order, with the part that names it. */
export function taskRoutingModels(
  routing: TaskRouting | null | undefined,
): Array<{ part: "lead" | "planner" | "refusalRetry" | "confidenceHandoff"; model: TaskRoutingModelRef }> {
  if (!routing) return [];
  const models: Array<{ part: "lead" | "planner" | "refusalRetry" | "confidenceHandoff"; model: TaskRoutingModelRef }> = [];
  if (routing.lead) models.push({ part: "lead", model: routing.lead.model });
  if (routing.planner) models.push({ part: "planner", model: routing.planner.model });
  if (routing.refusalRetry) models.push({ part: "refusalRetry", model: routing.refusalRetry.model });
  if (routing.confidenceHandoff) models.push({ part: "confidenceHandoff", model: routing.confidenceHandoff.model });
  return models;
}

/** Whether agent steps of this task ask the provider for token log-probabilities. */
export function wantsTokenConfidence(routing: TaskRouting | null | undefined): boolean {
  return Boolean(routing?.confidencePruning || routing?.confidenceHandoff);
}

export type ConfidenceStepDecision =
  | { action: "keep" }
  | { action: "prune" | "handoff"; estimate: number; threshold: number };

/**
 * What to do with a finished agent step (specs/confidence-step-pruning.md, then
 * specs/confidence-aware-handoff.md): prune while retries remain, then hand off once per turn, never
 * when the step already ran on the handoff model. Pure.
 */
export function decideConfidenceStep(input: {
  routing: TaskRouting | null | undefined;
  /** The step's estimate (calibrated or raw); undefined without a usable signal. */
  estimate: number | undefined;
  tokens: number;
  prunedThisTurn: number;
  handedOffThisTurn: boolean;
  stepOnHandoffModel: boolean;
}): ConfidenceStepDecision {
  const { routing, estimate } = input;
  if (estimate === undefined || input.tokens < CONFIDENCE_MIN_TOKENS) return { action: "keep" };
  const pruning = routing?.confidencePruning;
  if (pruning && estimate < pruning.threshold && input.prunedThisTurn < pruning.maxRetries) {
    return { action: "prune", estimate, threshold: pruning.threshold };
  }
  const handoff = routing?.confidenceHandoff;
  if (handoff && estimate < handoff.threshold && !input.handedOffThisTurn && !input.stepOnHandoffModel) {
    return { action: "handoff", estimate, threshold: handoff.threshold };
  }
  return { action: "keep" };
}

/** Keeps the newest receipts, at most CONFIDENCE_MAX_RECEIPTS. */
export function appendConfidenceReceipt(
  receipts: readonly ConfidenceReceipt[] | undefined,
  receipt: ConfidenceReceipt,
): ConfidenceReceipt[] {
  return [...(receipts ?? []), receipt].slice(-CONFIDENCE_MAX_RECEIPTS);
}

/** The notice text of a receipt. */
export function describeConfidenceReceipt(
  receipt: ConfidenceReceipt,
  modelLabel: (model: TaskRoutingModelRef) => string = (model) => model.modelId,
): string {
  const figure = (value: number | undefined) => (value === undefined ? "?" : value.toFixed(2));
  const basis = receipt.calibrated
    ? `calibrated from ${receipt.evidence} reviewed ${receipt.evidence === 1 ? "answer" : "answers"}`
    : "uncalibrated";
  if (receipt.action === "noSignal") return `No confidence signal from ${modelLabel(receipt.model)}; the step was kept.`;
  const head = `${figure(receipt.estimate)} < ${figure(receipt.threshold)} (${basis}; token confidence ${figure(receipt.confidence)})`;
  if (receipt.action === "prune") return `Pruned an unsure step of ${modelLabel(receipt.model)}: ${head}; sampling again.`;
  return `Handed off from ${modelLabel(receipt.model)}: ${head} → ${receipt.toModel ? modelLabel(receipt.toModel) : "?"}.`;
}

export function sameTaskRoutingModel(
  left: TaskRoutingModelRef | undefined,
  right: TaskRoutingModelRef | undefined,
): boolean {
  if (!left || !right) return !left && !right;
  return left.providerId === right.providerId && left.modelId === right.modelId;
}

/** The lead count survives a save that keeps the same lead model and turn count. */
export function nextLeadTurnsUsed(
  previous: TaskRouting | null | undefined,
  next: TaskRouting | null | undefined,
  previousUsed: number,
): number {
  if (!previous?.lead || !next?.lead) return 0;
  return sameTaskRoutingModel(previous.lead.model, next.lead.model) &&
    previous.lead.turns === next.lead.turns
    ? previousUsed
    : 0;
}

export type TaskRouteRule = "lead" | "planner" | "editor";

export interface TaskRouteInput {
  /** Whether this user turn was admitted as a lead turn. */
  readonly leadTurn: boolean;
  /** 0-based model step within the user turn. */
  readonly stepIndex: number;
  readonly planMode: boolean;
}

/**
 * The model a step runs on. `model` undefined means the task's own model (the editor, or no routing
 * at all when `rule` is undefined). Pure: the runtime applies the result at step start.
 */
export function selectTaskRoute(
  routing: TaskRouting | null | undefined,
  input: TaskRouteInput,
): { rule?: TaskRouteRule; model?: TaskRoutingModelRef } {
  if (routing?.lead && input.leadTurn) return { rule: "lead", model: routing.lead.model };
  if (routing?.planner) {
    if (input.planMode || input.stepIndex === 0) return { rule: "planner", model: routing.planner.model };
    return { rule: "editor" };
  }
  return {};
}

/** Whether a new user turn is a lead turn. */
export function isLeadTurnAvailable(routing: TaskRouting | null | undefined, leadTurnsUsed: number): boolean {
  return routing?.lead !== undefined && leadTurnsUsed < routing.lead.turns;
}

const REFUSAL_RAW_FINISH_REASONS = new Set([
  "refusal",
  "content_filter",
  "guardrail_intervened",
  "content_filtered",
]);

/** A provider's refusal: finish reason content-filter, or a raw refusal finish reason. */
export function isRefusalFinish(finishReason: string | undefined, rawFinishReason: string | undefined): boolean {
  if (finishReason === "content-filter") return true;
  return rawFinishReason !== undefined && REFUSAL_RAW_FINISH_REASONS.has(rawFinishReason.trim().toLowerCase());
}

const OUTPUT_LIMIT_FINISH_REASONS = new Set(["length", "max_tokens", "max_output_tokens", "model_length"]);

/** The reply stopped because the model reached its maximum output tokens (specs/output-limit-continue.md). */
export function isOutputLimitFinish(finishReason: string | undefined): boolean {
  if (finishReason === undefined) return false;
  return OUTPUT_LIMIT_FINISH_REASONS.has(finishReason.trim().toLowerCase().replace(/-/g, "_"));
}

/** The user message the Continue action sends. */
export const OUTPUT_LIMIT_CONTINUE_PROMPT = "Continue from where you stopped.";

// ── Reviewer answers ──

function objectFromAnswer(answer: string, key: string): unknown {
  if (typeof answer !== "string" || answer.length > 40_000) return undefined;
  let text = answer.replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, "").trim();
  const withoutThinking = text;
  const whole = /^```(?:json)?[ \t]*\n([\s\S]*?)\n?```$/i.exec(text);
  if (whole) text = whole[1]!.trim();
  if (!text.startsWith("{") || !text.endsWith("}")) {
    const trailing = extractJsonObjectWithKey(withoutThinking, key);
    if (!trailing) return undefined;
    text = trailing;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export const advisorReviewAnswerSchema = z
  .object({
    verdict: z.enum(["ok", "concern", "block"]),
    notes: z.string().trim().max(2_000),
  })
  .strict()
  .refine((value) => value.verdict === "ok" || value.notes.length > 0, {
    message: "Concerns and blocks need notes.",
  });
export type AdvisorReviewAnswer = z.infer<typeof advisorReviewAnswerSchema>;

export const toolCallReviewAnswerSchema = z
  .object({
    decision: z.enum(["allow", "block"]),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export type ToolCallReviewAnswer = z.infer<typeof toolCallReviewAnswerSchema>;

export const selfCritiqueAnswerSchema = z
  .object({
    satisfied: z.boolean(),
    violations: z.array(z.string().trim().min(1).max(500)).max(8),
  })
  .strict()
  .refine((value) => value.satisfied || value.violations.length > 0, {
    message: "An unsatisfied critique needs violations.",
  });
export type SelfCritiqueAnswer = z.infer<typeof selfCritiqueAnswerSchema>;

export type ReviewAnswerParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function parseWith<T>(
  answer: string,
  key: string,
  schema: z.ZodType<T>,
): ReviewAnswerParseResult<T> {
  const raw = objectFromAnswer(answer, key);
  if (raw === undefined) return { ok: false, error: "The answer is not a single JSON object." };
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "The answer does not have the required fields." };
  return { ok: true, value: parsed.data };
}

export function parseAdvisorReviewAnswer(answer: string): ReviewAnswerParseResult<AdvisorReviewAnswer> {
  return parseWith(answer, "verdict", advisorReviewAnswerSchema);
}

export function parseToolCallReviewAnswer(answer: string): ReviewAnswerParseResult<ToolCallReviewAnswer> {
  return parseWith(answer, "decision", toolCallReviewAnswerSchema);
}

export function parseSelfCritiqueAnswer(answer: string): ReviewAnswerParseResult<SelfCritiqueAnswer> {
  return parseWith(answer, "satisfied", selfCritiqueAnswerSchema);
}
