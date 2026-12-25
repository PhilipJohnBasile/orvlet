// Pending questions are session entries; only a fresh live registry entry can receive an answer.
import type { AgentRuntimeInternal } from "../internal.js";
import type { ExternalAgentTimelineContext } from "./external-agent-timeline-types.js";
import { ACP_ELICITATION_SESSION_ENTRY_TYPE, selectActiveConversationBranch, type ExternalAgentElicitationRequest } from "@orvlet/contracts";
import { mcpElicitationFormSchema, mcpElicitationUrlSchema } from "@orvlet/shared/mcp-elicitation";

export async function persistExternalAgentElicitation(
  runtime: AgentRuntimeInternal,
  context: ExternalAgentTimelineContext,
  input: { requestId: string; toolCallId: string; input: Record<string, unknown>; created: number; pending: boolean; request?: ExternalAgentElicitationRequest },
): Promise<void> {
  if (!runtime.sessionStore) return;
  if (!runtime.sessionStore.saveSessionEntry) throw new Error("Pending agent question storage is unavailable.");
  await runtime.sessionStore.saveSessionEntry({
    id: input.requestId, sessionID: runtime.sessionId, type: ACP_ELICITATION_SESSION_ENTRY_TYPE, touchSession: false,
    time: { created: input.created, updated: Date.now() },
    data: {
      version: 1, requestId: input.requestId, toolCallId: input.toolCallId,
      turnId: context.turnId, anchorMessageId: context.userMessageId, agentTitle: context.agentTitle,
      agentId: runtime.externalAgent?.agentId,
      correlation: input.request?.correlation, mode: input.request?.mode,
      elicitationId: input.request?.mode === "url" ? input.request.elicitationId : undefined,
      pending: input.pending, ...(input.pending ? { input: input.input } : {}),
    },
  });
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Reissue never reuses an answer address or compares question text. Ambiguous history stays retained. */
export async function supersedeExternalAgentElicitation(
  runtime: AgentRuntimeInternal, request: ExternalAgentElicitationRequest,
): Promise<string[]> {
  const wire = request.correlation;
  const store = runtime.sessionStore;
  if (!wire || !store?.sessionEntries || !store.saveSessionEntry || !runtime.externalAgent) return [];
  if (request.mode === "form" && !wire.toolCallId) return [];
  const entries = await store.sessionEntries({ sessionID: runtime.sessionId });
  const [session, messages] = await Promise.all([store.getSession(runtime.sessionId), store.messages({ sessionID: runtime.sessionId })]);
  const active = selectActiveConversationBranch(messages, {
    branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: session?.revert?.createdMessageID,
    rewindKeptMessageIds: session?.revert?.keptMessageIDs,
    rewindTargetMessageId: session?.revert?.targetMessageID,
  });
  const matches = entries.filter((entry) => {
    const data = record(entry.data);
    const previous = record(data.correlation);
    const input = record(data.input);
    const valid = request.mode === "form" ? mcpElicitationFormSchema.safeParse(input.mcpElicitation).success : mcpElicitationUrlSchema.safeParse(input.mcpElicitationUrl).success;
    return entry.sessionID === runtime.sessionId && entry.type === ACP_ELICITATION_SESSION_ENTRY_TYPE &&
      data.version === 1 && data.pending === true && typeof data.requestId === "string" &&
      data.requestId === entry.id && active.some((message) => message.info.id === data.anchorMessageId && message.info.role === "user" && message.info.anchor?.turnId === data.turnId) && data.agentId === runtime.externalAgent!.agentId && data.mode === request.mode && valid &&
      typeof previous.connectionId === "string" && previous.connectionId !== wire.connectionId &&
      previous.sessionId === wire.sessionId &&
      (request.mode === "form" ? previous.toolCallId === wire.toolCallId : data.elicitationId === request.elicitationId && (previous.toolCallId ?? null) === (wire.toolCallId ?? null));
  });
  if (matches.length !== 1) return [];
  const entry = matches[0]!;
  const data = record(entry.data);
  await store.saveSessionEntry({ ...entry, touchSession: false, time: { ...entry.time, updated: Date.now() }, data: { ...data, input: undefined, pending: false } });
  return [String(data.requestId)];
}

export function retainedElicitationInput(input: Record<string, unknown>): Record<string, unknown> {
  const form = mcpElicitationFormSchema.safeParse(input.mcpElicitation);
  if (form.success) return { mcpElicitation: { ...form.data, recovery: "awaiting-reissue" } };
  const url = mcpElicitationUrlSchema.parse(input.mcpElicitationUrl);
  return { mcpElicitationUrl: { ...url, recovery: "awaiting-reissue" } };
}
