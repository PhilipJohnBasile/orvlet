import { traceContextToLogContext } from "@orvlet/contracts";
import type { ToolExecutionResult } from "../types.js";
import { emitToolCallResult } from "./events.js";
import { runPostToolUseHooks } from "./hook-flow.js";
import { replaceMcpToolOutput, replaceToolOutputFromSdkHook } from "./mcp-result-replacement.js";
import { createToolResultDisplay } from "./result-display.js";
import { appendHookAdditionalContexts, serializeOutput } from "./result-serialization.js";
import { appendArtifactReviewNote, runArtifactReviewPause } from "./artifact-review-pause.js";
import { applyPromptInjectionCheck } from "./prompt-injection-check.js";
import { executeWithTimeout } from "./timeout.js";
import { withTerminalToolTurnStop } from "./turn-control.js";
import { mergeToolExecutionTelemetry, readToolExecutionTelemetry } from "../handlers/tool-perf.js";
import type { ToolCallHandler } from "./call-runner-contracts.js";

export async function completeToolCallHandler(
  handler: ToolCallHandler,
  output: Awaited<ReturnType<typeof executeWithTimeout>>,
  durationMs: number,
): Promise<ToolExecutionResult> {
  const {
    deps,
    backgroundTasks,
    canonicalToolCall,
    totalStartedAt,
    options,
    telemetry,
    model,
    entry,
    traceContext,
    turnId,
    executionInput,
    preToolHookResult,
    permissionWaitMs,
    executionAbortController,
    state,
    startTime,
  } = handler;
    state.failureStage = "serialize";
    let serialization = await serializeOutput(
      deps,
      output,
      entry,
      traceContext,
      canonicalToolCall.id,
      executionAbortController.signal,
      model,
    );
    state.failureStage = "post_hook";
    const postToolHookResult = await runPostToolUseHooks(
      deps,
      canonicalToolCall,
      executionInput,
      output,
      serialization.artifactPath,
      traceContext,
      options?.signal,
      options?.offeredToolNames,
    );
    // A user PostToolUse hook may replace an MCP tool's result (specs/hooks.md); the replacement
    // is the call's output from here on and carries its note.
    const replacedOutput =
      replaceMcpToolOutput(entry, postToolHookResult, deps.logger) ?? replaceToolOutputFromSdkHook(postToolHookResult, deps.logger);
    const finalOutput: typeof output = replacedOutput ?? output;
    if (replacedOutput) {
      serialization = await serializeOutput(
        deps,
        replacedOutput,
        entry,
        traceContext,
        canonicalToolCall.id,
        executionAbortController.signal,
        model,
      );
    }
    serialization = appendHookAdditionalContexts(
      serialization,
      [...preToolHookResult.additionalContexts, ...postToolHookResult.additionalContexts],
      entry,
    );
    // Artifact review policy (specs/review-feedback.md): waits here for the user when it asks.
    const artifactReview = await runArtifactReviewPause(
      deps,
      canonicalToolCall,
      executionInput,
      finalOutput,
      traceContext,
      options?.signal,
    );
    serialization = appendArtifactReviewNote(serialization, artifactReview);
    // Prompt-injection warnings run last so the note is the final text (specs/prompt-injection-warnings.md).
    serialization = await applyPromptInjectionCheck({
      deps,
      toolCall: canonicalToolCall,
      entry,
      toolInput: executionInput,
      serialization,
      traceContext,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const display = createToolResultDisplay(canonicalToolCall.name, finalOutput, {
      mcp: entry.metadata.mcpPresentation,
    });
    const perf = mergeToolExecutionTelemetry(readToolExecutionTelemetry(finalOutput), {
      permissionWaitMs,
      // totalMs It is the user’s perception of life cycle tools: registry lookup, the test, Hook, ...permissionswaiting,
      // handler, The sequence and PostToolUse. durationMs Continue to say handler The master executive section.
      totalMs: Date.now() - totalStartedAt,
    });

    if (deps.evidenceLedger) {
      const provisionalResult: ToolExecutionResult = {
        toolCallId: canonicalToolCall.id,
        toolName: canonicalToolCall.name,
        executionStarted: true,
        success: true,
        output: finalOutput,
        display,
        modelContent: serialization.modelContent ?? serialization.content,
        performance: perf,
        serialization,
        durationMs,
        startedAt: new Date(startTime),
        completedAt: new Date(),
      };
      const evidenceObservation = await deps.evidenceLedger.observeToolResult({
        toolName: canonicalToolCall.name,
        input: executionInput,
        result: provisionalResult,
        workingDirectory: deps.getWorkingDirectory(),
        workspaceRoot: deps.getWorkspaceRoot(),
      });
      if (evidenceObservation.terminationLagWarning) {
        serialization = appendHookAdditionalContexts(
          serialization,
          [evidenceObservation.terminationLagWarning.message],
          entry,
        );
      }
    }

    const finalModelContent = serialization.modelContent ?? serialization.content;

    const result: ToolExecutionResult = withTerminalToolTurnStop(
      {
        toolCallId: canonicalToolCall.id,
        toolName: canonicalToolCall.name,
        executionStarted: true,
        success: true,
        output: finalOutput,
        display,
        modelContent: finalModelContent,
        ...(state.readFileStateMetadata ? { readFileStateMetadata: state.readFileStateMetadata } : {}),
        performance: perf,
        serialization,
        durationMs,
        startedAt: new Date(startTime),
        completedAt: new Date(),
        ...(artifactReview?.stopTurn
          ? { turnControl: { reason: "artifact_review_declined" as const, stopTurnAfterResult: true } }
          : {}),
      },
      { entry },
    );

    await emitToolCallResult(
      deps,
      canonicalToolCall,
      traceContext,
      turnId,
      serialization,
      durationMs,
      display,
      perf,
      state.skillTelemetryMetadata,
    );

    await backgroundTasks.trackBackgroundTask(canonicalToolCall, finalOutput, traceContext, turnId);

    deps.logger?.info("Tool call completed", {
      ...traceContextToLogContext(traceContext),
      durationMs,
      event: "tool.call.completed",
      module: "core.tool.executor",
      status: "completed",
      toolCallId: canonicalToolCall.id,
      toolName: canonicalToolCall.name,
    });

    telemetry?.setOutputBytes(serialization.returnedBytes);
    telemetry?.setOutputTruncated(serialization.truncated);
    telemetry?.finishCompleted();
    return result;
}
