// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { ExternalAgentPort, PermissionBrokerPort, PermissionBrokerRequest } from "@orvlet/contracts";
import { SessionEventType, getCurrentTraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

export interface ExternalAppAction {
  owner: NonNullable<ExternalAgentPort["mcpApps"]>;
  serverName: string;
  toolName: string;
  arguments: Record<string, unknown>;
  signal: AbortSignal;
}

/** Ask the person once, including in Full access. External app tools cannot use the channel relay. */
export async function requestExternalAppApproval(
  runtime: AgentRuntimeInternal, broker: PermissionBrokerPort, action: ExternalAppAction,
): Promise<boolean> {
  const agent = runtime.externalAgent;
  if (!agent || broker.unattended) return false;
  const mode = runtime.getMode();
  const generation = runtime.externalAgentBindingGeneration;
  const branch = runtime.branchGeneration;
  const signal = runtime.shutdownSignal ? AbortSignal.any([action.signal, runtime.shutdownSignal]) : action.signal;
  const current = () =>
    !signal.aborted &&
    !runtime.shuttingDown &&
    runtime.externalAgent === agent &&
    generation === runtime.externalAgentBindingGeneration &&
    runtime.branchGeneration === branch &&
    agent.mcpApps === action.owner &&
    !agent.binding().executionRole &&
    runtime.config?.taskType !== "subagent_child" &&
    !runtime.config?.phoneControl?.localOnly &&
    !runtime.getPlanEnabled() &&
    mode === runtime.getMode() &&
    String(mode) !== "plan";
  if (!current()) return false;
  const trace = getCurrentTraceContext() ?? runtime.rootTraceContext;
  const requestId = `perm_${crypto.randomUUID()}`;
  const toolCallId = requestId as PermissionBrokerRequest["toolCallId"];
  const request = {
    requestId, toolCallId, toolName: "ExternalMcpAppTool",
    reason: `Allow ${agent.title} to call ${action.toolName} on ${action.serverName} once?`,
    input: { agent: agent.agentId, server: action.serverName, tool: action.toolName, arguments: action.arguments },
    suggestedPermissionUpdates: [], optionsPolicy: "no-always-allow" as const,
    riskLevel: "high" as const,
  };
  await runtime.appendEvent(runtime.createEvent(SessionEventType.PermissionRequested, {
    ...request, feedbackSupported: false,
  }, trace), trace);
  let allowed = false;
  try {
    if (current()) {
      const answer = await broker.requestPermission({
        ...request, sessionId: runtime.sessionId, traceId: trace.traceId,
        mode, ruleId: "external-mcp-app", requestedAt: new Date(),
      }, { signal });
      allowed = current() && answer.decision === "allow" && !answer.reviewerApproval &&
        !answer.permissionUpdates?.length && !answer.sessionPermissionUpdates?.length;
    }
  } catch {
    allowed = false;
  }
  if (!runtime.shuttingDown && !runtime.shutdownSignal?.aborted) {
    await runtime.appendEvent(runtime.createEvent(SessionEventType.PermissionResolved, {
      requestId, toolCallId, decision: allowed ? "allow" : "deny",
      reason: allowed ? "Approved once" : "The external app call was not approved.",
    }, trace), trace);
  }
  return allowed && current();
}
