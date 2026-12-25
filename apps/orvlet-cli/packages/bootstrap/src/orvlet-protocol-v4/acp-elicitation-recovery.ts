// Recover only unanswered, branch-anchored requests; the live registry remains the answer authority.
import { ACP_ELICITATION_SESSION_ENTRY_TYPE, SessionEventType, type MessageWithParts, type SessionEntryInfo, type SessionEvent } from "@orvlet/contracts";
import { ACP_ELICITATION_TOOL_NAME, mcpElicitationFormSchema, mcpElicitationUrlSchema } from "@orvlet/shared/mcp-elicitation";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function recoverExternalAgentElicitations(input: {
  sessionId: string; entries: readonly SessionEntryInfo[]; messages: readonly MessageWithParts[];
  memoryEvents: readonly SessionEvent[];
}): SessionEvent[] {
  const events: SessionEvent[] = [];
  const known = new Set(input.memoryEvents.flatMap((event) => {
    if (event.type !== SessionEventType.PermissionRequested && event.type !== SessionEventType.PermissionResolved) return [];
    return [record(event.payload).requestId];
  }));
  for (const entry of input.entries) {
    if (entry.type !== ACP_ELICITATION_SESSION_ENTRY_TYPE || entry.sessionID !== input.sessionId) continue;
    const data = record(entry.data);
    if (data.version !== 1 || data.pending !== true || typeof data.requestId !== "string" || known.has(data.requestId)) continue;
    if (typeof data.toolCallId !== "string" || typeof data.turnId !== "string" || typeof data.agentTitle !== "string") continue;
    const anchor = input.messages.find((message) => message.info.id === data.anchorMessageId && message.info.role === "user" && message.info.sessionID === input.sessionId);
    if (!anchor || anchor.info.anchor?.turnId !== data.turnId) continue;
    const request = record(data.input);
    const form = mcpElicitationFormSchema.safeParse(request.mcpElicitation);
    const url = mcpElicitationUrlSchema.safeParse(request.mcpElicitationUrl);
    if (form.success === url.success) continue;
    events.push({
      id: `recovered:${entry.id}`, sessionId: input.sessionId, turnId: data.turnId,
      type: SessionEventType.PermissionRequested, timestamp: new Date(entry.time.created),
      traceId: "acp-elicitation-recovery", sequenceNumber: 0,
      payload: {
        requestId: data.requestId, toolCallId: data.toolCallId, toolName: ACP_ELICITATION_TOOL_NAME,
        riskLevel: "low", reason: `${data.agentTitle} has an unanswered question.`,
        input: form.success ? { mcpElicitation: { ...form.data, source: "agent", recovery: "awaiting-reissue" } } : { mcpElicitationUrl: { ...url.data, source: "agent", recovery: "awaiting-reissue" } },
        suggestedPermissionUpdates: [], optionsPolicy: "no-always-allow", feedbackSupported: false,
      },
    } as SessionEvent);
    known.add(data.requestId);
  }
  return events;
}
