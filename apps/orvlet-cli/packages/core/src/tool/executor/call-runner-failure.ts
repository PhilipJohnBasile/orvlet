import { CoreErrorType, traceContextToLogContext } from "@orvlet/contracts";
import type { ToolExecutionResult } from "../types.js";
import { createErrorResult, isToolHandlerFailureError } from "./errors.js";
import { emitToolCallError } from "./events.js";
import { formatHookAdditionalContexts, runPostToolUseFailureHooks } from "./hook-flow.js";
import { withAutomationCreateLimitTurnStop } from "./turn-control.js";
import type { ToolCallHandler } from "./call-runner-contracts.js";
import { errorCategoryForToolError } from "./call-runner-error-policy.js";

export async function failToolCallHandler(handler: ToolCallHandler, error: unknown): Promise<ToolExecutionResult> {
  const {
    deps,
    canonicalToolCall,
    options,
    telemetry,
    traceContext,
    turnId,
    executionInput,
    preToolHookResult,
    state,
    startTime,
  } = handler;
    const durationMs = Date.now() - startTime;
    const failureHookResult = await runPostToolUseFailureHooks(
      deps,
      canonicalToolCall,
      executionInput,
      error,
      traceContext,
      options?.signal,
      options?.offeredToolNames,
    );
    let result = createErrorResult(
      canonicalToolCall,
      error instanceof Error ? error : new Error(String(error)),
      durationMs,
    );
    result.executionStarted = true;
    const baseModelContent = result.error
      ? isToolHandlerFailureError(error) && typeof result.modelContent === "string"
        ? result.modelContent
        : result.error.message
      : undefined;
    if (failureHookResult.additionalContexts.length > 0 && baseModelContent) {
      result.modelContent = [
        baseModelContent,
        formatHookAdditionalContexts([
          ...preToolHookResult.additionalContexts,
          ...failureHookResult.additionalContexts,
        ]),
      ].join("\n\n");
    } else if (preToolHookResult.additionalContexts.length > 0 && baseModelContent) {
      result.modelContent = [
        baseModelContent,
        formatHookAdditionalContexts(preToolHookResult.additionalContexts),
      ].join("\n\n");
    }
    result = withAutomationCreateLimitTurnStop(result, {
      error,
      toolName: canonicalToolCall.name,
    });

    // Skill After successful analysis, serialize/post_hook It may fail; the wrong events must be retained
    // resolved metadata, Otherwise fail Skill agent_step Not to be specified skill.
    await emitToolCallError(
      deps,
      canonicalToolCall.id,
      traceContext,
      turnId,
      result.error,
      state.skillTelemetryMetadata,
    );

    deps.logger?.error(
      "Tool call failed",
      error instanceof Error ? error : new Error(String(error)),
      {
        ...traceContextToLogContext(traceContext),
        durationMs,
        event: "tool.call.failed",
        module: "core.tool.executor",
        status: "failed",
        toolCallId: canonicalToolCall.id,
        toolName: canonicalToolCall.name,
      },
    );

    if (options?.signal?.aborted || result.error?.type === CoreErrorType.ToolCancelled) {
      telemetry?.finishCancelled("abort_signal");
    } else {
      telemetry?.finishFailed(
        state.failureStage,
        errorCategoryForToolError(result.error?.type),
        // The original abnormality is given only to Telemetry to control the degeneration; result.error It is a mistake after repacking a business agreement,
        // cannot be covered Trace It is used to locate the root source message/type/code.
        error,
      );
    }
    return result;
}
