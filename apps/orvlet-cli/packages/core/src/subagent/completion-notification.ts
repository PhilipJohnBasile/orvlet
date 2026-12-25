import type { ModelUsage } from "@orvlet/contracts";
import { formatTaskNotification } from "../runtime-task/notification.js";

type LocalAgentTaskNotificationStatus = "completed" | "failed" | "stopped";

interface LocalAgentTaskNotificationInput {
  agentId: string;
  agentType: string;
  description: string;
  error?: string;
  outputFile: string;
  parentToolCallId: string;
  result?: string;
  /** The agent ended after being resumed from its stored transcript (row 2404); the summary says so. */
  resumed?: boolean;
  status: LocalAgentTaskNotificationStatus;
  totalDurationMs?: number;
  totalTokens?: number;
  totalToolUseCount?: number;
  usage?: ModelUsage;
}

export function formatLocalAgentTaskNotification(input: LocalAgentTaskNotificationInput): string {
  return formatTaskNotification({
    agentId: input.agentId,
    description: input.description,
    error: input.error,
    outputFile: input.outputFile,
    result: input.result,
    status: input.status,
    subagentType: input.agentType,
    summary: formatLocalAgentNotificationSummary(input),
    taskId: input.agentId,
    taskType: "local_agent",
    toolUseId: input.parentToolCallId,
    usage: {
      durationMs: input.totalDurationMs,
      modelUsage: input.usage,
      toolUseCount: input.totalToolUseCount,
      totalTokens: input.totalTokens,
    },
  });
}

function formatLocalAgentNotificationSummary(
  input: Pick<LocalAgentTaskNotificationInput, "agentType" | "description" | "error" | "resumed" | "status">,
): string {
  const summary = `Agent ${input.agentType} task "${input.description}"${input.resumed ? " (resumed)" : ""} ${input.status}.`;
  const error = input.status === "failed" && input.error?.trim() ? input.error : undefined;
  // Subagent failure summary must be preserved verbatim for display on the agent card.
  // Added directly and <error> the same cause of failure; completed/stopped The document remains unchanged.
  return error ? `${summary} ${error}` : summary;
}
