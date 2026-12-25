// Plan approval answers (specs/plan-approval.md): turns the desktop's response into the permission
// decision for ExitPlanMode. Block comments travel with both answers:
// - Approve: the tool runs with `approvalComments`, which the approved-plan text shows the model.
// - Revise (free text and/or comments): a `plan_approval_feedback` deny whose reason becomes the
//   user's follow-up message.
import {
  PLAN_APPROVAL_MAX_COMMENTS,
  PlanApprovalCommentSchema,
  formatPlanApprovalComments,
  type PermissionBrokerResult,
  type PlanApprovalComment,
} from "@orvlet/contracts";
import {
  PLAN_APPROVAL_APPROVE_ANSWER,
  PLAN_APPROVAL_COMMENTS_CONTENT_KEY,
  PLAN_APPROVAL_EDITED_PLAN_CONTENT_KEY,
  PLAN_APPROVAL_FRESH_CONTEXT_ANSWER,
  PLAN_APPROVAL_NOTE_CONTENT_KEY,
  PLAN_APPROVAL_NOTE_MAX_CHARS,
  PLAN_APPROVAL_REVISE_ANSWER,
  extractPlanSteps,
  readEditedPlan,
  type OrvletUserInputResponse,
} from "@orvlet/shared";

export const EXIT_PLAN_MODE_APPROVAL_QUESTION = "Review this implementation plan.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeAnswerValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    const joined = value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter((item) => item.length > 0)
      .join(", ");
    return joined.length > 0 ? joined : undefined;
  }
  return undefined;
}

export function normalizePlanApprovalAnswer(
  content: Record<string, unknown> | undefined,
): string | undefined {
  if (!content) return undefined;
  const answers = isRecord(content.answers) ? content.answers : {};
  return normalizeAnswerValue(
    answers[EXIT_PLAN_MODE_APPROVAL_QUESTION] ?? content.answer_0 ?? content.answer,
  );
}

/**
 * Valid block comments of the response. An invalid list is dropped as a whole rather than
 * partially trusted; the answer itself still counts.
 */
export function readPlanApprovalComments(
  content: Record<string, unknown> | undefined,
): PlanApprovalComment[] {
  const parsed = PlanApprovalCommentSchema.array()
    .max(PLAN_APPROVAL_MAX_COMMENTS)
    .safeParse(content?.[PLAN_APPROVAL_COMMENTS_CONTENT_KEY]);
  return parsed.success ? parsed.data : [];
}

/** The user's edited plan of the response (specs/plan-approval.md), or undefined. */
export function readPlanApprovalEditedPlan(content: Record<string, unknown> | undefined): string | undefined {
  return readEditedPlan(content?.[PLAN_APPROVAL_EDITED_PLAN_CONTENT_KEY]);
}

/** The follow-up message a revision request sends the model. */
export function buildPlanRevisionFeedback(
  feedback: string | undefined,
  comments: readonly PlanApprovalComment[],
  editedPlan?: string,
): string | undefined {
  const text = feedback && feedback !== PLAN_APPROVAL_REVISE_ANSWER ? feedback.trim() : "";
  const formatted = formatPlanApprovalComments(comments);
  const editedSteps = editedPlan ? extractPlanSteps(editedPlan) : [];
  if (!formatted && editedSteps.length === 0) return text || undefined;
  return [
    text || (formatted ? "Please revise the plan to address my comments." : "Please revise the plan to use my steps."),
    ...(formatted ? ["", "Comments on parts of the plan:", formatted] : []),
    ...(editedSteps.length > 0 ? ["", "I edited the plan's steps to:", ...editedSteps.map((step) => `- [ ] ${step}`)] : []),
  ].join("\n");
}

const MODEL_UNTRUSTED_APPROVAL_KEYS = [
  "approvalComments",
  "planEditedByUser",
  "implementInFreshContext",
  "approvalNote",
] as const;

/** The short note typed with the decision, bounded; undefined when absent or blank. */
export function readPlanApprovalNote(content: Record<string, unknown> | undefined): string | undefined {
  const value = content?.[PLAN_APPROVAL_NOTE_CONTENT_KEY];
  if (typeof value !== "string") return undefined;
  const note = value.trim();
  return note ? note.slice(0, PLAN_APPROVAL_NOTE_MAX_CHARS) : undefined;
}

export function planApprovalResponseToBrokerResult(
  input: unknown,
  response: OrvletUserInputResponse,
): PermissionBrokerResult {
  if (response.action !== "accept") {
    return { decision: "deny", reason: response.reason, resolvedAt: new Date() };
  }
  const answer = normalizePlanApprovalAnswer(response.content);
  const comments = readPlanApprovalComments(response.content);
  const editedPlan = readPlanApprovalEditedPlan(response.content);
  const note = readPlanApprovalNote(response.content);
  const freshContext = answer === PLAN_APPROVAL_FRESH_CONTEXT_ANSWER;
  if (answer === PLAN_APPROVAL_APPROVE_ANSWER || freshContext) {
    // Only the broker may say the user commented on or edited the plan; the model cannot.
    const record = isRecord(input) ? input : {};
    const modelClaims = MODEL_UNTRUSTED_APPROVAL_KEYS.some((key) => key in record);
    if (comments.length === 0 && !editedPlan && !modelClaims && !freshContext && !note) {
      return { decision: "allow", reason: response.reason, resolvedAt: new Date() };
    }
    const clean: Record<string, unknown> = { ...record };
    for (const key of MODEL_UNTRUSTED_APPROVAL_KEYS) delete clean[key];
    return {
      decision: "modify",
      modifiedInput: {
        ...clean,
        ...(comments.length > 0 ? { approvalComments: comments } : {}),
        ...(editedPlan ? { plan: editedPlan, planEditedByUser: true } : {}),
        // Only the broker says the user attached a note to the approval.
        ...(note ? { approvalNote: note } : {}),
        // Only the broker says the user chose a fresh context (row 1839).
        ...(freshContext ? { implementInFreshContext: true } : {}),
      },
      reason: response.reason,
      resolvedAt: new Date(),
    };
  }
  // A note typed with a rejection is part of the revision request (Revise with only comments).
  const reviseNote = answer === PLAN_APPROVAL_REVISE_ANSWER ? readPlanApprovalNote(response.content) : undefined;
  const feedback = buildPlanRevisionFeedback(reviseNote ?? answer, comments, editedPlan);
  if (!feedback) {
    return { decision: "deny", reason: response.reason, resolvedAt: new Date() };
  }
  return {
    decision: "deny",
    reason: feedback,
    reasonSource: "plan_approval_feedback",
    resolvedAt: new Date(),
  };
}
