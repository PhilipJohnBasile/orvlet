import { buildMcpElicitationForm, validateMcpElicitationContent, MCP_ELICITATION_TOOL_NAME } from "@orvlet/shared/mcp-elicitation";
import { SessionEventType, type PermissionBrokerRequest, type CollaborationMode } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ExternalAgentTimelineContext } from "./external-agent-timeline-types.js";
/** Reuse the existing interactive form and permission broker; a plain Allow never answers a question. */
export async function requestExternalAgentForm(runtime: AgentRuntimeInternal, context: ExternalAgentTimelineContext, request: { message: string; schema: unknown }, signal: AbortSignal, emit: (type: SessionEventType, payload: unknown) => Promise<void>) {
  const form = buildMcpElicitationForm({ serverName: context.agentTitle, message: request.message, requestedSchema: request.schema });
  const requestId = `opencode_form_${crypto.randomUUID()}`;
  const input = { mcpElicitation: form };
  const reason = `${context.agentTitle} asks you a question.`;
  const base = { requestId, toolCallId: requestId, toolName: MCP_ELICITATION_TOOL_NAME, input, reason, riskLevel: "low" as const, suggestedPermissionUpdates: [], optionsPolicy: "no-always-allow" as const };
  await emit(SessionEventType.PermissionRequested, { ...base, feedbackSupported: false });
  let content: Record<string, unknown> | undefined;
  try {
    const result = await runtime.permissionBroker.requestPermission({ ...base, toolCallId: requestId as PermissionBrokerRequest["toolCallId"], sessionId: runtime.sessionId, turnId: context.turnId, traceId: context.traceContext.traceId, mode: runtime.getMode() as CollaborationMode, ruleId: "external-agent-form", requestedAt: new Date() }, { signal });
    if (!signal.aborted && result.decision === "modify" && typeof result.modifiedInput === "object" && result.modifiedInput !== null) {
      const answer = result.modifiedInput as { action?: unknown; content?: unknown };
      if (answer.action === "accept") {
        const valid = validateMcpElicitationContent(form.fields, answer.content);
        if (valid.ok) content = valid.content;
      }
    }
  } finally {
    await emit(SessionEventType.PermissionResolved, { requestId, toolCallId: requestId, decision: content ? "allow" : "deny", reason: content ? "Answered" : "Question declined or cancelled" });
  }
  return content;
}
