import { OPENCODE_TASK_METHOD, OPENCODE_TASK_STREAM_LIFETIME_MS, OPENCODE_TASK_STREAM_SETTLEMENT_MS, OPENCODE_TASK_OPERATION_TIMEOUT_MS, openCodeTaskResponseSchema, type OpenCodeTaskTransport } from "@orvlet/shared/opencode-server";
import type { OrvletWorkspaceRef } from "@orvlet/shared";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
/** Every request uses the app's frozen session/workspace, never the active UI tab. */
export function createProtocolOpenCodeTaskTransport(context: OrvletProtocolAgentServerContext, workspace: OrvletWorkspaceRef, sessionId: string): OpenCodeTaskTransport {
  return { request: (command, signal) => context.requestClient(OPENCODE_TASK_METHOD, { workspace, sessionId, command }, openCodeTaskResponseSchema, { signal, timeoutMs: command.op === "next" ? OPENCODE_TASK_STREAM_LIFETIME_MS + OPENCODE_TASK_STREAM_SETTLEMENT_MS : OPENCODE_TASK_OPERATION_TIMEOUT_MS }) };
}
