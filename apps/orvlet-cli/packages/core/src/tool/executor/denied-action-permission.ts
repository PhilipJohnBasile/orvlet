// The permission-flow side of one fresh retry of a user-denied action (specs/denied-action-retry.md):
// recording the user's explicit Deny, and answering exactly one ordinary prompt of the retried
// action with the user's one-use retry approval. Every deny (rules, Plan mode, hooks, private state,
// shell policy) is decided before either function is reached and stays a deny.

import type { PermissionBrokerResult, PermissionOptionsPolicy } from "@orvlet/contracts";
import type { ExecutableToolCall } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";

export interface UserDenialFields {
  deniedByUser?: true;
  retryActionDigest?: string;
}

/**
 * The user answered this request with Deny: record it as retryable once. Only the broker's own
 * answer counts (never a PermissionRequest hook); the broker sets `deniedByUser` for the Deny
 * option only, so Stop, timeouts and unknown answers are not retryable.
 */
export function recordUserDenial(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  executionInput: unknown,
  result: PermissionBrokerResult,
  answeredByBroker: boolean,
): UserDenialFields {
  if (!answeredByBroker || result.decision !== "deny" || result.deniedByUser !== true) return {};
  const action = deps.deniedActions?.record(String(toolCall.id), toolCall.name, executionInput);
  return { deniedByUser: true, ...(action ? { retryActionDigest: action.actionDigest } : {}) };
}

/** The prompt about to be shown is an ordinary approval prompt a one-use retry approval may answer. */
export function isOrdinaryApprovalPrompt(options: {
  optionsPolicy: PermissionOptionsPolicy | undefined;
  alwaysAsk: boolean | undefined;
  special: boolean;
}): boolean {
  if (options.special || options.alwaysAsk === true) return false;
  return options.optionsPolicy === undefined || options.optionsPolicy === "session-always-allow";
}

/**
 * Consumes the retry call's one-use approval on first sight and reports whether it answers this
 * prompt: only for exactly the recorded tool and input, and only an ordinary prompt. Any other
 * prompt is shown to the user as usual.
 */
export function retryApprovalAnswersPrompt(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  executionInput: unknown,
  ordinaryPrompt: boolean,
): boolean {
  if (!deps.deniedActions) return false;
  const matches = deps.deniedActions.consumeApproval(String(toolCall.id), toolCall.name, executionInput);
  return matches && ordinaryPrompt;
}
