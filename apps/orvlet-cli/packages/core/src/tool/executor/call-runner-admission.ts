import { CoreErrorType, createCoreError } from "@orvlet/contracts";
import type { prepareInitialToolExecutionInput } from "../input-normalization.js";
import type { ToolExecutionResult, ToolInputResolutionContext } from "../types.js";
import {
  createErrorResult,
  createPermissionErrorResult,
  createToolHandlerFailureError,
  isToolHandlerFailure,
} from "./errors.js";
import { emitPermissionDenied, emitToolCallError } from "./events.js";
import { runPreToolUseHooks } from "./hook-flow.js";
import { resolveToolPermission } from "./permission-flow.js";
import { withPlanExitDeniedTurnStop, withWorkflowRefineDeniedFollowUp } from "./turn-control.js";
import { validatePreToolUseEdit } from "./hook-input.js";
import { gitForcePushRefusal } from "../git-force-push-policy.js";
import { protectPrivacyFilterEgress } from "./privacy-egress.js";
import type { ToolCallAdmission } from "./call-runner-contracts.js";
import { runPermittedToolCall } from "./call-runner-handler.js";
import { errorCategoryForToolError, appendPreToolAdditionalContextsToErrorResult } from "./call-runner-error-policy.js";

export async function prepareToolCallAdmission(
  admission: ToolCallAdmission,
  initialExecutionInput: ReturnType<typeof prepareInitialToolExecutionInput>["input"],
): Promise<ToolExecutionResult> {
  let executionInput = initialExecutionInput;
  const {
    deps,
    canonicalToolCall,
    options,
    telemetry,
    model,
    entry,
    mode,
    traceContext,
    turnId,
  } = admission;
  // Unification: replace the input issued by the model to the “execution facts that will happen” hook **beforehand** — after that
  // hook, Authorization rules, verification of window load, prepareApproval and handler It is the same entry, so
  // Inspects the raw script to ensure user approval and execution operate on byte-identical content.
  let resolutionContext: ToolInputResolutionContext | undefined;
  if (entry.resolveInput) {
    const workingDirectory = deps.getWorkingDirectory?.();
    resolutionContext = {
      ...(workingDirectory === undefined ? {} : { workingDirectory }),
      workspaceRoot: deps.getWorkspaceRoot(),
      runtimeTaskRegistry: deps.runtimeTaskRegistry,
      ...(deps.dynamicWorkflowRunPort === undefined
        ? {}
        : { dynamicWorkflowRunPort: deps.dynamicWorkflowRunPort }),
      ...(deps.modelCatalogPort === undefined ? {} : { modelCatalogPort: deps.modelCatalogPort }),
      ...(deps.googleWorkspacePort === undefined ? {} : { googleWorkspacePort: deps.googleWorkspacePort }),
      planMode: deps.sessionModePort?.isPlanEnabled?.() ?? mode === "plan",
      sessionId: deps.sessionId,
      ...(deps.sessionStore === undefined ? {} : { sessionStore: deps.sessionStore }),
      ...(deps.runtimeScope === undefined ? {} : { runtimeScope: deps.runtimeScope }),
    };
    const resolution = await entry.resolveInput(executionInput, resolutionContext);
    if (isToolHandlerFailure(resolution)) {
      // and validateInput The same lifecycle output: not to be analyzed is the model should immediately take back the thing to repair,
      // It should not be first to shoot a flawed failure confirmation window.
      const result = createErrorResult(
        canonicalToolCall,
        createToolHandlerFailureError(canonicalToolCall, resolution),
      );
      await emitToolCallError(deps, canonicalToolCall.id, traceContext, turnId, result.error);
      telemetry?.finishFailed("validation", "parse", result.error);
      return result;
    }
    executionInput = resolution.input;
  }

  // specs/privacy-filter.md "Tool egress": a tool that sends its input off this Mac runs with the
  // privacy filter's placeholders, not the restored values; hooks and approval see the same input.
  executionInput = await protectPrivacyFilterEgress(
    deps,
    canonicalToolCall,
    entry,
    executionInput,
    deps.permissionService.turnSandboxGrants(traceContext.turnId ?? deps.turnId),
  );

  const preToolHookResult = await runPreToolUseHooks(
    deps,
    canonicalToolCall,
    executionInput,
    entry,
    mode,
    traceContext,
    options?.signal,
    options?.offeredToolNames,
  );
  // A person's decision for a call a hook deferred earlier, applied once to the same call
  // (specs/sdk-host-control.md, row 1828). Every other hook, rule and approval still applies.
  const deferredDecision = deps.deferredTools?.takeDecision(canonicalToolCall.name, executionInput);
  if (deferredDecision?.decision === "deny") {
    const reason = `A person denied this deferred tool call.${deferredDecision.message ? ` They said: ${deferredDecision.message}` : ""}`;
    const result = createPermissionErrorResult(canonicalToolCall, reason, {
      decision: "deny",
      mode,
      reason,
      source: "deferred.decision",
    });
    await emitPermissionDenied(deps, canonicalToolCall, reason, traceContext);
    telemetry?.setPermissionDecision("denied");
    telemetry?.finishDenied("policy_denied");
    return result;
  }
  if (preToolHookResult.permissionBehavior === "defer") {
    if (deferredDecision?.decision === "allow") {
      // The person already decided: the hook's `defer` is answered, not asked again.
      delete preToolHookResult.permissionBehavior;
    } else if (
      deps.deferredTools?.defer(String(canonicalToolCall.id), canonicalToolCall.name, executionInput, {
        ...(preToolHookResult.hookPermissionDecisionReason ? { reason: preToolHookResult.hookPermissionDecisionReason } : {}),
      })
    ) {
      const reason = preToolHookResult.hookPermissionDecisionReason ?? "A hook deferred this tool call until a person decides.";
      const result: ToolExecutionResult = {
        ...createErrorResult(
          canonicalToolCall,
          createCoreError(CoreErrorType.ToolCancelled, `Deferred: ${reason} The call did not run.`, {
            context: { deferred: true, toolName: canonicalToolCall.name },
            recoverable: true,
          }),
        ),
        turnControl: { reason: "tool_deferred", stopTurnAfterResult: true },
      };
      await emitPermissionDenied(deps, canonicalToolCall, `Deferred: ${reason}`, traceContext);
      telemetry?.setPermissionDecision("denied");
      telemetry?.finishDenied("policy_denied");
      return result;
    } else {
      // Nobody can decide later (no headless or SDK run): defer is an ask.
      preToolHookResult.permissionBehavior = "ask";
    }
  }
  if (preToolHookResult.permissionBehavior === "deny" || preToolHookResult.preventContinuation) {
    const result = appendPreToolAdditionalContextsToErrorResult(
      withPlanExitDeniedTurnStop(
        createPermissionErrorResult(
          canonicalToolCall,
          preToolHookResult.hookPermissionDecisionReason ??
            preToolHookResult.stopReason ??
            "Blocked by PreToolUse hook",
          {
            decision: "deny",
            mode,
            reason: preToolHookResult.hookPermissionDecisionReason ?? preToolHookResult.stopReason,
            source: "hook.PreToolUse",
          },
        ),
        {
          mode,
          planEnabled: deps.sessionModePort?.isPlanEnabled?.(),
          toolName: canonicalToolCall.name,
        },
      ),
      preToolHookResult.additionalContexts,
    );
    // The host sees the call end (a denial by a hook is reported like any other denial).
    await emitPermissionDenied(
      deps,
      canonicalToolCall,
      preToolHookResult.hookPermissionDecisionReason ?? preToolHookResult.stopReason ?? "Blocked by PreToolUse hook",
      traceContext,
    );
    telemetry?.setPermissionDecision("denied");
    telemetry?.finishDenied("policy_denied");
    return result;
  }
  if (preToolHookResult.updatedInput !== undefined) {
    const edit = await validatePreToolUseEdit(
      admission, initialExecutionInput, executionInput, preToolHookResult.updatedInput, resolutionContext,
    );
    if (!edit.ok) {
      const result = appendPreToolAdditionalContextsToErrorResult(
        createErrorResult(canonicalToolCall, edit.error),
        preToolHookResult.additionalContexts,
      );
      await emitToolCallError(deps, canonicalToolCall.id, traceContext, turnId, result.error);
      telemetry?.finishFailed("validation", "parse", result.error);
      return result;
    }
    executionInput = edit.input;
  }

  // Settings → Git → Allow the agent to force-push (specs/git-agent-policy.md): refused before approval.
  const gitRefusal = gitForcePushRefusal(deps.gitAgentPolicy, canonicalToolCall.name, executionInput);
  if (gitRefusal) {
    const result = appendPreToolAdditionalContextsToErrorResult(
      createPermissionErrorResult(canonicalToolCall, gitRefusal, {
        decision: "deny",
        mode,
        reason: gitRefusal,
        source: "policy.gitAgent",
      }),
      preToolHookResult.additionalContexts,
    );
    await emitPermissionDenied(deps, canonicalToolCall, gitRefusal, traceContext);
    telemetry?.setPermissionDecision("denied");
    telemetry?.finishDenied("policy_denied");
    return result;
  }

  // Opt-in ECLoop evidence-conditioned execution gate (specs/evidence-conditioned-execution.md).
  // Postpones premature mutations/commits with recoverable structured feedback before permissions or handler run.
  if (deps.evidenceLedger) {
    const postponement = await deps.evidenceLedger.evaluateToolAdmission(canonicalToolCall.name, executionInput, {
      workingDirectory: deps.getWorkingDirectory(),
      workspaceRoot: deps.getWorkspaceRoot(),
    });
    if (postponement) {
      const error = createCoreError(CoreErrorType.ToolExecutionFailed, postponement.message, {
        context: {
          code: postponement.code,
          postponed: true,
          toolName: postponement.toolName,
          targetPaths: postponement.targetPaths,
          missingConditions: postponement.missingConditions,
          suggestedActions: postponement.suggestedActions,
        },
        recoverable: true,
      });
      const result = appendPreToolAdditionalContextsToErrorResult(
        {
          ...createErrorResult(canonicalToolCall, error),
          modelContent: postponement.message,
        },
        preToolHookResult.additionalContexts,
      );
      await emitToolCallError(deps, canonicalToolCall.id, traceContext, turnId, result.error);
      telemetry?.finishFailed("validation", errorCategoryForToolError(result.error?.type), result.error);
      return result;
    }
  }

  // Tool-call review (specs/model-routing-and-review-loops.md): the step's own model may block a
  // model's call before the permission check. It never approves: an allowed or unreviewed call goes
  // through the permission flow below exactly as without the review.
  let reviewAskReason: string | undefined;
  if (options?.offeredToolNames && deps.toolCallReviewPort && model) {
    const sideEffectScope = entry.permission?.sideEffectScope ?? entry.metadata.sideEffectScope;
    const readOnly = entry.metadata.readOnly === true && sideEffectScope === "none";
    if (deps.toolCallReviewPort.shouldReview({ readOnly })) {
      const review = await deps.toolCallReviewPort.review({
        toolName: canonicalToolCall.name,
        input: executionInput,
        model,
        ...(options.signal ? { signal: options.signal } : {}),
        traceContext,
      });
      if (review.decision === "ask") reviewAskReason = review.reason;
      if (review.decision === "block") {
        const reason = `Blocked by tool-call review: ${review.reason}`;
        const result = appendPreToolAdditionalContextsToErrorResult(
          createPermissionErrorResult(canonicalToolCall, reason, {
            decision: "deny",
            mode,
            reason,
            source: "review.toolCall",
          }),
          preToolHookResult.additionalContexts,
        );
        await emitPermissionDenied(deps, canonicalToolCall, reason, traceContext);
        telemetry?.setPermissionDecision("denied");
        telemetry?.finishDenied("policy_denied");
        return result;
      }
    }
  }

  const permissionResult = await resolveToolPermission(
    deps,
    canonicalToolCall,
    entry,
    executionInput,
    preToolHookResult,
    mode,
    traceContext,
    options?.signal,
    telemetry,
    reviewAskReason,
    options?.offeredToolNames,
    {
      automationTurn: options?.automationTurn,
      turnOrigin: options?.turnOrigin,
    },
  );
  if (!permissionResult.allowed) {
    const result = appendPreToolAdditionalContextsToErrorResult(
      withWorkflowRefineDeniedFollowUp(
        withPlanExitDeniedTurnStop(permissionResult.result, {
          mode,
          planEnabled: deps.sessionModePort?.isPlanEnabled?.(),
          toolName: canonicalToolCall.name,
        }),
        { toolName: canonicalToolCall.name },
      ),
      preToolHookResult.additionalContexts,
    );
    if (result.error?.type === CoreErrorType.PermissionDenied) {
      telemetry?.finishDenied("user_denied");
    } else {
      telemetry?.finishFailed(
        "permission",
        errorCategoryForToolError(result.error?.type),
        result.error,
      );
    }
    return result;
  }
  executionInput = permissionResult.executionInput;
  // The note the user typed with the approval reaches the model as additional context of the result.
  const permittedHookResult = permissionResult.approvalNote
    ? {
        ...preToolHookResult,
        additionalContexts: [
          ...preToolHookResult.additionalContexts,
          `The user approved this tool call and added a note: ${permissionResult.approvalNote}`,
        ],
      }
    : preToolHookResult;
  const permissionWaitMs = permissionResult.permissionWaitMs;
  const permissionRuleId = permissionResult.permissionRuleId;
  const workflowActorsFullAccess = permissionResult.workflowActorsFullAccess;
  const externalDirectoryAccess = permissionResult.externalDirectoryAccess;
  return runPermittedToolCall({
    ...admission,
    executionInput,
    preToolHookResult: permittedHookResult,
    permissionWaitMs,
    permissionRuleId,
    workflowActorsFullAccess,
    externalDirectoryAccess,
  });
}
