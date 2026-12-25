import {
  CoreErrorType,
  createChildTraceContext,
  createCoreError,
  createRootTraceContext,
  getCurrentTraceContext,
  traceContextToLogContext,
  type ToolExecutionSpanWriter,
} from "@orvlet/contracts";
import type { RepositoryToolEpisode } from "../repository-episode.js";
import { prepareInitialToolExecutionInput } from "../input-normalization.js";
import type { ToolExecutionResult, ExecutableToolCall } from "../types.js";
import type { BackgroundTaskTracker } from "./background-tasks.js";
import {
  createErrorResult,
  createToolHandlerFailureError,
  isToolHandlerFailure,
} from "./errors.js";
import { emitToolCallError } from "./events.js";
import { runToolCallWithTelemetry } from "./telemetry.js";
import type { ToolExecuteOptions, ToolExecutorDeps } from "./types.js";
import {
  createIncompleteRepairedMutatingToolInputError,
  createUnparsedToolInputError,
  malformedToolInputMessage,
  validateInitialModelToolInput,
} from "./validation.js";
import { resolveToolEntryModelContract } from "../model-contract.js";
import { prepareToolCallAdmission } from "./call-runner-admission.js";
import { isEmptyToolName } from "./call-runner-error-policy.js";
import { resolveUnattendedPermissionMode } from "@orvlet/shared/dec2026-audit-hardening";
import { resolveToolTurnOrigin } from "./unattended-capability-guard.js";

export async function executeToolCall(
  deps: ToolExecutorDeps,
  backgroundTasks: BackgroundTaskTracker,
  toolCall: ExecutableToolCall,
  options?: ToolExecuteOptions,
  episode?: ReturnType<RepositoryToolEpisode["bind"]>,
): Promise<ToolExecutionResult> {
  const totalStartedAt = Date.now();
  const entry = isEmptyToolName(toolCall.name) ? undefined : deps.registry.get(toolCall.name);
  const canonicalToolCall =
    entry && toolCall.name !== entry.metadata.name
      ? { ...toolCall, name: entry.metadata.name }
      : toolCall;
  // Privacy and Basic Boundaries: Unregistered tool names come from model output and cannot be assumed to be controlled.
  // Business errors still retain the real name so the model can repair; remote Trace is unified as a fixed unknown item.
  const telemetryToolCall = entry ? canonicalToolCall : { ...toolCall, name: "unknown" };
  return runToolCallWithTelemetry(deps, telemetryToolCall, options, (telemetry) =>
    executeToolCallImpl(deps, backgroundTasks, toolCall, totalStartedAt, options, telemetry, episode),
  );
}

async function executeToolCallImpl(
  deps: ToolExecutorDeps,
  backgroundTasks: BackgroundTaskTracker,
  toolCall: ExecutableToolCall,
  totalStartedAt: number,
  options?: ToolExecuteOptions,
  telemetry?: ToolExecutionSpanWriter,
  episode?: ReturnType<RepositoryToolEpisode["bind"]>,
): Promise<ToolExecutionResult> {
  const parentTraceContext =
    options?.traceContext ??
    getCurrentTraceContext() ??
    deps.traceContext ??
    createRootTraceContext({ sessionId: deps.sessionId, turnId: deps.turnId });
  const emptyToolName = isEmptyToolName(toolCall.name);
  const registeredEntry = emptyToolName ? undefined : deps.registry.get(toolCall.name);
  const model = options?.model ?? deps.model;
  const entry = registeredEntry
    ? resolveToolEntryModelContract(registeredEntry, {
        model,
      })
    : undefined;
  const canonicalToolCall =
    entry && toolCall.name !== entry.metadata.name
      ? { ...toolCall, name: entry.metadata.name }
      : toolCall;
  const traceContext = createChildTraceContext(parentTraceContext, {
    sessionId: deps.sessionId,
    turnId: deps.turnId,
    attributes: {
      toolCallId: canonicalToolCall.id,
      toolName: canonicalToolCall.name,
    },
  });
  const traceId = traceContext.traceId;
  const turnId = traceContext.turnId ?? deps.turnId;

  if (!entry) {
    const result = createErrorResult(
      toolCall,
      createCoreError(
        CoreErrorType.ToolNotFound,
        emptyToolName
          ? "Model returned an invalid tool call: tool name is empty."
          : `Tool not found: ${toolCall.name}`,
        {
          context: { toolCallId: toolCall.id, toolName: toolCall.name },
          recoverable: false,
        },
      ),
    );
    if (emptyToolName) {
      // The empty name admission Stage stops will make the model never receive matching results
      // registry-miss The life cycle, but provider The content strictly retains the original empty name returned by the model.
      result.modelContent = `<tool_use_error>Error: No such tool available: ${toolCall.name}</tool_use_error>`;
    }
    // registry miss occurring in handler/ToolCallStarted The old code only fails
    // Return to provider, Not published ToolCallError, V4 tool row Therefore, it is permanent inputStreaming.
    await emitToolCallError(deps, toolCall.id, traceContext, turnId, result.error);
    deps.logger?.warn("Tool call rejected because the tool is not registered", {
      ...traceContextToLogContext(traceContext),
      event: "tool.call.not_found",
      module: "core.tool.executor",
      status: "failed",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
    });
    telemetry?.finishFailed("lookup", "configuration", result.error);
    return result;
  }

  // Root cause of a tool-permission bypass: the executor used to run any registered tool the model
  // named, so a tool that the step's request left out (an agent profile's allowlist, the Compact
  // or Minimal subset, plan mode, a subagent's ceiling, a disabled or deferred tool) still ran when
  // a model called it anyway. A model call runs only when its tool was offered for that request
  // (specs/tool-approvals.md "Only offered tools run"); runtime-internal calls pass no set.
  if (
    options?.offeredToolNames &&
    !options.offeredToolNames.has(toolCall.name) &&
    !options.offeredToolNames.has(entry.metadata.name) &&
    !(
      entry.metadata.compatibilityAliasOf !== undefined &&
      options.offeredToolNames.has(entry.metadata.compatibilityAliasOf)
    )
  ) {
    const result = createErrorResult(
      toolCall,
      createCoreError(
        CoreErrorType.ToolNotFound,
        `Tool ${toolCall.name} is not available in this session.`,
        {
          context: { toolCallId: toolCall.id, toolName: toolCall.name, reason: "not_offered" },
          recoverable: false,
        },
      ),
    );
    result.modelContent = `<tool_use_error>Error: Tool ${toolCall.name} is not available in this session. Use only the tools you were given.</tool_use_error>`;
    await emitToolCallError(deps, toolCall.id, traceContext, turnId, result.error);
    deps.logger?.warn("Tool call rejected because the tool was not offered to the model", {
      ...traceContextToLogContext(traceContext),
      event: "tool.call.not_offered",
      module: "core.tool.executor",
      status: "failed",
      toolCallId: toolCall.id,
      toolName: entry.metadata.name,
    });
    telemetry?.finishFailed("lookup", "configuration", result.error);
    return result;
  }

  // No Full access in an unattended turn (specs/dec-2026-audit-council-upgrades.md): a cron, remote
  // or subagent call in yolo/turbo is evaluated in Ask before changes; the stored mode is untouched.
  // A subagent of a person's attended interactive turn keeps that turn's mode (it keeps the lock).
  const toolOrigin = resolveToolTurnOrigin({
    automationTurn: options?.automationTurn,
    turnOrigin: options?.turnOrigin,
    runtimeScope: deps.runtimeScope,
    // A headless run started with an explicit `--mode yolo` keeps the mode the person chose.
    brokerUnattended: deps.permissionBroker.unattended === true && deps.permissionBroker.fullAccessChosen !== true,
  });
  const mode = resolveUnattendedPermissionMode(
    toolOrigin === "subagent" && deps.attendedSubagent === true ? undefined : toolOrigin,
    deps.getMode(),
  ).mode;

  if (options?.signal?.aborted) {
    const result = createErrorResult(
      canonicalToolCall,
      createCoreError(CoreErrorType.ToolCancelled, "Tool execution cancelled"),
    );
    telemetry?.finishCancelled("abort_signal");
    return result;
  }

  // An adapter marks a call whose JSON arguments could not be parsed (row 3314) or legacy malformed key (row 2398);
  // refuse before input preparation, schema validation, hooks, and permissions so the tool is never run.
  const unparsedInputError = createUnparsedToolInputError(
    canonicalToolCall.name,
    canonicalToolCall.input,
  );
  if (unparsedInputError) {
    const result = createErrorResult(canonicalToolCall, unparsedInputError);
    await emitToolCallError(deps, canonicalToolCall.id, traceContext, turnId, result.error);
    telemetry?.finishFailed("validation", "parse", result.error);
    return result;
  }

  const incompleteMutatingError = createIncompleteRepairedMutatingToolInputError(
    canonicalToolCall.name,
    canonicalToolCall.input,
  );
  if (incompleteMutatingError) {
    const result = createErrorResult(canonicalToolCall, incompleteMutatingError);
    await emitToolCallError(deps, canonicalToolCall.id, traceContext, turnId, result.error);
    telemetry?.finishFailed("validation", "parse", result.error);
    return result;
  }

  const malformedInputMessage = malformedToolInputMessage(canonicalToolCall.input);
  if (malformedInputMessage !== undefined) {
    const result = createErrorResult(
      canonicalToolCall,
      createCoreError(CoreErrorType.ToolExecutionFailed, malformedInputMessage, {
        context: { toolName: canonicalToolCall.name, reason: "malformed_tool_input" },
      }),
    );
    await emitToolCallError(deps, canonicalToolCall.id, traceContext, turnId, result.error);
    telemetry?.finishFailed("validation", "parse", result.error);
    return result;
  }

  const preparedInitialInput = prepareInitialToolExecutionInput({
    entry,
    input: canonicalToolCall.input,
    logger: deps.logger,
  });
  const executionInput = preparedInitialInput.input;
  const initialInputValidation = validateInitialModelToolInput(
    executionInput,
    entry,
    preparedInitialInput.runtimeValidationIssues,
  );
  if (initialInputValidation) {
    const result = createErrorResult(canonicalToolCall, initialInputValidation);
    // schema Failure and registry miss The Companion handler/ToolCallStarted Previous Early Returns; Old Code
    // Just put the failure model back, not published ToolCallError, V4 tool row So in the whole turn to stop
    // Input streaming continues to display "Workflow is being written" while awaiting model generation.
    await emitToolCallError(deps, canonicalToolCall.id, traceContext, turnId, result.error);
    telemetry?.finishFailed("validation", "parse", result.error);
    return result;
  }

  const toolInputValidation = entry.validateInput?.(executionInput, {
    runtimeTaskRegistry: deps.runtimeTaskRegistry,
    executionPort: deps.executionPort,
    bashShellSelection: deps.getBashShellSelection?.() ?? deps.bashShellSelection,
  });
  if (toolInputValidation && isToolHandlerFailure(toolInputValidation)) {
    // tool-specific The language exams are only available in advance handler, The inefficient calls are still in place
    // PreToolUse, Authority and failure hook; Language training must be hook before the end.
    const result = createErrorResult(
      canonicalToolCall,
      createToolHandlerFailureError(canonicalToolCall, toolInputValidation),
    );
    await emitToolCallError(deps, canonicalToolCall.id, traceContext, turnId, result.error);
    // Tools Exclusive Testing Returns with Normal Failure Results, Not Going handler implemented try/catch Failure to accept.
    // First to send ToolCallError Updates the toolbar, re-signal remote detection failure, avoid being recorded as abandoned.
    telemetry?.finishFailed("validation", "parse", result.error);
    return result;
  }
  const permit = episode?.(canonicalToolCall.name, executionInput);
  if (permit && permit.status !== "admitted") {
    const result = createErrorResult(canonicalToolCall, createCoreError(CoreErrorType.ToolExecutionFailed,
      permit.notice, { context: { code: `episode_${permit.status}` }, recoverable: permit.status === "refused" }));
    result.output = { status: permit.status, notice: permit.notice };
    result.modelContent = JSON.stringify(result.output);
    await emitToolCallError(deps, canonicalToolCall.id, traceContext, turnId, result.error);
    telemetry?.finishFailed("validation", "configuration", result.error);
    return result;
  }
  let sequence: Awaited<ReturnType<NonNullable<typeof deps.toolSequencePort>["admit"]>>;
  try {
    sequence = await deps.toolSequencePort?.admit({ name: canonicalToolCall.name, input: executionInput }, String(turnId));
  } catch (error) {
    permit?.complete();
    const result = createErrorResult(canonicalToolCall, createCoreError(CoreErrorType.ToolExecutionFailed,
      error instanceof Error ? error.message : String(error), { recoverable: true }));
    await emitToolCallError(deps, canonicalToolCall.id, traceContext, turnId, result.error);
    telemetry?.finishFailed("validation", "parse", result.error);
    return result;
  }
  try {
    const result = await prepareToolCallAdmission({
      deps, backgroundTasks, toolCall, canonicalToolCall, totalStartedAt, options, telemetry,
      model, entry, mode, traceContext, traceId, turnId, sequence, episodePermit: permit,
      executeNested: (call, callOptions) => executeToolCall(deps, backgroundTasks, call, callOptions, episode),
    }, executionInput);
    await sequence?.complete(result);
    return result;
  } finally { permit?.complete(); sequence?.release(); }
}
