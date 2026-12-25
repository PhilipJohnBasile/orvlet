// Plan approval wire constants (specs/plan-approval.md). The desktop sends block comments in the
// plan approval response content under PLAN_APPROVAL_COMMENTS_CONTENT_KEY; the agent validates them.

/** Answer value of the plan approval question that approves the plan. */
export const PLAN_APPROVAL_APPROVE_ANSWER = "approve";
/** Answer value that asks for a revision based only on the block comments. */
export const PLAN_APPROVAL_REVISE_ANSWER = "revise";
/** Response content key holding the short note typed with an approval (specs/app-ui-refresh-2026-10.md §9). */
export const PLAN_APPROVAL_NOTE_CONTENT_KEY = "planNote";
export const PLAN_APPROVAL_NOTE_MAX_CHARS = 500;
/** Response content key holding `{ blockIndex, blockExcerpt, comment }[]`. */
export const PLAN_APPROVAL_COMMENTS_CONTENT_KEY = "planComments";
export const PLAN_APPROVAL_COMMENT_MAX_CHARS = 2_000;
export const PLAN_APPROVAL_COMMENT_EXCERPT_MAX_CHARS = 300;
export const PLAN_APPROVAL_COMMENTS_MAX = 50;

export interface PlanApprovalCommentWire {
  blockIndex: number;
  blockExcerpt: string;
  comment: string;
}

/**
 * Answer value that approves the plan and implements it in a fresh context (row 1839,
 * specs/plan-approval.md "Implement in a fresh context"): the plan is approved, this task stops
 * there, and a new task that carries only the plan starts.
 */
export const PLAN_APPROVAL_FRESH_CONTEXT_ANSWER = "implement_fresh_context";

/** The first message of the new task: only the plan, as the user approved it. */
export function buildFreshContextPlanPrompt(plan: string): string {
  return [
    "Implement the following plan. It was approved in an earlier task; nothing else from that task is carried over, so read the code you need.",
    "",
    "## Approved plan",
    "",
    plan.trim(),
  ].join("\n");
}

/** Reads the chosen answer out of an elicitation response's content. */
export function readPlanApprovalAnswerValue(content: Record<string, unknown> | undefined): string | undefined {
  if (!content) return undefined;
  const answers = content.answers;
  const first =
    (typeof answers === "object" && answers !== null && !Array.isArray(answers)
      ? Object.values(answers as Record<string, unknown>)[0]
      : undefined) ?? content.answer_0 ?? content.answer;
  const value = Array.isArray(first) ? first.find((item): item is string => typeof item === "string") : first;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
