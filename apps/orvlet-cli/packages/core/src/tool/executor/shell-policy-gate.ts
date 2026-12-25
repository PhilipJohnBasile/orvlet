// Shell policy gate (specs/approval-reviewer.md, "Shell policy"): a shell command that is about to
// run without a prompt is first checked against the user's plain-language policy. The gate can only
// block the command or turn it into a prompt for the user; it never allows anything.

import { traceContextToLogContext, type TraceContext } from "@orvlet/contracts";
import { formatShellPolicyBlockedReason } from "@orvlet/shared/approval-reviewer";
import { describeShellPolicyUnavailable } from "../../permission/reviewer/shell-policy.js";
import { terminalInputTracker } from "../terminal-input-tracker.js";
import type { ExecutableToolCall } from "../types.js";
import { describeShellPolicySubject, isShellPolicyToolName } from "./shell-policy-subject.js";
import type { ToolExecutorDeps } from "./types.js";

const MAX_LOGGED_REASON_LENGTH = 200;

export type ShellPolicyGateResult =
  | { readonly kind: "run" }
  | { readonly kind: "block"; readonly reason: string }
  | { readonly kind: "ask"; readonly reason: string };

/** Tools whose calls run shell commands or program input: Bash, TerminalStart, TerminalWrite. */
export function isShellPolicyTool(toolName: string): boolean {
  return isShellPolicyToolName(toolName);
}

export async function applyShellPolicyGate(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  executionInput: unknown,
  traceContext: TraceContext,
  signal?: AbortSignal,
): Promise<ShellPolicyGateResult> {
  if (!deps.shellPolicyReview || !isShellPolicyTool(toolCall.name)) return { kind: "run" };
  const subject = describeShellPolicySubject(
    toolCall.name,
    executionInput,
    String(deps.sessionId),
    terminalInputTracker,
  );
  if (subject.kind === "none") return { kind: "run" };
  let outcome;
  try {
    outcome = await deps.shellPolicyReview({
      toolName: toolCall.name,
      input: executionInput,
      subject,
      workingDirectory: deps.getWorkingDirectory(),
      traceContext,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    outcome = {
      kind: "unavailable" as const,
      cause: "model_error" as const,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!outcome) return { kind: "run" };
  const logContext = {
    ...traceContextToLogContext(traceContext),
    module: "core.tool.executor",
    sessionId: deps.sessionId,
    toolCallId: toolCall.id,
    toolName: toolCall.name,
  };
  switch (outcome.kind) {
    case "allow":
      deps.logger?.debug("Shell policy allowed a command", {
        ...logContext,
        event: "shell_policy.allowed",
        status: "completed",
      });
      return { kind: "run" };
    case "block":
      deps.logger?.info("Shell policy blocked a command", {
        ...logContext,
        event: "shell_policy.blocked",
        reason: outcome.verdict.reason.slice(0, MAX_LOGGED_REASON_LENGTH),
        status: "failed",
      });
      return { kind: "block", reason: formatShellPolicyBlockedReason(outcome.verdict.reason) };
    case "ask":
      deps.logger?.info("Shell policy handed a command to the user", {
        ...logContext,
        event: "shell_policy.ask",
        status: "waiting",
      });
      return { kind: "ask", reason: outcome.reason };
    case "aborted":
      return { kind: "block", reason: "The turn was cancelled before the shell policy check finished." };
    case "unavailable":
      deps.logger?.warn("Shell policy review unavailable; asking the user", {
        ...logContext,
        cause: outcome.cause,
        ...(outcome.detail ? { detail: outcome.detail.slice(0, MAX_LOGGED_REASON_LENGTH) } : {}),
        event: "shell_policy.unavailable",
        status: "waiting",
      });
      return { kind: "ask", reason: describeShellPolicyUnavailable(outcome.cause) };
  }
}
