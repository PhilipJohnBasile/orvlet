import { persistExternalAgentElicitation, supersedeExternalAgentElicitation, retainedElicitationInput } from "./external-agent-elicitation-persistence.js";
import {
  SessionEventType,
  type CollaborationMode,
  type PermissionBrokerRequest,
} from "../deps.js";
import type {
  ExternalAgentElicitationAnswer,
  ExternalAgentElicitationRequest,
  ExternalAgentPermissionAnswer,
  ExternalAgentPermissionRequest,
} from "@orvlet/contracts";
import {
  ACP_ELICITATION_TOOL_NAME,
  buildMcpElicitationForm,
  buildMcpElicitationUrl,
} from "@orvlet/shared/mcp-elicitation";
import { isCursorReadOnlyToolKind } from "@orvlet/shared/cursor-local";
import { AGENT_ALLOW_ALWAYS_REASON } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ToolRow, ExternalAgentTimelineContext } from "./external-agent-timeline-types.js";

const READ_KINDS: ReadonlySet<string> = new Set(["read", "search", "think"]);
const EDIT_KINDS: ReadonlySet<string> = new Set(["edit", "delete", "move"]);
const MODE_NAMES: Record<string, string> = { edit: "Edit automatically", auto: "Auto", yolo: "Full access", turbo: "Full access" };

/**
 * Row 3098 (opt-in): the answer the task's permission mode gives without asking, or undefined to ask.
 * Reads never wait; Edit automatically answers edit kinds; Auto and Full access answer everything.
 * Only a one-time allow is ever chosen on the user's behalf. Ask and Plan always ask.
 */
export function modeAnswerFor(mode: string, kind: string): { answer: "allow_once"; label?: string } | undefined {
  if (READ_KINDS.has(kind)) return { answer: "allow_once" };
  if (mode === "edit") return EDIT_KINDS.has(kind) ? { answer: "allow_once", label: MODE_NAMES.edit! } : undefined;
  if (mode === "auto" || mode === "yolo" || mode === "turbo") return { answer: "allow_once", label: MODE_NAMES[mode]! };
  return undefined;
}

const TYPED_FEEDBACK_MARKER = "the user said:\n";

/** The text the user typed with a denial (the broker appends it after a fixed marker), if any. */
function typedDenialFeedback(reason: string | undefined): string | undefined {
  const at = reason?.indexOf(TYPED_FEEDBACK_MARKER) ?? -1;
  if (!reason || at < 0) return undefined;
  const text = reason.slice(at + TYPED_FEEDBACK_MARKER.length).trim();
  return text ? text.slice(0, 500) : undefined;
}

export async function requestExternalAgentPermission(
  runtime: AgentRuntimeInternal,
  context: ExternalAgentTimelineContext,
  row: ToolRow | undefined,
  request: ExternalAgentPermissionRequest,
  signal: AbortSignal,
  emit: (type: SessionEventType, payload: unknown) => Promise<void>,
  notice: (message: string) => void,
): Promise<ExternalAgentPermissionAnswer> {
    const executionRole = runtime.externalAgent?.binding().executionRole;
    if (executionRole === "text-only") return "reject";
    if (executionRole === "read-only" && !isCursorReadOnlyToolKind(request.toolCall.kind)) {
      notice(`Blocked by Orvlet read-only boundary: "${request.toolCall.title}" (${request.toolCall.kind}) is not a read-only tool.`);
      return "reject";
    }
    if (!row || signal.aborted) return "cancelled";
    if (request.hasAllowOnce && context.followsPermissionMode && (await context.followsPermissionMode().catch(() => false))) {
      const byMode = modeAnswerFor(context.permissionMode ?? String(runtime.getMode()), request.toolCall.kind);
      if (byMode) {
        if (byMode.label) notice(`${context.agentTitle}: approved "${request.toolCall.title}" automatically (${byMode.label}).`);
        return byMode.answer;
      }
    }
    const requestId = `perm_${crypto.randomUUID()}`;
    const reason = `${context.agentTitle} asks for approval.`;
    await emit(SessionEventType.PermissionRequested, {
      requestId,
      toolCallId: row.id,
      toolName: row.toolName,
      riskLevel: "high",
      reason,
      input: row.input,
      suggestedPermissionUpdates: [],
      // "Always" is offered only when the agent itself sent that option (row 3098).
      optionsPolicy: request.hasAllowAlways ? "agent-allow-always" : "no-always-allow",
      // Written feedback is offered only for an agent that accepts it with a denial.
      feedbackSupported: request.denyFeedback !== undefined,
    });
    let decision: "allow" | "deny" = "deny";
    let always = false;
    let resolutionReason = "Denied";
    try {
      const brokerRequest: PermissionBrokerRequest = {
        requestId,
        sessionId: runtime.sessionId,
        turnId: context.turnId,
        traceId: context.traceContext.traceId,
        toolCallId: row.id as PermissionBrokerRequest["toolCallId"],
        toolName: row.toolName,
        input: row.input,
        mode: (context.permissionMode ?? runtime.getMode()) as CollaborationMode,
        ruleId: "external-agent",
        reason,
        riskLevel: "high",
        suggestedPermissionUpdates: [],
        optionsPolicy: request.hasAllowAlways ? "agent-allow-always" : "no-always-allow",
        requestedAt: new Date(),
      };
      const result = await runtime.permissionBroker.requestPermission(brokerRequest, { signal });
      // Only a plain one-time allow counts; "always" grants cannot be offered for external agents.
      if (result.decision === "allow") {
        decision = "allow";
        always = request.hasAllowAlways === true && result.reason === AGENT_ALLOW_ALWAYS_REASON;
        resolutionReason = always ? "Approved always (the agent's own option)" : "Approved once";
      } else {
        resolutionReason = result.reason ?? "Denied";
        const typed = request.denyFeedback ? typedDenialFeedback(result.reason) : undefined;
        if (typed) request.denyFeedback?.(typed);
      }
    } catch {
      resolutionReason = signal.aborted ? "Cancelled" : "The approval request failed.";
    }
    await emit(SessionEventType.PermissionResolved, {
      requestId,
      toolCallId: row.id,
      decision,
      reason: resolutionReason,
    });
    if (signal.aborted) return "cancelled";
    if (decision === "deny") return "reject";
    if (!request.hasAllowOnce) {
      notice(`${context.agentTitle} did not offer a one-time approval, so the step was not approved.`);
      return "cancelled";
    }
    return always ? "allow_always" : "allow_once";
}

/**
 * An external ACP agent's `elicitation/create` (specs/external-agents.md, row 3105). The form or URL
 * shape, validation and desktop interaction are the MCP elicitation ones; the source label says the
 * requesting agent. Nothing but the user's explicit action answers it.
 */
export async function requestExternalAgentElicitation(
  runtime: AgentRuntimeInternal,
  context: ExternalAgentTimelineContext,
  request: ExternalAgentElicitationRequest,
  signal: AbortSignal,
  emit: (type: SessionEventType, payload: unknown) => Promise<void>,
  notice: (message: string) => void,
): Promise<ExternalAgentElicitationAnswer> {
  if (signal.aborted) return { action: "cancel" };
  let input: Record<string, unknown>;
  try {
    input =
      request.mode === "form"
        ? {
            mcpElicitation: buildMcpElicitationForm({
              serverName: context.agentTitle,
              message: request.message,
              requestedSchema: request.requestedSchema,
              source: "agent",
              ...(request.presentation ? { presentation: request.presentation } : {}),
            }),
          }
        : {
            mcpElicitationUrl: buildMcpElicitationUrl({
              serverName: context.agentTitle,
              message: request.message,
              url: request.url,
              elicitationId: request.elicitationId,
              source: "agent",
            }),
          };
  } catch {
    notice(`${context.agentTitle} sent a question Orvlet cannot show; it was cancelled.`);
    return { action: "cancel" };
  }
  const requestId = `acp_elicitation_${crypto.randomUUID()}`;
  const toolCallId = requestId;
  const reason =
    request.mode === "form"
      ? `${context.agentTitle} asks you a question.`
      : `${context.agentTitle} asks you to open a link.`;
  const persisted = { requestId, toolCallId, input, request, created: Date.now() };
  await persistExternalAgentElicitation(runtime, context, { ...persisted, pending: true });
  for (const previousId of await supersedeExternalAgentElicitation(runtime, request)) {
    await emit(SessionEventType.PermissionResolved, { requestId: previousId, toolCallId: previousId, decision: "deny", reason: "Reissued by the agent; answer the current request." });
  }
  const requestedPayload = {
    requestId,
    toolCallId,
    toolName: ACP_ELICITATION_TOOL_NAME,
    riskLevel: "low",
    reason,
    input,
    suggestedPermissionUpdates: [],
    optionsPolicy: "no-always-allow",
    feedbackSupported: false,
  };
  await emit(SessionEventType.PermissionRequested, requestedPayload);
  let action: "accept" | "decline" | "cancel" = "cancel";
  let content: Record<string, unknown> | undefined;
  try {
    const brokerRequest: PermissionBrokerRequest = {
      requestId,
      sessionId: runtime.sessionId,
      turnId: context.turnId,
      traceId: context.traceContext.traceId,
      toolCallId: toolCallId as PermissionBrokerRequest["toolCallId"],
      toolName: ACP_ELICITATION_TOOL_NAME,
      input,
      mode: (context.permissionMode ?? runtime.getMode()) as CollaborationMode,
      ruleId: "external-agent-elicitation",
      reason,
      riskLevel: "low",
      suggestedPermissionUpdates: [],
      optionsPolicy: "no-always-allow",
      requestedAt: new Date(),
    };
    const result = await runtime.permissionBroker.requestPermission(brokerRequest, { signal });
    if (result.decision === "modify") {
      const answer =
        typeof result.modifiedInput === "object" && result.modifiedInput !== null
          ? (result.modifiedInput as Record<string, unknown>)
          : {};
      if (answer.action === "accept") {
        action = "accept";
        if (typeof answer.content === "object" && answer.content !== null) {
          content = answer.content as Record<string, unknown>;
        }
      } else if (answer.action === "decline") {
        action = "decline";
      } else {
        action = "cancel";
      }
    } else {
      action = "cancel";
    }
  } catch {
    action = "cancel";
  }
  if (signal.aborted) action = "cancel";
  if (action === "cancel") {
    // Losing the request's process is not a user decline. Retain the question, never its answer.
    await emit(SessionEventType.PermissionRequested, { ...requestedPayload, input: retainedElicitationInput(input) });
    return { action: "cancel" };
  }
  await persistExternalAgentElicitation(runtime, context, { ...persisted, pending: false });
  await emit(SessionEventType.PermissionResolved, {
    requestId,
    toolCallId,
    decision: action === "accept" ? "allow" : "deny",
    reason:
      action === "accept"
        ? "Answered"
        : action === "decline"
          ? "Declined"
          : "Cancelled",
  });
  if (action === "accept") return { action, content: content ?? {} };
  return { action };
}
