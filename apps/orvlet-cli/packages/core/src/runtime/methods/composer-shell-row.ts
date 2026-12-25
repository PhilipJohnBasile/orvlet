// Shell-only composer messages (specs/composer-context-references.md, "Shell-only messages"): the
// Bash call runs outside any model step, so no assistant message carries it. Before it runs, one
// assistant message hidden from the provider is persisted and the call is scheduled against it, so
// the conversation shows the command, its approval and its output live; afterwards the completed
// (or failed) tool part is persisted, so the row survives reload. The model sees the output only
// through the composer_context reminder.

import { createModelId, createModelProviderId } from "@orvlet/contracts";
import { createMessageId, createPartId } from "../deps.js";
import { PRIVATE_SHELL_MESSAGE_SOURCE, SHELL_ONLY_ROW_SOURCE } from "../../session-context/private-messages.js";
import type { MessageId, ToolCall, ToolExecutionResult, ToolSchedule, TraceContext } from "../deps.js";
import { emptyTokenUsageInfo, stringifyToolResultOutput } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";

/** Persists the carrier message and schedules the call on it; returns the message id. */
export async function beginShellOnlyCommandRow(
  runtime: AgentRuntimeInternal,
  options: { toolCall: ToolCall; schedule: ToolSchedule; startedAt: number; traceContext: TraceContext },
): Promise<MessageId> {
  const messageID = createMessageId();
  if (runtime.sessionStore) {
    const selection = runtime.getSessionModelSelection();
    await runtime.persistMessage(
      {
        id: messageID,
        sessionID: runtime.sessionId,
        role: "assistant",
        time: { created: options.startedAt },
        parentID: runtime.latestConversationMessageId ?? messageID,
        modelId: selection && createModelId(selection.modelId),
        providerId: selection && createModelProviderId(selection.providerId),
        mode: runtime.config.mode ?? "build",
        planEnabled: runtime.getPlanEnabled(),
        agent: runtime.config.agentName ?? "orvlet-agent",
        path: { cwd: runtime.workingDirectory, root: runtime.workspaceRoot },
        cost: 0,
        tokens: emptyTokenUsageInfo(),
        semantics: {
          origin: "agent_runtime",
          kind: "assistant_response",
          // A private `!!` row is private like its message; a `!` row only hides the carrier.
          source: runtime.privateShellCommandActive ? PRIVATE_SHELL_MESSAGE_SOURCE : SHELL_ONLY_ROW_SOURCE,
          uiVisibility: "visible",
          providerVisibility: "hidden",
          transcriptVisibility: "visible",
        },
      },
      options.traceContext,
    );
  }
  await runtime.emitToolScheduledEvents([options.toolCall], options.schedule, messageID, options.traceContext);
  return messageID;
}

/** Persists the finished call as the carrier message's tool part. */
export async function finishShellOnlyCommandRow(
  runtime: AgentRuntimeInternal,
  options: {
    messageID: MessageId;
    toolCall: ToolCall;
    result: ToolExecutionResult | undefined;
    startedAt: number;
    traceContext: TraceContext;
  },
): Promise<void> {
  if (!runtime.sessionStore) return;
  const time = { start: options.startedAt, end: Date.now() };
  const input = (options.toolCall.input ?? {}) as Record<string, unknown>;
  const result = options.result;
  await runtime.persistPart(
    {
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: options.messageID,
      type: "tool",
      callID: options.toolCall.id,
      tool: options.toolCall.name,
      state:
        result?.success === true
          ? {
              status: "completed",
              input,
              output: stringifyToolResultOutput(result),
              title: options.toolCall.name,
              metadata: result.display ? { display: result.display } : {},
              time,
            }
          : {
              status: "error",
              input,
              error: result?.error?.message ?? (result ? stringifyToolResultOutput(result) : "The command did not start."),
              time,
            },
    },
    options.traceContext,
  );
}
