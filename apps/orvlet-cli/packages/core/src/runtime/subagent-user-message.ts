// A message the user sends to one of this task's subagents from the desktop roster
// (specs/agent-teams.md, "Subagent roster actions"). It takes the same path as the model's
// SendMessage: a running agent is steered, a finished or stopped one is resumed in the background
// from its stored transcript. It never changes the task's permission mode or approvals.
import { randomUUID } from "node:crypto";
import type { TraceContext } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "./internal.js";
import type { SubagentUserMessageRejection, SubagentUserMessageResult } from "./runtime-method-types.js";
export type { SubagentUserMessageRejection, SubagentUserMessageResult } from "./runtime-method-types.js";

export const SUBAGENT_USER_MESSAGE_MAX_CHARS = 8000;
export const SUBAGENT_USER_MESSAGE_SUMMARY = "Message from the user";

export async function sendUserMessageToSubagent(
  runtime: AgentRuntimeInternal,
  input: { childSessionId: string; message: string; traceContext?: TraceContext },
): Promise<SubagentUserMessageResult> {
  const text = input.message.trim();
  if (!text) return { ok: false, reason: "empty_message", message: "The message is empty." };
  if (text.length > SUBAGENT_USER_MESSAGE_MAX_CHARS) {
    return {
      ok: false,
      reason: "message_too_long",
      message: `The message is longer than ${SUBAGENT_USER_MESSAGE_MAX_CHARS} characters.`,
    };
  }
  const port = runtime.subagentPort;
  if (!port?.sendMessage) {
    return { ok: false, reason: "unsupported", message: "This task cannot message its subagents." };
  }
  const task = Object.values(runtime.runtimeTaskRegistry.all()).find(
    (candidate) =>
      candidate.type === "local_agent" && String(candidate.childSessionId ?? "") === input.childSessionId,
  );
  if (!task) {
    return {
      ok: false,
      reason: "not_found",
      message: "This subagent is not tracked by the task's runtime (for example after the task was reopened).",
    };
  }
  const trace = input.traceContext ?? runtime.rootTraceContext;
  const result = await port.sendMessage({
    sessionId: runtime.sessionId,
    parentToolCallId: `user_message_${randomUUID()}`,
    to: task.taskId,
    summary: SUBAGENT_USER_MESSAGE_SUMMARY,
    message: text,
    workingDirectory: runtime.workingDirectory,
    workspaceRoot: runtime.workspaceRoot,
    trace,
  });
  if (result.status !== "success" || !result.delivery) {
    return {
      ok: false,
      reason: "delivery_failed",
      message: result.error ?? result.message ?? "The message could not be delivered.",
    };
  }
  return {
    ok: true,
    delivery: result.delivery,
    agentId: result.agentId ?? task.agentId,
    childSessionId: input.childSessionId,
  };
}
