// Asks that widen the command sandbox for one command or one turn (specs/command-sandbox.md, "Asking
// to run outside the sandbox"; specs/request-permissions-tool.md). They go through the same broker
// as tool approvals, in the task that asked, with the options policy `sandbox-escalation` (Allow
// once and Deny only). Modes, project rules, hooks and the approval reviewer never answer them.

import type { PermissionBrokerRequest, TraceContext } from "@orvlet/contracts";
import type { ExecutableToolCall, SandboxEscalationApprovalPort } from "../types.js";
import { resolveApprovalControls } from "./approval-controls.js";
import { emitPermissionRequested, emitPermissionResolved } from "./events.js";
import type { ToolExecutorDeps } from "./types.js";

export const SANDBOX_ESCALATION_RULE_ID = "sandbox.escalation";

const identityProjection = <T,>(value: T): T => value;

export function createSandboxEscalationApprovalPort(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  traceContext: TraceContext,
  projectSecretData: <T>(value: T) => T = identityProjection,
): SandboxEscalationApprovalPort {
  return {
    async ask(request, signal) {
      // Declined automatically when the user chose so for leaving the sandbox (specs/approval-controls.md).
      if ((await resolveApprovalControls(deps)).autoReject.has("sandbox-escalation")) {
        deps.logger?.info("Sandbox escalation declined automatically", {
          event: "tool.permission.auto_rejected",
          kind: "sandbox-escalation",
          module: "core.tool.executor",
          status: "failed",
          toolCallId: toolCall.id,
          toolName: request.toolName,
        });
        return false;
      }
      const requestId = `perm_${crypto.randomUUID()}`;
      const call: ExecutableToolCall = { ...toolCall, name: request.toolName };
      // One projected display action feeds both the event (and its digest) and the broker.
      const displayInput = projectSecretData(request.input);
      const displayReason = projectSecretData(request.reason);
      await emitPermissionRequested(
        deps,
        call,
        displayInput,
        requestId,
        "high",
        displayReason,
        [],
        traceContext,
        { optionsPolicy: "sandbox-escalation" },
      );
      let allowed = false;
      let resolutionReason = "Denied";
      try {
        const result = await deps.permissionBroker.requestPermission(
          {
            input: displayInput,
            mode: deps.getMode(),
            reason: displayReason,
            requestId,
            requestedAt: new Date(),
            riskLevel: "high",
            ruleId: SANDBOX_ESCALATION_RULE_ID,
            sessionId: deps.sessionId,
            suggestedPermissionUpdates: [],
            optionsPolicy: "sandbox-escalation",
            toolCallId: toolCall.id as PermissionBrokerRequest["toolCallId"],
            toolName: request.toolName,
            traceId: traceContext.traceId,
            turnId: traceContext.turnId ?? deps.turnId,
          },
          { signal, timeoutMs: deps.permissionTimeoutMs },
        );
        // Only an explicit allow counts; whatever else the answer carries is ignored (no rules).
        allowed = result.decision === "allow";
        resolutionReason = allowed ? "Approved once" : (result.reason ?? "Denied");
      } catch (error) {
        allowed = false;
        resolutionReason = signal.aborted
          ? "Cancelled"
          : error instanceof Error
            ? error.message
            : "The approval request failed.";
      }
      await emitPermissionResolved(
        deps,
        call,
        requestId,
        {
          decision: allowed ? "allow" : "deny",
          reason: projectSecretData(resolutionReason),
          resolvedAt: new Date(),
        },
        traceContext,
      );
      return allowed;
    },
  };
}
