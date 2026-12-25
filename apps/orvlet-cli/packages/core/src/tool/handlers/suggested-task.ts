// ============================================================
// SuggestTask / DismissSuggestedTask Tool Handlers (specs/suggested-tasks.md)
// ============================================================
// The agent proposes a separate follow-up task. The owning Host stores the suggestion with this
// runtime's own task; the desktop shows it as a chip and only the user's Start task click creates a
// task. These tools never start anything themselves.

import {
  DISMISS_SUGGESTED_TASK_TOOL_NAME,
  DismissSuggestedTaskInputJsonSchema,
  DismissSuggestedTaskInputSchema,
  DismissSuggestedTaskOutputJsonSchema,
  DismissSuggestedTaskOutputSchema,
  SUGGEST_TASK_TOOL_NAME,
  SuggestTaskInputJsonSchema,
  SuggestTaskInputSchema,
  SuggestTaskOutputJsonSchema,
  SuggestTaskOutputSchema,
  SuggestedTaskUnavailableError,
  type DismissSuggestedTaskOutput,
  type ModelMessageContent,
  type SuggestTaskOutput,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

const SUGGESTED_TASK_TIMEOUT_MS = 20_000;
const SUGGESTED_TASK_MODEL_BYTES = 2_000;
const UNAVAILABLE_MESSAGE = "Suggested tasks are not available in this session.";

const SUGGEST_TASK_DESCRIPTION = [
  "Suggests a separate follow-up task to the user. It appears as a chip under this turn with Start task and Dismiss; nothing starts unless the user presses Start task.",
  "",
  "- Use it for worthwhile work outside the current request that you noticed in passing (dead code, a missing test, a stale document, a confirmed bug), not for the next step of the current task.",
  "- The prompt must stand alone: the new task cannot see this conversation, so include file paths and the context needed to act.",
  `- Keep the returned suggestionId; call ${DISMISS_SUGGESTED_TASK_TOOL_NAME} with it if the suggestion becomes unnecessary (for example because you fixed it here).`,
  "- Continue your current work after suggesting.",
].join("\n");

const DISMISS_SUGGESTED_TASK_DESCRIPTION = [
  `Withdraws a suggestion you made with ${SUGGEST_TASK_TOOL_NAME} that is no longer useful, for example because it was fixed in this task or a better suggestion replaces it.`,
  "",
  "- Only suggestions of this task can be withdrawn. A suggestion the user already started or dismissed stays as it is.",
].join("\n");

const suggestTaskHandler: ToolHandler = async (input, context) => {
  const parsed = SuggestTaskInputSchema.parse(input);
  const port = context.suggestedTaskPort;
  if (!port) {
    return {
      status: "unavailable",
      title: parsed.title,
      error: UNAVAILABLE_MESSAGE,
    } satisfies SuggestTaskOutput;
  }
  try {
    const result = await port.suggest({
      sessionId: String(context.sessionId),
      toolCallId: String(context.toolCallId),
      title: parsed.title,
      prompt: parsed.prompt,
      reason: parsed.reason,
      abortSignal: context.abortSignal,
    });
    return {
      status: "suggested",
      suggestionId: result.suggestionId,
      title: parsed.title,
    } satisfies SuggestTaskOutput;
  } catch (error) {
    if (context.abortSignal.aborted) throw error;
    return {
      status: error instanceof SuggestedTaskUnavailableError ? "unavailable" : "failed",
      title: parsed.title,
      error: error instanceof Error ? error.message : String(error),
    } satisfies SuggestTaskOutput;
  }
};

const dismissSuggestedTaskHandler: ToolHandler = async (input, context) => {
  const parsed = DismissSuggestedTaskInputSchema.parse(input);
  const port = context.suggestedTaskPort;
  if (!port) {
    return {
      status: "unavailable",
      suggestionId: parsed.suggestionId,
      error: UNAVAILABLE_MESSAGE,
    } satisfies DismissSuggestedTaskOutput;
  }
  try {
    const result = await port.dismiss({
      sessionId: String(context.sessionId),
      suggestionId: parsed.suggestionId,
      ...(parsed.reason ? { reason: parsed.reason } : {}),
      abortSignal: context.abortSignal,
    });
    return {
      status: result.status,
      suggestionId: parsed.suggestionId,
    } satisfies DismissSuggestedTaskOutput;
  } catch (error) {
    if (context.abortSignal.aborted) throw error;
    return {
      status: error instanceof SuggestedTaskUnavailableError ? "unavailable" : "failed",
      suggestionId: parsed.suggestionId,
      error: error instanceof Error ? error.message : String(error),
    } satisfies DismissSuggestedTaskOutput;
  }
};

export function formatSuggestTaskModelContent(output: unknown): ModelMessageContent {
  const parsed = SuggestTaskOutputSchema.safeParse(output);
  if (!parsed.success) return `${SUGGEST_TASK_TOOL_NAME} returned an invalid result.`;
  const data = parsed.data;
  if (data.status === "suggested") {
    return `Suggested task "${data.title}" is shown to the user (suggestionId: ${data.suggestionId}). It starts only if the user presses Start task. Continue with the current work.`;
  }
  return `${SUGGEST_TASK_TOOL_NAME} ${data.status === "unavailable" ? "is unavailable" : "failed"}: ${data.error ?? "unknown error"}`;
}

export function formatDismissSuggestedTaskModelContent(output: unknown): ModelMessageContent {
  const parsed = DismissSuggestedTaskOutputSchema.safeParse(output);
  if (!parsed.success) return `${DISMISS_SUGGESTED_TASK_TOOL_NAME} returned an invalid result.`;
  const data = parsed.data;
  switch (data.status) {
    case "dismissed":
      return `Suggestion ${data.suggestionId} was withdrawn.`;
    case "already_closed":
      return `Suggestion ${data.suggestionId} was already started or dismissed; nothing changed.`;
    case "not_found":
      return `No suggestion ${data.suggestionId} exists in this task.`;
    default:
      return `${DISMISS_SUGGESTED_TASK_TOOL_NAME} ${data.status === "unavailable" ? "is unavailable" : "failed"}: ${data.error ?? "unknown error"}`;
  }
}

function suggestedTaskEntryBase(name: string) {
  return {
    resultBudget: {
      maxInlineBytes: SUGGESTED_TASK_MODEL_BYTES,
      maxModelBytes: SUGGESTED_TASK_MODEL_BYTES,
      strategy: "truncate" as const,
      preview: { maxBytes: SUGGESTED_TASK_MODEL_BYTES, direction: "head" as const },
    },
    timeout: {
      kind: "timed" as const,
      defaultMs: SUGGESTED_TASK_TIMEOUT_MS,
      maxMs: SUGGESTED_TASK_TIMEOUT_MS,
      allowCallOverride: false,
    },
    cancellation: {
      supported: true,
      cleanup: "none" as const,
      userVisibleMessage: `${name} was cancelled`,
    },
    trace: {
      required: true as const,
      propagateToAdapters: false,
      recordInput: "summary" as const,
      recordOutput: "summary" as const,
    },
  };
}

export const suggestTaskToolEntry: ToolEntry = {
  capability: "Suggest a separate follow-up task that the user can start or dismiss",
  metadata: {
    name: SUGGEST_TASK_TOOL_NAME,
    description: SUGGEST_TASK_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: SUGGESTED_TASK_TIMEOUT_MS,
    maxOutputBytes: SUGGESTED_TASK_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: suggestTaskHandler,
  formatModelContent: formatSuggestTaskModelContent,
  inputSchema: SuggestTaskInputJsonSchema,
  outputSchema: SuggestTaskOutputJsonSchema,
  runtimeInputSchema: SuggestTaskInputSchema,
  runtimeOutputSchema: SuggestTaskOutputSchema,
  permission: {
    permission: "session.suggestTask",
    reason: "SuggestTask only stores a suggestion the user must start themselves",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  ...suggestedTaskEntryBase(SUGGEST_TASK_TOOL_NAME),
};

export const dismissSuggestedTaskToolEntry: ToolEntry = {
  capability: "Withdraw a follow-up task suggestion this task made",
  metadata: {
    name: DISMISS_SUGGESTED_TASK_TOOL_NAME,
    description: DISMISS_SUGGESTED_TASK_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: SUGGESTED_TASK_TIMEOUT_MS,
    maxOutputBytes: SUGGESTED_TASK_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: dismissSuggestedTaskHandler,
  formatModelContent: formatDismissSuggestedTaskModelContent,
  inputSchema: DismissSuggestedTaskInputJsonSchema,
  outputSchema: DismissSuggestedTaskOutputJsonSchema,
  runtimeInputSchema: DismissSuggestedTaskInputSchema,
  runtimeOutputSchema: DismissSuggestedTaskOutputSchema,
  permission: {
    permission: "session.suggestTask",
    reason: "DismissSuggestedTask only withdraws a suggestion of this task",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  ...suggestedTaskEntryBase(DISMISS_SUGGESTED_TASK_TOOL_NAME),
};
