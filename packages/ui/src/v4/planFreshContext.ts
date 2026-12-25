// "Implement in a fresh context" (row 1839, specs/plan-approval.md): the context usage shown next to
// the option, the plan the new task carries, and the request that starts it. Pure helpers.
import type { OrvletElicitationRequest } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { getPlanEdit } from "@/lib/planComments.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { PLAN_APPROVAL_FRESH_CONTEXT_ANSWER, buildFreshContextPlanPrompt, readPlanApprovalAnswerValue } from "@orvlet/shared";
import type { SessionUsageState } from "@orvlet/shared/orvlet-protocol-v4";

export type FreshContextUsage = { used: string; total: string; percent: string };

/** The fresh-context option's description, with this task's context usage when it is known. */
export function withFreshContextUsage(
  request: OrvletElicitationRequest,
  describe: { base: string; usage?: string },
): OrvletElicitationRequest {
  const description = describe.usage ? `${describe.base} ${describe.usage}` : describe.base;
  const patch = <T extends { value: string; description?: string | undefined }>(option: T): T =>
    option.value === PLAN_APPROVAL_FRESH_CONTEXT_ANSWER ? { ...option, description } : option;
  return {
    ...request,
    options: request.options?.map(patch),
    questions: request.questions?.map((question) => ({ ...question, options: question.options?.map(patch) })),
  } as OrvletElicitationRequest;
}

/** Percent, used and window of the task's latest request, or undefined while it is not known. */
export function freshContextUsageFigures(
  usage: SessionUsageState["contextWindow"] | undefined,
  format: { percent(value: number): string; tokens(value: number): string },
): FreshContextUsage | undefined {
  if (!usage || !(usage.usedTokens > 0) || !(usage.maxTokens > 0)) return undefined;
  return {
    used: format.tokens(usage.usedTokens),
    total: format.tokens(usage.maxTokens),
    percent: format.percent(Math.min(Math.max(usage.usedTokens / usage.maxTokens, 0), 1)),
  };
}

/** The new task's first message when the answer chose a fresh context, else undefined. */
export function freshContextStartPrompt(
  content: Record<string, unknown> | undefined,
  plan: { edited?: string; pending?: unknown },
): string | undefined {
  if (readPlanApprovalAnswerValue(content) !== PLAN_APPROVAL_FRESH_CONTEXT_ANSWER) return undefined;
  const fromInput = typeof plan.pending === "object" && plan.pending !== null ? (plan.pending as { plan?: unknown }).plan : undefined;
  const text = (plan.edited?.trim() ? plan.edited : typeof fromInput === "string" ? fromInput : "").trim();
  return text ? buildFreshContextPlanPrompt(text) : undefined;
}

/** The request with the fresh-context option's description carrying this task's context usage. */
export function describeFreshContextOption(
  request: OrvletElicitationRequest,
  usage: SessionUsageState["contextWindow"] | undefined,
  format: { intl: IntlInstance; locale: string },
): OrvletElicitationRequest {
  const figures = freshContextUsageFigures(usage, {
    percent: (value) => new Intl.NumberFormat(format.locale, { maximumFractionDigits: 0, style: "percent" }).format(value),
    tokens: (value) => formatCompactTokenNumber(format.locale, value),
  });
  return withFreshContextUsage(request, {
    base: format.intl.formatMessage({ id: "chat.elicitation.planApproval.freshContextDescription" }),
    ...(figures ? { usage: format.intl.formatMessage({ id: "chat.elicitation.planApproval.freshContextUsage" }, figures) } : {}),
  });
}

/** The plan the user edited in the plan pane (the draft of this approval), if any. */
export function editedPlanOf(commentsKey: string | null): { edited?: string } {
  const edited = commentsKey ? getPlanEdit(commentsKey) : null;
  return edited ? { edited } : {};
}

/** Starts the new task that carries the plan; tells the user when no shell took the request. */
export function startFreshContextTask(
  prompt: string,
  workspace: { workspacePath: string; workspaceIdentity?: string | undefined; remoteSessionId?: string | undefined },
  intl: IntlInstance,
): void {
  const started = requestStartSuggestedTask({
    workspacePath: workspace.workspacePath,
    ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
    ...(workspace.remoteSessionId ? { remoteSessionId: workspace.remoteSessionId } : {}),
    prompt,
  });
  toast(
    intl.formatMessage({
      id: started ? "chat.elicitation.planApproval.freshContextStarted" : "chat.elicitation.planApproval.freshContextUnavailable",
    }),
    started ? undefined : { variant: "warning" },
  );
}

/** The elicitation request of a pending interaction, with the fresh-context option described for an ExitPlanMode approval. */
export function withPlanFreshContext(
  request: OrvletElicitationRequest | null,
  toolName: string | undefined,
  usage: SessionUsageState["contextWindow"] | undefined,
  format: { intl: IntlInstance; locale: string },
): OrvletElicitationRequest | null {
  return request && toolName?.trim().toLowerCase() === "exitplanmode"
    ? describeFreshContextOption(request, usage, format)
    : request;
}

/** The new task's first message when this accepted plan answer chose a fresh context. */
export function freshPlanPrompt(
  action: string,
  content: Record<string, unknown> | undefined,
  planInput: unknown,
  commentsKey: string | null,
): string | undefined {
  return action === "accept" ? freshContextStartPrompt(content, { pending: planInput, ...editedPlanOf(commentsKey) }) : undefined;
}
