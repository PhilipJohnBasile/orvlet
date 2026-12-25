import {
  CoreErrorType,
  HookEventName,
  isCoreError,
  type CollaborationMode,
  type PermissionBrokerResult,
  type TraceContext,
} from "@orvlet/contracts";
import type { HookRunResult } from "../../hooks/index.js";
import type { PermissionDecisionResult } from "../../permission/service.js";
import { approvalActionDigest } from "./approval-digest.js";
import { hookMatcherToolNamesForTool } from "../compat.js";
import type { ExecutableToolCall, ToolEntry } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";
import { previewHookValue } from "./utils.js";

export async function runPreToolUseHooks(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  input: unknown,
  entry: ToolEntry,
  mode: CollaborationMode,
  traceContext: TraceContext,
  signal?: AbortSignal,
  offeredToolNames?: ReadonlySet<string>,
): Promise<HookRunResult> {
  if (!deps.hookRunner) return { additionalContexts: [] };
  return deps.hookRunner.run(
    {
      cwd: deps.getWorkingDirectory(),
      hookEventName: HookEventName.PreToolUse,
      mode,
      riskLevel: entry.metadata.riskLevel,
      sessionId: deps.sessionId,
      sideEffectScope: entry.metadata.sideEffectScope,
      timestamp: new Date().toISOString(),
      toolCallId: toolCall.id,
      // An in-process hook must not mutate the snapshot used to verify its replacement.
      toolInput: entry.resolveInput ? structuredClone(input) : input,
      toolName: toolCall.name,
      traceId: traceContext.traceId,
      turnId: traceContext.turnId ?? deps.turnId,
    },
    {
      matchValue: toolCall.name,
      matchValues: hookMatcherToolNamesForTool(toolCall.name),
      signal,
      ...(offeredToolNames === undefined ? {} : { offeredToolNames }),
    },
  );
}

export async function runPermissionRequestHooks(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  input: unknown,
  requestId: string,
  permissionDecision: PermissionDecisionResult,
  mode: CollaborationMode,
  traceContext: TraceContext,
  signal?: AbortSignal,
  offeredToolNames?: ReadonlySet<string>,
): Promise<PermissionBrokerResult | undefined> {
  if (!deps.hookRunner) return undefined;
  const hookResult = await deps.hookRunner.run(
    {
      cwd: deps.getWorkingDirectory(),
      hookEventName: HookEventName.PermissionRequest,
      mode,
      reason: permissionDecision.reason ?? `Tool ${toolCall.name} requires approval`,
      requestId,
      riskLevel: permissionDecision.riskLevel,
      sessionId: deps.sessionId,
      sideEffectScope: permissionDecision.sideEffectScope,
      timestamp: new Date().toISOString(),
      toolCallId: toolCall.id,
      toolInput: input,
      toolName: toolCall.name,
      traceId: traceContext.traceId,
      turnId: traceContext.turnId ?? deps.turnId,
    },
    {
      matchValue: toolCall.name,
      matchValues: hookMatcherToolNamesForTool(toolCall.name),
      signal,
      ...(offeredToolNames === undefined ? {} : { offeredToolNames }),
    },
  );
  const decision = hookResult.permissionRequestResult;
  if (hookResult.preventContinuation) {
    return {
      decision: "deny",
      reason: hookResult.stopReason ?? "Denied by PermissionRequest hook",
    };
  }
  if (!decision) {
    if (hookResult.permissionBehavior === "deny") {
      return {
        decision: "deny",
        reason: hookResult.stopReason ?? "Denied by PermissionRequest hook",
      };
    }
    const actionDigest = approvalActionDigest({ requestId, toolName: toolCall.name, input });
    return hookResult.permissionBehavior === "allow"
      ? {
          decision: "allow",
          reason: "Allowed by PermissionRequest hook",
          actionDigest,
        }
      : undefined;
  }
  if (decision.behavior === "deny") {
    return {
      decision: "deny",
      reason: decision.message ?? "Denied by PermissionRequest hook",
    };
  }
  const permissionUpdates = decision.permissionUpdates ?? decision.updatedPermissions;
  return decision.updatedInput === undefined
    ? {
        decision: "allow",
        permissionUpdates,
        reason: "Allowed by PermissionRequest hook",
        actionDigest: approvalActionDigest({ requestId, toolName: toolCall.name, input }),
      }
    : {
        decision: "modify",
        modifiedInput: decision.updatedInput,
        permissionUpdates,
        reason: "Allowed with modified input by PermissionRequest hook",
      };
}

/**
 * PermissionDenied hooks (specs/hooks.md, "Runtime events"): the approval reviewer refused a call
 * (Auto-review mode). They only observe; the call stays refused and the answer to the model is
 * not delayed.
 */
export async function runPermissionDeniedHooks(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  input: unknown,
  reason: string | undefined,
  mode: CollaborationMode,
  traceContext: TraceContext,
): Promise<void> {
  if (!deps.hookRunner) return;
  try {
    await deps.hookRunner.run(
      {
        cwd: deps.getWorkingDirectory(),
        hookEventName: HookEventName.PermissionDenied,
        mode,
        reason: (reason ?? "Denied by the approval reviewer").slice(0, 1_000),
        sessionId: deps.sessionId,
        timestamp: new Date().toISOString(),
        toolCallId: toolCall.id,
        toolInput: input,
        toolName: toolCall.name,
        traceId: traceContext.traceId,
        turnId: traceContext.turnId ?? deps.turnId,
      },
      { matchValue: toolCall.name, matchValues: hookMatcherToolNamesForTool(toolCall.name) },
    );
  } catch (error) {
    deps.logger?.warn("PermissionDenied hook run failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "hook.permission_denied.failed",
      module: "core.hooks",
    });
  }
}

/**
 * ElicitationResult hooks (specs/hooks.md, "Runtime events"): an MCP server's form or link request
 * was answered. They only observe; the action is reported, never the entered values.
 */
export async function runElicitationResultHooks(
  deps: ToolExecutorDeps,
  input: {
    serverName: string;
    action: "accept" | "decline" | "cancel";
    mode: "form" | "url";
    traceContext: TraceContext;
  },
): Promise<void> {
  if (!deps.hookRunner) return;
  try {
    await deps.hookRunner.run(
      {
        action: input.action,
        cwd: deps.getWorkingDirectory(),
        elicitationMode: input.mode,
        hookEventName: HookEventName.ElicitationResult,
        mode: deps.getMode(),
        serverName: input.serverName,
        sessionId: deps.sessionId,
        timestamp: new Date().toISOString(),
        traceId: input.traceContext.traceId,
        turnId: input.traceContext.turnId ?? deps.turnId,
      },
      { matchValue: input.serverName },
    );
  } catch (error) {
    deps.logger?.warn("ElicitationResult hook run failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "hook.elicitation_result.failed",
      module: "core.hooks",
    });
  }
}

/**
 * Notification hooks for a permission prompt the user now has to answer. They only observe
 * (specs/hooks.md): the result is ignored and a failure is logged, never thrown, so the prompt and
 * the PermissionRequest race are unaffected.
 */
export async function runPermissionPromptNotificationHooks(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  mode: CollaborationMode,
  traceContext: TraceContext,
  offeredToolNames?: ReadonlySet<string>,
): Promise<void> {
  if (!deps.hookRunner) return;
  try {
    await deps.hookRunner.run(
      {
        cwd: deps.getWorkingDirectory(),
        hookEventName: HookEventName.Notification,
        message: `Orvlet needs your permission to use ${toolCall.name}`,
        mode,
        notificationType: "permission_prompt",
        sessionId: deps.sessionId,
        timestamp: new Date().toISOString(),
        title: "Permission needed",
        traceId: traceContext.traceId,
        turnId: traceContext.turnId ?? deps.turnId,
      },
      { matchValue: "permission_prompt", ...(offeredToolNames === undefined ? {} : { offeredToolNames }) },
    );
  } catch (error) {
    deps.logger?.warn("Notification hook run failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "hook.notification.failed",
      module: "core.tool.executor",
      toolName: toolCall.name,
    });
  }
}

export async function runPostToolUseHooks(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  input: unknown,
  output: unknown,
  artifactPath: string | undefined,
  traceContext: TraceContext,
  signal?: AbortSignal,
  offeredToolNames?: ReadonlySet<string>,
): Promise<HookRunResult> {
  if (!deps.hookRunner) return { additionalContexts: [] };
  return deps.hookRunner.run(
    {
      artifactRefs: artifactPath ? [artifactPath] : undefined,
      cwd: deps.getWorkingDirectory(),
      hookEventName: HookEventName.PostToolUse,
      mode: deps.getMode(),
      sessionId: deps.sessionId,
      timestamp: new Date().toISOString(),
      toolCallId: toolCall.id,
      toolInput: input,
      toolName: toolCall.name,
      toolResponse: output,
      toolResultPreview: previewHookValue(output),
      traceId: traceContext.traceId,
      turnId: traceContext.turnId ?? deps.turnId,
    },
    {
      matchValue: toolCall.name,
      matchValues: hookMatcherToolNamesForTool(toolCall.name),
      signal,
      ...(offeredToolNames === undefined ? {} : { offeredToolNames }),
    },
  );
}

export async function runPostToolUseFailureHooks(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  input: unknown,
  error: unknown,
  traceContext: TraceContext,
  signal?: AbortSignal,
  offeredToolNames?: ReadonlySet<string>,
): Promise<HookRunResult> {
  if (!deps.hookRunner) return { additionalContexts: [] };
  const normalized = error instanceof Error ? error : new Error(String(error));
  return deps.hookRunner.run(
    {
      cwd: deps.getWorkingDirectory(),
      error: {
        message: normalized.message,
        type: isCoreError(normalized) ? normalized.type : normalized.name,
      },
      hookEventName: HookEventName.PostToolUseFailure,
      isInterrupt: isCoreError(normalized) && normalized.type === CoreErrorType.ToolCancelled,
      mode: deps.getMode(),
      sessionId: deps.sessionId,
      timestamp: new Date().toISOString(),
      toolCallId: toolCall.id,
      toolInput: input,
      toolName: toolCall.name,
      traceId: traceContext.traceId,
      turnId: traceContext.turnId ?? deps.turnId,
    },
    {
      matchValue: toolCall.name,
      matchValues: hookMatcherToolNamesForTool(toolCall.name),
      signal,
      ...(offeredToolNames === undefined ? {} : { offeredToolNames }),
    },
  );
}

export function applyPreToolPermissionDecision(
  permissionDecision: PermissionDecisionResult,
  hookResult: HookRunResult,
  mode: CollaborationMode,
): PermissionDecisionResult {
  if (permissionDecision.decision === "deny") return permissionDecision;
  // alwaysAsk Confirmation of the statement (as workflow Confirmation cannot be PreToolUse hook
  // The whole allow silently remove it — that is the same as giving "Ask any model" a quiet back door opened. automation still has a formal output:
  // PermissionRequest hook You can answer this window (see runPermissionRequestHooks).
  if (
    hookResult.permissionBehavior === "allow" &&
    permissionDecision.decision === "ask" &&
    !permissionDecision.alwaysAsk
  ) {
    return {
      ...permissionDecision,
      allowed: true,
      decision: "allow",
      escalated: false,
      mode,
      reason: hookResult.hookPermissionDecisionReason ?? "Tool was allowed by PreToolUse hook",
      ruleId: "hook.PreToolUse.allow",
    };
  }
  if (hookResult.permissionBehavior === "ask" && permissionDecision.decision === "allow") {
    return {
      ...permissionDecision,
      allowed: false,
      decision: "ask",
      escalated: true,
      mode,
      reason:
        hookResult.hookPermissionDecisionReason ?? "Tool requires approval by PreToolUse hook",
      ruleId: "hook.PreToolUse.ask",
    };
  }
  return permissionDecision;
}

export function formatHookAdditionalContexts(additionalContexts: string[]): string {
  return [
    "[Hook additional context]",
    ...additionalContexts.map((context, index) => `#${index + 1}\n${context}`),
  ].join("\n");
}
