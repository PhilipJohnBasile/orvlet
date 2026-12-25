import { currentAiCapabilities } from "./methods/ai-runs.js";
import { deniedActionRegistryFor } from "./denied-action-registry.js";
export { deniedActionRegistryFor } from "./denied-action-registry.js";
// One fresh retry of a user-denied action, runtime side (specs/denied-action-retry.md). The session
// runtime owns the in-memory registry; the retry command admits one entry (consuming it), then a turn
// runs exactly the recorded action once under a fresh call id before the model is asked, and the
// model receives the result as a reminder. The one-use approval is revoked when the turn ends.

import {
  SessionEventType,
  type DeniedActionRetryAdmittedPayload,
  type ToolCall,
  type ToolCallId,
  type TraceContext,
} from "@orvlet/contracts";
import { systemReminderAttachmentEntry } from "../agent/message-history.js";
import {
  type AdmittedDeniedActionRetry,
} from "../permission/denied-action-retry.js";
import { createMessageId } from "./deps.js";
import { stringifyToolResultOutput } from "./helpers/index.js";
import type { AgentRuntimeInternal } from "./internal.js";
import { beginShellOnlyCommandRow, finishShellOnlyCommandRow } from "./methods/composer-shell-row.js";
import type { TurnResult } from "./types.js";
import type { DeniedActionRetryTurnOptions } from "./runtime-method-types.js";
export type { DeniedActionRetryTurnOptions } from "./runtime-method-types.js";

const RESULT_MAX_CHARS = 30_000;
/** A retry that cannot be admitted; nothing ran. */
export class DeniedActionRetryRefusedError extends Error {
  constructor(
    readonly reason: "unknown" | "changed" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "DeniedActionRetryRefusedError";
  }
}

/** The visible user message of the retry turn. */
export function deniedActionRetryMessage(retry: Pick<AdmittedDeniedActionRetry, "toolName" | "toolCallId">): string {
  return `Retry once: ${retry.toolName} (call ${retry.toolCallId}). I approved this one retry.`;
}

/**
 * Consumes the recorded denial (at most one admission per denied call) and announces the retry.
 * Throws `DeniedActionRetryRefusedError` when nothing may run.
 */
export async function admitDeniedActionRetry(
  this: AgentRuntimeInternal,
  toolCallId: string,
  actionDigest: string,
): Promise<AdmittedDeniedActionRetry> {
  // Subagents and external agents run their own calls; only the task's own executor records denials.
  if (this.config.taskType === "subagent_child" || currentAiCapabilities(this).approvals.kind !== "orvlet") {
    throw new DeniedActionRetryRefusedError("unavailable", "This retry is no longer available.");
  }
  const admission = deniedActionRegistryFor(this).admit(toolCallId, actionDigest);
  if (!admission.ok) {
    throw new DeniedActionRetryRefusedError(
      admission.reason,
      admission.reason === "changed"
        ? "The action changed since it was denied, so nothing was run."
        : "This retry is no longer available.",
    );
  }
  const payload: DeniedActionRetryAdmittedPayload = {
    toolCallId: toolCallId as ToolCallId,
    retryToolCallId: admission.retry.retryToolCallId,
  };
  await this.appendEvent(
    this.createEvent(SessionEventType.DeniedActionRetryAdmitted, payload, this.rootTraceContext),
    this.rootTraceContext,
  );
  this.logger?.info("Denied action retry admitted", {
    event: "tool.permission.retry_admitted",
    module: "core.runtime",
    status: "completed",
    toolCallId,
    toolName: admission.retry.toolName,
  });
  return admission.retry;
}

/** Starts the retry turn; the one-use approval is revoked when it ends, used or not. */
export async function runDeniedActionRetryTurn(
  this: AgentRuntimeInternal,
  retry: AdmittedDeniedActionRetry,
  options: DeniedActionRetryTurnOptions = {},
): Promise<TurnResult> {
  try {
    return await this.executeTurn(deniedActionRetryMessage(retry), undefined, {
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
      ...(options.inputId !== undefined ? { inputId: options.inputId } : {}),
      ...(options.traceContext ? { traceContext: options.traceContext } : {}),
      deniedActionRetry: retry,
    });
  } finally {
    deniedActionRegistryFor(this).revokeApproval(retry.retryToolCallId);
  }
}

function retryResultText(result: Awaited<ReturnType<AgentRuntimeInternal["executeTools"]>>["results"][number] | undefined): string {
  if (!result) return "Not run: the tool did not start.";
  if (result.success) return stringifyToolResultOutput(result);
  const message = result.error?.message ?? stringifyToolResultOutput(result);
  return result.executionStarted ? `Failed: ${message}` : `Not run: ${message}`;
}

/**
 * Runs the recorded action once under the fresh call id through the normal executor (hooks, rules,
 * Plan mode and prompts apply), shows it as its own row and gives the model its result.
 */
export async function runDeniedActionRetryFromTurn(
  runtime: AgentRuntimeInternal,
  retry: AdmittedDeniedActionRetry,
  traceContext: TraceContext,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const toolCall = { id: retry.retryToolCallId, name: retry.toolName, input: retry.input } as ToolCall;
  const startedAt = Date.now();
  let text: string;
  try {
    const schedule = await runtime.scheduleTools([toolCall]);
    const row = await beginShellOnlyCommandRow(runtime, { toolCall, schedule, startedAt, traceContext });
    const { results } = await runtime.executeTools([toolCall], schedule, { signal, traceContext });
    await finishShellOnlyCommandRow(runtime, { messageID: row, toolCall, result: results[0], startedAt, traceContext });
    text = retryResultText(results[0]);
  } catch (error) {
    if (signal.aborted) throw error;
    text = `Not run: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    deniedActionRegistryFor(runtime).revokeApproval(retry.retryToolCallId);
  }
  if (signal.aborted) return;
  const capped = text.length > RESULT_MAX_CHARS ? `${text.slice(0, RESULT_MAX_CHARS)}\n[truncated]` : text;
  const body = [
    `The user approved one retry of the ${retry.toolName} call ${retry.toolCallId} that they had denied.`,
    `Orvlet ran exactly that action again as call ${retry.retryToolCallId}, through the normal rules and approvals.`,
    "Continue the task with this result; do not run the action again unless the user asks.",
    "",
    `## Result of ${retry.toolName} (call ${retry.retryToolCallId})`,
    "",
    capped || "(no output)",
  ].join("\n");
  const entry = systemReminderAttachmentEntry("composer_context", body);
  runtime.messageHistory.addAttachment("composer_context", body, []);
  await runtime.persistSyntheticUserNoticeForSession({
    messageID: createMessageId(),
    sessionId: runtime.sessionId,
    source: "composer_context",
    metadata: { runtimeMessage: entry.metadata },
    text: body,
    traceContext,
  });
}
