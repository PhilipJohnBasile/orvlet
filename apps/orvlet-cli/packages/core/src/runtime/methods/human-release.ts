// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The human release behind `world.gate` (specs/workflow-approval-gates.md): a permission request that only a
// person can answer in the task's approval panel. The agent has no tool that resolves it.

import { SessionEventType, getCurrentTraceContext } from "../deps.js";
import type { CollaborationMode, PermissionBrokerRequest, ToolCallId, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

export const WORKFLOW_RELEASE_TOOL_NAME = "WorkflowRelease";

/** Asks the person to release a step's output; true only when they allow it. Never throws for a denial. */
export async function requestHumanRelease(
  this: AgentRuntimeInternal,
  input: { step: string; summary: string },
  options?: { abortSignal?: AbortSignal; traceContext?: TraceContext },
): Promise<boolean> {
  const traceContext = options?.traceContext ?? getCurrentTraceContext() ?? this.rootTraceContext;
  const requestId = `wfgate_${crypto.randomUUID()}`;
  const toolCallId = requestId as ToolCallId;
  const reason = `Release the output of "${input.step}" to the steps that use it?`;
  const toolInput = { step: input.step, summary: input.summary };
  await this.appendEvent(
    this.createEvent(
      SessionEventType.PermissionRequested,
      {
        requestId,
        toolCallId,
        toolName: WORKFLOW_RELEASE_TOOL_NAME,
        riskLevel: "medium",
        reason,
        input: toolInput,
        suggestedPermissionUpdates: [],
        optionsPolicy: "no-always-allow",
        feedbackSupported: false,
      },
      traceContext,
    ),
    traceContext,
  );
  let allowed = false;
  let resolution = "Denied";
  try {
    const request: PermissionBrokerRequest = {
      requestId,
      sessionId: this.sessionId,
      traceId: traceContext.traceId,
      toolCallId,
      toolName: WORKFLOW_RELEASE_TOOL_NAME,
      input: toolInput,
      mode: this.getMode() as CollaborationMode,
      ruleId: "workflow-human-gate",
      reason,
      riskLevel: "medium",
      suggestedPermissionUpdates: [],
      optionsPolicy: "no-always-allow",
      requestedAt: new Date(),
    };
    const result = await this.permissionBroker.requestPermission(request, { signal: options?.abortSignal });
    allowed = result.decision === "allow";
    resolution = allowed ? "Released" : (result.reason ?? "Denied");
  } catch {
    resolution = options?.abortSignal?.aborted ? "Cancelled" : "The release request failed.";
  }
  await this.appendEvent(
    this.createEvent(
      SessionEventType.PermissionResolved,
      { requestId, toolCallId, decision: allowed ? "allow" : "deny", reason: resolution },
      traceContext,
    ),
    traceContext,
  );
  return allowed;
}
