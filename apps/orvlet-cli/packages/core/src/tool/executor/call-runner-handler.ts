import { traceContextToLogContext, type SessionEvent } from "@orvlet/contracts";
import type { ToolExecutionResult } from "../types.js";
import { createToolHandlerFailureError, isToolHandlerFailure } from "./errors.js";
import { emitToolCallStarted } from "./events.js";
import { resolveToolCallCapabilityFlags } from "./permission-capability.js";
import { createMcpToolDisplay } from "./result-display.js";
import {
  ToolDeadline,
  executeWithTimeout,
  linkAbortSignal,
  observeToolAdmissionClock,
  resolveTimeoutMs,
} from "./timeout.js";
import { validateOutput } from "./validation.js";
import type {
  PermittedToolCall,
  ToolCallHandlerState,
  ToolCallHandler,
} from "./call-runner-contracts.js";
import { createAdmittedToolContext } from "./call-runner-context.js";
import { registerBrowserAccountActionApprover } from "./browser-account-action-approval.js";
import { markSessionIngestedUntrusted } from "../../memory/untrusted-ingestion.js";
import {
  createToolSecretOutputMask,
  fillToolInputSecrets,
  maskToolErrorSecrets,
  maskToolEventSecrets,
  maskToolOutputSecrets,
} from "./pasted-secrets.js";
import { consumeDeliveredSecretFiles } from "../handlers/request-secret.js";
import { completeToolCallHandler } from "./call-runner-result.js";
import { failToolCallHandler } from "./call-runner-failure.js";

export async function runPermittedToolCall(admission: PermittedToolCall): Promise<ToolExecutionResult> {
  const {
    deps,
    canonicalToolCall,
    options,
    model,
    entry,
    traceContext,
    turnId,
    executionInput,
  } = admission;
  const startTime = Date.now();
  // by**Execute the entry**The side effects of the flag ( Bash Only the order is judged here ToolCallStarted issued by:
  // The incident before handler, The subscriber ( dynamic-workflow driver the import-cache admission decision) is known before writing the first byte to disk.
  await emitToolCallStarted(
    deps,
    canonicalToolCall,
    traceContext,
    turnId,
    startTime,
    createMcpToolDisplay(entry.metadata.mcpPresentation),
    resolveToolCallCapabilityFlags(deps, entry, executionInput),
  );

  deps.logger?.info("Tool call started", {
    ...traceContextToLogContext(traceContext),
    event: "tool.call.started",
    module: "core.tool.executor",
    status: "started",
    toolCallId: canonicalToolCall.id,
    toolName: canonicalToolCall.name,
  });

  const timeoutMs = resolveTimeoutMs(entry, executionInput, deps.defaultTimeoutMs, {
    model,
  });
  const executionAbortController = new AbortController();
  const unlinkParentAbort = linkAbortSignal(options?.signal, executionAbortController);
  // can be suspended deadline: This calling internal model requests to suspend the time counting at the line before the gate of access
  // by Ben toolCallId of ModelNetworkStatus The session event has arrived, so stop one level at the exit handler No sense .
  const deadline = new ToolDeadline(timeoutMs);
  let resolvedSecretValues: ReadonlyMap<string, string> = new Map();
  // Call-private projection for display, log and approval fields (row 3241). It is a replacement
  // function, not a resolvable map, and it never feeds execution bytes or permission decisions.
  const projectSecretData = <T,>(value: T): T => maskToolOutputSecrets(value, resolvedSecretValues);
  const emitEvent =
    deps.emitEvent === undefined
      ? undefined
      : async (event: SessionEvent): Promise<void> => {
          observeToolAdmissionClock(event, canonicalToolCall.id, deadline);
          await deps.emitEvent(maskToolEventSecrets(event, resolvedSecretValues));
        };
  const state: ToolCallHandlerState = {
    readFileStateMetadata: undefined,
    failureStage: "handler",
    skillTelemetryMetadata: undefined,
  };
  const handler: ToolCallHandler = {
    ...admission, startTime, deadline, executionAbortController, emitEvent, state,
  };
  // A browser step's held account actions are asked in this task while the call runs
  // (specs/browser-account-actions-v153-row-1374.md).
  const releaseAccountActionApprover = registerBrowserAccountActionApprover(
    deps,
    canonicalToolCall,
    traceContext,
  );
  try {
    await admission.sequence?.check(executionInput);
    admission.episodePermit?.check(executionInput);
    const currentHandler: ToolCallHandler = { ...handler, model: options?.model ?? deps.model };
    // Pasted secrets (row 2619): the approved call's handler gets the values; everything else keeps placeholders.
    const filled = await fillToolInputSecrets(deps, entry, executionInput);
    resolvedSecretValues = filled.values;
    // The call-private projection and writer mask are created after the fill so the approval ports
    // and the Bash output writer see the same immutable resolved entries. Admission and the first
    // ToolCallStarted event remain before resolution as today.
    const secretOutputMask = createToolSecretOutputMask(filled.values);
    const context = createAdmittedToolContext(currentHandler, {
      projectSecretData,
      ...(secretOutputMask ? { secretOutputMask } : {}),
    });
    const rawOutput = await executeWithTimeout(
      entry.handler,
      filled.input as typeof executionInput,
      context,
      deadline,
      executionAbortController,
      entry,
    );
    // A secret file delivered by RequestSecret is removed once a command has named it (row 3127).
    await consumeDeliveredSecretFiles(executionInput);
    const output = maskToolOutputSecrets(rawOutput, filled.values);
    const durationMs = Date.now() - startTime;
    if (isToolHandlerFailure(output)) {
      // handler The return value expression is expected to be a business failure; here it only turns to an unusual control flow,
      // Continue to recover the original failure hook, Events and logs are not introduced into the second set of execution life cycles.
      throw createToolHandlerFailureError(canonicalToolCall, output);
    }
    validateOutput(output, entry);
    admission.episodePermit?.complete({ success: true, output });
    // Row 1978: the tool's declared effect decides, not its name; the marker also travels with the
    // result so extraction and a restored task see it.
    const untrustedContent = entry.metadata.untrustedContent;
    if (untrustedContent) markSessionIngestedUntrusted(String(deps.sessionId), untrustedContent);
    const result = await completeToolCallHandler(currentHandler, output, durationMs);
    return untrustedContent ? { ...result, untrustedContent } : result;
  } catch (error) {
    return await failToolCallHandler(handler, maskToolErrorSecrets(error, resolvedSecretValues));
  } finally {
    releaseAccountActionApprover?.();
    unlinkParentAbort();
  }
}
