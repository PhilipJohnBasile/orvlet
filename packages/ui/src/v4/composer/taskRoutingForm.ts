// Form state of the Routing and review dialog (specs/model-routing-and-review-loops.md). Pure: the
// dialog edits this state and sends routingFromForm(...) as the v4 setTaskRouting command; the owning
// agent validates the models and the snapshot's config.taskRouting shows the result.
import {
  activeTaskRoutingParts,
  normalizeTaskRouting,
  type TaskRouting,
  type TaskRoutingModelRef,
  type TaskRoutingState,
} from "@orvlet/shared/task-routing";
import { advisorChoiceValue, parseAdvisorChoiceValue } from "@/v4/composer/V4ComposerAdvisorPicker.js";

export const TASK_ROUTING_OFF = "off";

export interface TaskRoutingFormState {
  /** A model choice value, or "off". */
  lead: string;
  leadTurns: number;
  planner: string;
  refusal: string;
  advisorReview: "off" | "concerns" | "block";
  toolReview: "off" | "changes" | "all";
  toolReviewInstructions: string;
  selfCritique: "off" | "1" | "2" | "3";
  /** Retry unsure steps (specs/confidence-step-pruning.md). */
  pruning: "off" | "1" | "2" | "3";
  pruningThreshold: number;
  /** Hand off when unsure (specs/confidence-aware-handoff.md): a model choice value, or "off". */
  handoff: string;
  handoffThreshold: number;
  /** Adaptive routing arm (specs/shadow-adaptive-routing-row1545.md). */
  adaptive: "off" | "shadow" | "route" | "full";
  /** Automatic model routing by task difficulty (specs/auto-model-routing-row2565.md). */
  autoRouting: "off" | "standard" | "high" | "max";
  /** The user reviewed the shadow results and promotes the policy (needed for route and full). */
  adaptivePromotion: boolean;
  /** When the policy was promoted; kept across saves. */
  adaptivePromotedAt?: number;
}

function clampThreshold(value: number): number {
  const finite = Number.isFinite(value) ? value : 0.5;
  return Math.round(Math.min(0.99, Math.max(0.05, finite)) * 100) / 100;
}

function choice(model: TaskRoutingModelRef | undefined): string {
  return model ? advisorChoiceValue(model) : TASK_ROUTING_OFF;
}

function modelOf(value: string): TaskRoutingModelRef | undefined {
  return parseAdvisorChoiceValue(value) ?? undefined;
}

export function formFromRouting(routing: TaskRoutingState | TaskRouting | null | undefined): TaskRoutingFormState {
  return {
    lead: choice(routing?.lead?.model),
    leadTurns: routing?.lead?.turns ?? 2,
    planner: choice(routing?.planner?.model),
    refusal: choice(routing?.refusalRetry?.model),
    advisorReview: routing?.advisorReview?.mode ?? "off",
    toolReview: routing?.toolCallReview?.scope ?? "off",
    toolReviewInstructions: routing?.toolCallReview?.instructions ?? "",
    selfCritique: routing?.selfCritique ? (String(routing.selfCritique.maxRounds) as "1" | "2" | "3") : "off",
    pruning: routing?.confidencePruning ? (String(routing.confidencePruning.maxRetries) as "1" | "2" | "3") : "off",
    pruningThreshold: routing?.confidencePruning?.threshold ?? 0.5,
    handoff: choice(routing?.confidenceHandoff?.model),
    handoffThreshold: routing?.confidenceHandoff?.threshold ?? 0.5,
    adaptive: routing?.adaptive?.arm ?? "off",
    autoRouting: routing?.autoRouting?.tier ?? "off",
    adaptivePromotion: routing?.adaptive?.promotion?.confirmed === true,
    ...(routing?.adaptive?.promotion ? { adaptivePromotedAt: routing.adaptive.promotion.at } : {}),
  };
}

/**
 * The setting the form describes; null when everything is off. Route and full are sent only with
 * the user's promotion (otherwise the policy stays in shadow); `now` stamps a new promotion.
 */
export function routingFromForm(form: TaskRoutingFormState, now: number = Date.now()): TaskRouting | null {
  const lead = modelOf(form.lead);
  const planner = modelOf(form.planner);
  const refusal = modelOf(form.refusal);
  const handoff = modelOf(form.handoff);
  const turns = Math.min(20, Math.max(1, Math.round(Number.isFinite(form.leadTurns) ? form.leadTurns : 1)));
  const instructions = form.toolReviewInstructions.trim().slice(0, 2_000);
  return normalizeTaskRouting({
    ...(lead ? { lead: { model: lead, turns } } : {}),
    ...(planner ? { planner: { model: planner } } : {}),
    ...(refusal ? { refusalRetry: { model: refusal } } : {}),
    ...(form.advisorReview !== "off" ? { advisorReview: { mode: form.advisorReview } } : {}),
    ...(form.toolReview !== "off"
      ? { toolCallReview: { scope: form.toolReview, ...(instructions ? { instructions } : {}) } }
      : {}),
    ...(form.selfCritique !== "off" ? { selfCritique: { maxRounds: Number(form.selfCritique) } } : {}),
    ...(form.pruning !== "off"
      ? { confidencePruning: { threshold: clampThreshold(form.pruningThreshold), maxRetries: Number(form.pruning) } }
      : {}),
    ...(handoff ? { confidenceHandoff: { model: handoff, threshold: clampThreshold(form.handoffThreshold) } } : {}),
    ...(form.autoRouting === "off" ? {} : { autoRouting: { tier: form.autoRouting } }),
    ...(form.adaptive === "off"
      ? {}
      : {
          adaptive:
            form.adaptive !== "shadow" && form.adaptivePromotion
              ? { arm: form.adaptive, maxSwitchesPerTurn: 2, promotion: { confirmed: true as const, at: form.adaptivePromotedAt ?? now } }
              : { arm: "shadow" as const, maxSwitchesPerTurn: 2 },
        }),
  });
}

/** How many parts are on, for the composer control. */
export function taskRoutingPartCount(routing: TaskRoutingState | TaskRouting | null | undefined): number {
  return activeTaskRoutingParts(routing ?? null).length;
}
