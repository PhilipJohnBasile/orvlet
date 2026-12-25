import { TURN_BRIEF_QUERY_SOURCE } from "@orvlet/shared/turn-briefs";
import { modelRequestCostUsd } from "../helpers/model-request-cost.js";
import {
  SessionEventType,
  createChildTraceContext,
  runWithModelInvocationContext,
  traceContextToLogContext,
} from "../deps.js";
import type {
  ModelInputMessage,
  ModelSelection,
  ModelRequest,
  ModelToolCall,
  ModelToolContract,
  ModelUsage,
  SessionEvent,
  TraceContext,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { createRefreshRuntimeHeadersBeforeModelAttempt } from "./model-runtime-headers.js";
import { recordModelUsageFact } from "./usage-observability.js";
import { createRuntimeModel } from "./runtime-model.js";
import { normalizeStreamError } from "../helpers/index.js";
import { auxiliaryModelOptions } from "../../model/auxiliary-model-options.js";
import {
  APPROVAL_REVIEW_QUERY_SOURCE,
  SHELL_POLICY_REVIEW_QUERY_SOURCE,
} from "@orvlet/shared/approval-reviewer";

const WORKSPACE_GENERATE_TEXT_TIMEOUT_MS = 60_000;
const CONNECTIVITY_PROBE_MAX_OUTPUT_TOKENS = 1;
// Detection requests use a fixed minimal prompt to avoid excessive reasoning expenditure; do not change the role, text, or mix the session history.
const CONNECTIVITY_PROBE_SYSTEM = "You are Orvlet connectivity probe.";
const CONNECTIVITY_PROBE_USER = "hi";
const GIT_COMMIT_MESSAGE_QUERY_SOURCE = "git_commit_message";
export const VISION_ASSIST_QUERY_SOURCE = "vision_assist";
export const VIDEO_ASSIST_QUERY_SOURCE = "video_assist";
/** Screenshot grounding on a local vision model; detached so the screenshot is not a session event. */
export const COMPUTER_USE_GROUNDING_QUERY_SOURCE = "computer_use_grounding";
/** scam_review screenshot transcription on a local vision model (specs/scam-review.md); detached. */
export const SCAM_REVIEW_QUERY_SOURCE = "scam_review_vision";

export interface WorkspaceGenerateTextInput {
  selection: ModelSelection;
  prompt?: string;
  messages?: ModelInputMessage[];
  tools?: ModelToolContract[];
  querySource: string;
  maxOutputTokens?: number;
  parentUserMessageId?: string;
  /** Retry budget of this request; review requests pass a single attempt. */
  modelRetryBudget?: import("@orvlet/contracts").ModelRetryBudget;
  /** A JSON schema the provider enforces on the reply (typed decisions, specs/typed-decisions.md). */
  responseJsonSchema?: import("@orvlet/contracts").JsonSchema;
  /** Sampling temperature for this request; absent keeps the model's default sampling. */
  temperature?: number;
  /** A typed decision request: score this reply for confidence whatever the task routing says. */
  decisionTokenConfidence?: boolean;
}

export interface WorkspaceGenerateTextResult {
  text: string;
  selection: ModelSelection;
  finishReason: string;
  usage?: ModelUsage;
  toolCalls?: ModelToolCall[];
  costUsd?: number;
  /** Provider evidence for this reply, such as token confidence; never invented when absent. */
  providerMetadata?: Record<string, unknown>;
}

export interface ModelConnectivityTestInput {
  selection: ModelSelection;
}

export async function testModelConnectivity(
  this: AgentRuntimeInternal,
  input: ModelConnectivityTestInput,
  options?: { abortSignal?: AbortSignal; traceContext?: TraceContext },
): Promise<void> {
  const baseModel = createRuntimeModel(this, { selection: input.selection });
  // Connection detection does not need to generate original text; reuse the support-generated 5,000 budget to wait for excess reasoning and output.
  // Independence is limited to 1 Token; keep using the minimum open archive and do not change the budget for other support calls.
  const model = baseModel.bind({
    reasoningLevel: baseModel.optionSpecs.reasoningLevel.values[0]!,
    maxOutputTokens: CONNECTIVITY_PROBE_MAX_OUTPUT_TOKENS,
  });
  const traceContext = createChildTraceContext(options?.traceContext ?? this.rootTraceContext, {
    attributes: {
      providerId: String(model.providerId),
      modelId: String(model.modelId),
      querySource: "provider_settings_connectivity",
    },
  });
  const abortSignal =
    options?.abortSignal ?? AbortSignal.timeout(WORKSPACE_GENERATE_TEXT_TIMEOUT_MS);
  const request: ModelRequest = {
    abortSignal,
    messages: [
      { role: "system", content: CONNECTIVITY_PROBE_SYSTEM },
      { role: "user", content: CONNECTIVITY_PROBE_USER },
    ],
  };
  let finished = false;
  await runWithModelInvocationContext(
    {
      metadata: traceContextToLogContext(traceContext),
      modelRequestSessionType: "other",
      modelCall: { operation: "workspace_generate_text" },
      statusSink: this.createModelStatusSink(traceContext, []),
      traceContext,
      refreshRuntimeHeadersBeforeAttempt: createRefreshRuntimeHeadersBeforeModelAttempt(this, {
        abortSignal,
        model,
        traceContext,
      }),
    },
    async () => {
      for await (const event of model.streamText(request)) {
        if (event.type === "error") throw normalizeStreamError(event.error);
        if (event.type === "finish") finished = true;
      }
    },
  );
  if (!finished) throw new Error("Models of Connectivity Testing finish Before the incident ended");
}

export async function generateWorkspaceText(
  this: AgentRuntimeInternal,
  input: WorkspaceGenerateTextInput,
  options?: { abortSignal?: AbortSignal; traceContext?: TraceContext; onTextDelta?: (delta: string) => void },
): Promise<WorkspaceGenerateTextResult> {
  assertWorkspaceModelInput(input);
  const querySource = input.querySource.trim() || "workspace_generate_text";
  const traceContext = options?.traceContext ?? this.rootTraceContext;
  const operationTelemetry = this.agentTelemetry.detached({
    executionKind: "foreground",
    operation:
      querySource === GIT_COMMIT_MESSAGE_QUERY_SOURCE
        ? "workspace_git_commit_message"
        : "workspace_generate_text",
    targetKind: "workspace",
    trigger: "user",
    traceContext,
  });
  return operationTelemetry.run(async () => {
    try {
      const result = await generateWorkspaceTextImpl.call(this, input, options);
      operationTelemetry.setResultType("text");
      operationTelemetry.finishCompleted();
      return result;
    } catch (error) {
      if (options?.abortSignal?.aborted) {
        operationTelemetry.finishCancelled("abort_signal");
      } else {
        operationTelemetry.finishFailed("execute", "unknown", error);
      }
      throw error;
    }
  });
}

async function generateWorkspaceTextImpl(
  this: AgentRuntimeInternal,
  input: WorkspaceGenerateTextInput,
  options?: { abortSignal?: AbortSignal; traceContext?: TraceContext; onTextDelta?: (delta: string) => void },
): Promise<WorkspaceGenerateTextResult> {
  const detachedAuxiliary = input.querySource === TURN_BRIEF_QUERY_SOURCE || input.querySource === VISION_ASSIST_QUERY_SOURCE || input.querySource === VIDEO_ASSIST_QUERY_SOURCE || input.querySource === COMPUTER_USE_GROUNDING_QUERY_SOURCE || input.querySource === SCAM_REVIEW_QUERY_SOURCE;
  assertWorkspaceModelInput(input);
  const requestedSelection = input.selection;
  const querySource = input.querySource.trim() || "workspace_generate_text";
  const baseModel = createRuntimeModel(this, { selection: requestedSelection });
  // Support requests require a minimum open file, not a scan; off/nothink is forcibly closed after the name.
  // The approval reviewer (specs/approval-reviewer.md) is also an auxiliary call: minimal reasoning.
  const model =
    querySource === GIT_COMMIT_MESSAGE_QUERY_SOURCE ||
    querySource === APPROVAL_REVIEW_QUERY_SOURCE ||
    querySource === SHELL_POLICY_REVIEW_QUERY_SOURCE ||
    detachedAuxiliary
      ? baseModel.bind(auxiliaryModelOptions(baseModel))
      : baseModel;
  const baseTraceContext = options?.traceContext ?? this.rootTraceContext;
  const modelTraceContext = createChildTraceContext(baseTraceContext, {
    attributes: {
      model: `${model.providerId}/${model.modelId}`,
      querySource,
    },
  });

  const events: SessionEvent[] = [];
  const messages: ModelInputMessage[] = input.messages
    ? input.messages.map((message) => ({ ...message }))
    : [{ role: "user", content: input.prompt!.trim() }];
  const tools = input.tools ?? [];
  const modelRequestEvent = this.createEvent(
    SessionEventType.ModelRequest,
    {
      messages,
      providerId: String(model.providerId),
      modelId: String(model.modelId),
      querySource,
      toolCount: tools.length,
    },
    modelTraceContext,
  );
  if (!detachedAuxiliary) await this.appendEvent(modelRequestEvent, modelTraceContext);
  events.push(modelRequestEvent);

  const modelStartedAt = Date.now();
  const networkEventStartIndex = events.length;
  const abortSignal =
    options?.abortSignal ?? AbortSignal.timeout(WORKSPACE_GENERATE_TEXT_TIMEOUT_MS);
  // Git Commit Callers have been fixed 256, Core Again by querySource Getting off, creating a false interface.
  // General generate entries only deal with the real budgets provided by the caller; Git Support calls are no longer fake by upward fixed limit.
  const requestMaxOutputTokens =
    querySource === GIT_COMMIT_MESSAGE_QUERY_SOURCE ? undefined : input.maxOutputTokens;

  const modelRequest = {
    abortSignal,
    messages,
    tools,
    ...(input.responseJsonSchema ? { responseJsonSchema: input.responseJsonSchema } : {}),
    ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
    ...(requestMaxOutputTokens === undefined
      ? {}
      : { options: { maxOutputTokens: requestMaxOutputTokens } }),
  };

  if (detachedAuxiliary) {
    await recordModelUsageFact(this, { events, model, networkEventStartIndex, querySource,
      startedAt: modelStartedAt, status: "running", strict: true, traceContext: modelTraceContext,
      parentUserMessageId: input.parentUserMessageId as import("@orvlet/contracts").MessageId | undefined });
  }
  const result = await runWithModelInvocationContext(
    {
      metadata: traceContextToLogContext(modelTraceContext),
      modelRequestSessionType: "other" as const,
      oneShotSideRequest: true,
      ...(input.decisionTokenConfidence ? { decisionTokenConfidence: true as const } : {}),
      modelCall: {
        operation:
          querySource === GIT_COMMIT_MESSAGE_QUERY_SOURCE
            ? "workspace_git_commit_message"
            : "workspace_generate_text",
        ...(querySource === GIT_COMMIT_MESSAGE_QUERY_SOURCE && model.options.reasoningLevel
          ? { reasoning: { requestedLevel: model.options.reasoningLevel } }
          : {}),
      },
      statusSink: detachedAuxiliary ? {
        publish: async (payload) => { events.push(this.createEvent(SessionEventType.ModelNetworkStatus, payload, modelTraceContext)); },
      } : this.createModelStatusSink(modelTraceContext, events),
      traceContext: modelTraceContext,
      refreshRuntimeHeadersBeforeAttempt: createRefreshRuntimeHeadersBeforeModelAttempt(this, {
        abortSignal,
        model,
        traceContext: modelTraceContext,
      }),
      // A caller's one-attempt budget (review requests) survives this context.
      ...(input.modelRetryBudget ? { modelRetryBudget: input.modelRetryBudget } : {}),
    },
    () =>
      // Streamed to the caller (specs/inline-prompt-editing.md) when it asked and no tools are offered.
      options?.onTextDelta && tools.length === 0
        ? collectStreamedText(model.streamText(modelRequest), options.onTextDelta)
        : model.generateText(modelRequest),
  ).catch(async (error: unknown) => {
    if (!detachedAuxiliary || !this.shuttingDown) await recordModelUsageFact(this, {
      error,
      events,
      model,
      networkEventStartIndex,
      querySource,
      startedAt: modelStartedAt,
      status: abortSignal.aborted ? "cancelled" : "error",
      strict: detachedAuxiliary,
      parentUserMessageId: input.parentUserMessageId as import("@orvlet/contracts").MessageId | undefined,
      traceContext: modelTraceContext,
    });
    throw error;
  });

  const toolCalls = this.extractToolCallsFromResult(result);
  const modelCompleteEvent = this.createEvent(
    SessionEventType.ModelComplete,
    {
      content: result.text,
      querySource,
      stopReason: result.finishReason,
      toolCallCount: toolCalls.length,
      usage: result.usage,
    },
    modelTraceContext,
  );
  if (!detachedAuxiliary) await this.appendEvent(modelCompleteEvent, modelTraceContext);
  events.push(modelCompleteEvent);
  if (!detachedAuxiliary || !this.shuttingDown) await recordModelUsageFact(this, {
    events,
    model,
    networkEventStartIndex,
    querySource,
    result,
    startedAt: modelStartedAt,
    status: "completed",
    strict: detachedAuxiliary,
    parentUserMessageId: input.parentUserMessageId as import("@orvlet/contracts").MessageId | undefined,
    toolCallCount: toolCalls.length,
    traceContext: modelTraceContext,
  });

  return {
    text: result.text,
    costUsd: modelRequestCostUsd(model, result.usage),
    selection: {
      providerId: requestedSelection.providerId,
      modelId: requestedSelection.modelId,
      ...(requestedSelection.options ? { options: { ...requestedSelection.options } } : {}),
    },
    finishReason: result.finishReason,
    usage: result.usage,
    ...(result.providerMetadata ? { providerMetadata: result.providerMetadata } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

function assertWorkspaceModelInput(input: WorkspaceGenerateTextInput): void {
  if (input.messages && input.messages.length > 0) return;
  if (input.prompt?.trim()) return;
  throw new Error("Model text is created prompt or messages must not be empty");
}

/** A generateText-shaped result from a stream, passing each text delta on as it arrives. */
async function collectStreamedText(
  events: AsyncIterable<import("@orvlet/contracts").ModelStreamEvent>,
  onTextDelta: (delta: string) => void,
): Promise<import("@orvlet/contracts").ModelTextResult> {
  let text = "";
  let finish: { finishReason: string; usage: import("@orvlet/contracts").ModelUsage } | undefined;
  for await (const event of events) {
    if (event.type === "error") throw normalizeStreamError(event.error);
    if (event.type === "text_delta") {
      text += event.text;
      if (event.text) onTextDelta(event.text);
    }
    if (event.type === "finish") finish = { finishReason: event.finishReason, usage: event.usage };
  }
  if (!finish) throw new Error("The model stream ended without a finish event.");
  return { text, finishReason: finish.finishReason, usage: finish.usage };
}
