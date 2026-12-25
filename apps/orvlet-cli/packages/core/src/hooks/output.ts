import {
  CoreErrorType,
  HookEventName,
  OBSERVATIONAL_HOOK_EVENTS,
  createCoreError,
  type HookJSONOutput,
  type HookPermissionDecision,
  type HookSpecificOutput,
} from "@orvlet/contracts";
import type { HookRunResult } from "./types.js";

export function processHookOutput(
  expectedEvent: HookEventName,
  output: HookJSONOutput | void,
): HookRunResult {
  const result: HookRunResult = {
    additionalContexts: [],
  };
  if (!output) return result;
  // AssistantDisplay only rewrites or hides the shown text: it cannot block, add context or continue.
  if (expectedEvent === HookEventName.AssistantDisplay) return collectDisplayOverride(output);
  // SubagentStop, PreCompact, SessionEnd, Notification and Interrupt only observe: exit code 2, `continue`,
  // `decision` and context are ignored, so the run is never reported as having blocked anything.
  if (OBSERVATIONAL_HOOK_EVENTS.has(expectedEvent)) return result;
  // PostModelSwitch runs after the switch happened: only its context counts (specs/hooks.md).
  if (expectedEvent === HookEventName.PostModelSwitch) {
    return collectPostModelSwitchContext(output);
  }

  if (output.continue === false && expectedEvent !== HookEventName.Stop) {
    result.blockRequested = true;
    result.stopReason = output.stopReason ?? output.reason;
    if (shouldPreventContinuation(expectedEvent)) {
      result.preventContinuation = true;
    }
    if (isPermissionEvent(expectedEvent)) {
      result.permissionBehavior = "deny";
    }
  }
  if (expectedEvent === HookEventName.Stop && output.continue === true) {
    result.stopShouldContinue = true;
    result.stopReason = output.stopReason ?? output.reason;
  }
  if (output.decision === "approve" && isPermissionEvent(expectedEvent)) {
    result.permissionBehavior = "allow";
  }
  if (output.decision === "block") {
    result.blockRequested = true;
    result.stopReason = output.stopReason ?? output.reason ?? output.systemMessage;
    if (isPermissionEvent(expectedEvent)) result.permissionBehavior = "deny";
    if (shouldPreventContinuation(expectedEvent)) result.preventContinuation = true;
    if (expectedEvent === HookEventName.Stop) {
      result.stopShouldContinue = true;
      if (output.systemMessage) result.additionalContexts.push(output.systemMessage);
      if (output.reason) result.additionalContexts.push(output.reason);
    }
  }
  if (output.additionalContext) result.additionalContexts.push(output.additionalContext);
  if (output.additional_context) result.additionalContexts.push(output.additional_context);

  const specific = output.hookSpecificOutput;
  if (!specific) return result;
  if (specific.hookEventName !== expectedEvent) {
    throw createCoreError(CoreErrorType.ToolExecutionFailed, "Hook returned wrong event name", {
      context: {
        expectedEvent,
        hookEventName: specific.hookEventName,
      },
      recoverable: true,
    });
  }

  applyHookSpecificOutput(result, specific);
  return result;
}

function collectDisplayOverride(output: HookJSONOutput): HookRunResult {
  const result: HookRunResult = { additionalContexts: [] };
  const specific = output.hookSpecificOutput;
  if (specific?.hookEventName !== HookEventName.AssistantDisplay) return result;
  if (specific.hide === true) result.displayOverride = { hide: true };
  else if (typeof specific.displayText === "string") result.displayOverride = { text: specific.displayText };
  return result;
}

export function mergeHookRunResult(target: HookRunResult, next: HookRunResult): void {
  target.additionalContexts.push(...next.additionalContexts);
  if (next.displayOverride) target.displayOverride = next.displayOverride;
  if (next.blockRequested) {
    target.blockRequested = true;
    target.stopReason = next.stopReason ?? target.stopReason;
  }
  if (next.preventContinuation) {
    target.preventContinuation = true;
    target.stopReason = next.stopReason;
  }
  if (next.stopShouldContinue !== undefined) {
    target.stopShouldContinue = next.stopShouldContinue;
    target.stopReason = next.stopReason ?? target.stopReason;
  }
  if (next.updatedInput !== undefined) {
    target.updatedInput = next.updatedInput;
  }
  if (next.updatedToolOutput !== undefined) {
    target.updatedToolOutput = next.updatedToolOutput;
    target.updatedToolOutputSource = next.updatedToolOutputSource;
  }
  if (next.updatedMcpToolOutput !== undefined) {
    // The last replacing hook wins.
    target.updatedMcpToolOutput = next.updatedMcpToolOutput;
    target.updatedMcpToolOutputSource = next.updatedMcpToolOutputSource;
  }
  if (next.permissionRequestResult) {
    target.permissionRequestResult = next.permissionRequestResult;
  }
  const before = target.permissionBehavior;
  if (next.permissionBehavior) {
    target.permissionBehavior = mergePermissionBehavior(
      target.permissionBehavior,
      next.permissionBehavior,
    );
  }
  if (next.hookPermissionDecisionReason) {
    // The reason belongs to the decision that won: a later, weaker `allow` must not replace the
    // reason of an earlier `deny` (or `defer`, or `ask`).
    const keepsEarlier =
      before !== undefined &&
      before !== next.permissionBehavior &&
      target.permissionBehavior === before &&
      target.hookPermissionDecisionReason !== undefined;
    if (!keepsEarlier) target.hookPermissionDecisionReason = next.hookPermissionDecisionReason;
  }
}

export function matchesHookMatcher(
  matchValue: string | undefined,
  matcher: string | undefined,
): boolean {
  if (!matcher || matcher === "*") return true;
  if (!matchValue) return false;
  if (/^[a-zA-Z0-9_|]+$/u.test(matcher)) {
    return matcher.split("|").includes(matchValue);
  }
  try {
    return new RegExp(matcher).test(matchValue);
  } catch {
    return false;
  }
}

function isPermissionEvent(event: HookEventName): boolean {
  return event === HookEventName.PreToolUse || event === HookEventName.PermissionRequest;
}

function applyHookSpecificOutput(result: HookRunResult, specific: HookSpecificOutput): void {
  switch (specific.hookEventName) {
    case HookEventName.PreToolUse:
      if (specific.permissionDecision) {
        result.permissionBehavior = specific.permissionDecision;
        result.hookPermissionDecisionReason = specific.permissionDecisionReason;
      }
      if ("updatedInput" in specific && specific.updatedInput !== undefined) {
        result.updatedInput = specific.updatedInput;
      }
      if (specific.additionalContext) result.additionalContexts.push(specific.additionalContext);
      break;
    case HookEventName.PermissionRequest:
      if (specific.decision) {
        result.permissionRequestResult = specific.decision;
      }
      break;
    case HookEventName.PostToolUse:
      if (specific.additionalContext) result.additionalContexts.push(specific.additionalContext);
      if (specific.updatedMCPToolOutput !== undefined) {
        result.updatedMcpToolOutput = specific.updatedMCPToolOutput;
      }
      if (specific.updatedToolOutput !== undefined) {
        result.updatedToolOutput = specific.updatedToolOutput;
      }
      break;
    case HookEventName.PostToolUseFailure:
    case HookEventName.UserPromptSubmit:
    case HookEventName.SessionStart:
    case HookEventName.Stop:
    case HookEventName.PostModelSwitch:
      if (specific.additionalContext) result.additionalContexts.push(specific.additionalContext);
      break;
    case HookEventName.AssistantDisplay:
    case HookEventName.PreModelSwitch:
    case HookEventName.Interrupt:
    case HookEventName.PostCompact:
    case HookEventName.CwdChanged:
    case HookEventName.FileChanged:
    case HookEventName.InstructionsLoaded:
    case HookEventName.ConfigChange:
    case HookEventName.WorkspaceFolderAdded:
    case HookEventName.StopFailure:
    case HookEventName.TaskCreated:
    case HookEventName.ElicitationResult:
    case HookEventName.PermissionDenied:
    case HookEventName.SubagentStop:
    case HookEventName.PreCompact:
    case HookEventName.SessionEnd:
    case HookEventName.Notification:
      break;
  }
}

function mergePermissionBehavior(
  current: HookPermissionDecision | undefined,
  next: HookPermissionDecision,
): HookPermissionDecision {
  if (current === "deny" || next === "deny") return "deny";
  // A hook that defers stops the run at the call; it outranks another hook's ask or allow.
  if (current === "defer" || next === "defer") return "defer";
  if (current === "ask" || next === "ask") return "ask";
  return next;
}

function shouldPreventContinuation(event: HookEventName): boolean {
  return (
    event === HookEventName.PreToolUse ||
    event === HookEventName.PermissionRequest ||
    event === HookEventName.UserPromptSubmit
  );
}

function collectPostModelSwitchContext(output: HookJSONOutput): HookRunResult {
  const result: HookRunResult = { additionalContexts: [] };
  if (output.additionalContext) result.additionalContexts.push(output.additionalContext);
  if (output.additional_context) result.additionalContexts.push(output.additional_context);
  const specific = output.hookSpecificOutput;
  if (specific?.hookEventName === HookEventName.PostModelSwitch && specific.additionalContext) {
    result.additionalContexts.push(specific.additionalContext);
  }
  return result;
}
