// Account steps in a web page stay with the user (specs/browser-account-actions-v153-row-1374.md).
// While a task's node_repl `js` call runs, the trusted browser broker can ask the user about one
// held step through this approver. The ask goes straight to the permission broker, like the command
// sandbox escalation: modes, project rules, site grants, hooks and the approval reviewer (hard
// limit) never answer it; the options are Allow once and Deny only.

import type { PermissionBrokerRequest, TraceContext } from "@orvlet/contracts";
import {
  getBrowserSiteActivity,
  type BrowserAccountActionApprover,
  type BrowserAccountActionPrompt,
} from "../../permission/browser-site-activity.js";
import { NODE_REPL_JS_TOOL_NAME } from "../../permission/browser-site-cell.js";
import type { ExecutableToolCall } from "../types.js";
import { emitPermissionRequested, emitPermissionResolved } from "./events.js";
import type { ToolExecutorDeps } from "./types.js";

export const BROWSER_ACCOUNT_ACTION_TOOL_NAME = "BrowserAccountAction";
export const BROWSER_ACCOUNT_ACTION_RULE_ID = "browser.accountAction";

const KIND_LABELS: Record<string, string> = {
  "password-field": "a password field",
  "verification-code-field": "a verification code field",
  "payment-card-field": "a payment card field",
  "account-form-submit": "a sign-in or account form",
  "page-script-on-account-page": "a page with a password or card field",
};

/** Download and upload steps asked because the user's browser permissions say "Requires approval" (row 1806). */
function isAgentBrowserStep(prompt: BrowserAccountActionPrompt): boolean {
  return prompt.kind === "agent-download" || prompt.kind === "agent-upload";
}

function describe(prompt: BrowserAccountActionPrompt): string {
  if (isAgentBrowserStep(prompt)) {
    const target = prompt.target.trim() ? ` ("${prompt.target.trim()}")` : "";
    return `${prompt.step}${target} on ${prompt.origin}`;
  }
  const target = prompt.target.trim() ? ` ("${prompt.target.trim()}")` : "";
  return `${prompt.step} ${KIND_LABELS[prompt.kind] ?? "an account field"}${target} on ${prompt.origin}`;
}

interface StepRequestSpec {
  toolName: string;
  ruleId: string;
  optionsPolicy: "account-action" | "reviewed-step";
  riskLevel: "medium" | "high";
  reason: string;
  /** The approval reviewer's own approval counts (row 1771); never for account steps. */
  acceptReviewer: boolean;
}

async function requestBrowserStep(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  traceContext: TraceContext,
  prompt: BrowserAccountActionPrompt,
  signal: AbortSignal | undefined,
  spec: StepRequestSpec,
): Promise<{ allowed: boolean; reason: string }> {
  const requestId = `perm_${crypto.randomUUID()}`;
  const input = {
    accountAction: { kind: prompt.kind, origin: prompt.origin, target: prompt.target, step: prompt.step },
  };
  const call: ExecutableToolCall = { ...toolCall, name: spec.toolName };
  await emitPermissionRequested(deps, call, input, requestId, spec.riskLevel, spec.reason, [], traceContext, {
    optionsPolicy: spec.optionsPolicy,
  });
  let allowed = false;
  let resolutionReason = "Denied";
  try {
    const result = await deps.permissionBroker.requestPermission(
      {
        input,
        mode: deps.getMode(),
        reason: spec.reason,
        requestId,
        requestedAt: new Date(),
        riskLevel: spec.riskLevel,
        ruleId: spec.ruleId,
        sessionId: deps.sessionId,
        suggestedPermissionUpdates: [],
        optionsPolicy: spec.optionsPolicy,
        toolCallId: toolCall.id as PermissionBrokerRequest["toolCallId"],
        toolName: spec.toolName,
        traceId: traceContext.traceId,
        turnId: traceContext.turnId ?? deps.turnId,
      },
      { ...(signal ? { signal } : {}), timeoutMs: deps.permissionTimeoutMs },
    );
    // Only an explicit allow counts; rules, site grants or Full access carried by an answer are
    // ignored. An account step is never answered by the reviewer (hard limit); a write step the
    // reviewer approved as low risk counts.
    allowed = result.decision === "allow" && (spec.acceptReviewer || result.reviewerApproval === undefined);
    resolutionReason = allowed ? (result.reviewerApproval ? result.reason ?? "Approved by reviewer" : "Approved once") : (result.reason ?? "Denied");
  } catch (error) {
    allowed = false;
    resolutionReason = signal?.aborted ? "Cancelled" : error instanceof Error ? error.message : "The approval request failed.";
  }
  await emitPermissionResolved(
    deps,
    call,
    requestId,
    { decision: allowed ? "allow" : "deny", reason: resolutionReason, resolvedAt: new Date() },
    traceContext,
  );
  return { allowed, reason: resolutionReason };
}

export const BROWSER_WRITE_ACTION_TOOL_NAME = "BrowserWriteAction";
export const BROWSER_WRITE_ACTION_RULE_ID = "browser.writeAction";

export function createBrowserAccountActionApprover(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  traceContext: TraceContext,
): BrowserAccountActionApprover {
  return {
    get mode() {
      return deps.getMode();
    },
    async ask(prompt, signal) {
      const reason = isAgentBrowserStep(prompt)
        ? `The agent wants to ${describe(prompt)}. Your browser permissions (Settings > Browser) require approval for this: allow this one step or deny it.`
        : `The agent wants to ${describe(prompt)}. Account steps stay with you: allow this one step or deny it.`;
      return (
        await requestBrowserStep(deps, toolCall, traceContext, prompt, signal, {
          toolName: BROWSER_ACCOUNT_ACTION_TOOL_NAME,
          ruleId: BROWSER_ACCOUNT_ACTION_RULE_ID,
          optionsPolicy: "account-action",
          riskLevel: "high",
          reason,
          acceptReviewer: false,
        })
      ).allowed;
    },
    /**
     * The safety reviewer's re-check of one click or typing step on an external page (row 1771): it runs
     * in every permission mode. The reviewer approves a low-risk step, refuses a clear conflict, and
     * escalates the rest to the user (Allow once or Deny).
     */
    async review(prompt, signal) {
      return requestBrowserStep(deps, toolCall, traceContext, prompt, signal, {
        toolName: BROWSER_WRITE_ACTION_TOOL_NAME,
        ruleId: BROWSER_WRITE_ACTION_RULE_ID,
        optionsPolicy: "reviewed-step",
        riskLevel: "medium",
        reason: `The agent wants to ${prompt.step} on ${prompt.origin}. Clicks and typing on outside sites are checked by the safety reviewer, whatever the permission mode.`,
        acceptReviewer: true,
      });
    },
  };
}

/**
 * Registers the approver for the duration of one `js` call (released when the call ends, so a step
 * held after the call has ended is refused instead of asked).
 */
export function registerBrowserAccountActionApprover(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  traceContext: TraceContext,
): (() => void) | undefined {
  if (toolCall.name !== NODE_REPL_JS_TOOL_NAME) return undefined;
  return getBrowserSiteActivity().registerAccountActionApprover(
    String(deps.sessionId),
    createBrowserAccountActionApprover(deps, toolCall, traceContext),
  );
}
