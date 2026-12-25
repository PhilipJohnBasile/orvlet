import { repositoryToolEpisode } from "../../tool/repository-episode.js";
import { projectInterviewToolChoice } from "../../project-interview/runtime.js";
import {
  applyForkPrefix,
  FORK_PREFIX_PARTS,
  forkedRequestFits,
  forkedRequestTokens,
  isForkableSession,
  type ForkStepSnapshot,
} from "../fork-prefix.js";
import { buildProviderUsageTokenOverride } from "./compact-token-override.js";
import { runWithModelInvocationContext, traceContextToLogContext } from "../deps.js";
import {
  effectiveModelInputFormat,
  imageRejectingModelKey,
  logModelRequestMediaSummary,
  logMediaBudgetProjection,
  logMediaCapabilityProjection,
  normalizeModelToolCallsForRuntime,
  projectMessagesWithMediaAttachmentPaths,
  projectMessagesForInputFormat,
  projectMessagesForMediaBudget,
} from "../helpers/index.js";
import type { RunModelTextRequestOptions, RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { modelRequestTokenLimitLogContext } from "./model-token-limits.js";
import { createRefreshRuntimeHeadersBeforeModelAttempt } from "./model-runtime-headers.js";
import { resolveModelRequestSessionTypeFromTaskType } from "./model-request-session-type.js";
import { buildRequestDocumentCandidates } from "./context-document-receipts.js";
import { persistTasteRequestStart } from "./taste-reply-attribution.js";
import { runModelStream } from "./model-stream-request.js";
import { replayLearnedShortcut } from "./learned-shortcut-replay.js";
import { buildRuntimeContextUsageDetail } from "./context-usage-detail-runtime.js";
import { describeVideosForModel } from "./video-assist.js";
import { describeImagesForTextModel } from "./vision-assist.js";

export async function runModelTextRequest(
  this: AgentRuntimeInternal,
  options: RunModelTextRequestOptions,
): Promise<RuntimeModelTextResult> {
  // An exact learned shortcut replays its recorded steps through the executor and never reaches
  // the model (specs/learned-shortcut-replay.md, "Exact re-trigger only").
  const episode = repositoryToolEpisode(this.executor);
  const shortcut = episode ? undefined : await replayLearnedShortcut.call(this, options);
  if (shortcut) return shortcut;
  const model = options.model;
  const executionModelSelection = {
    providerId: model.providerId,
    modelId: model.modelId,
  };
  // The turn is overridden by the parent runtime's default model, and the foreground child is rebuilt.
  // At request time it reads the session configuration, so provider options/capabilities are distributed with this model.
  // When a snapshot exists at turn time, it must be captured as a whole in the snapshot, not fall back to the user model field with `??`.
  const mediaPathMessages = await projectMessagesWithMediaAttachmentPaths(
    options.messages,
    this.artifactStore,
  );
  // A model this task saw reject images is sent text notes instead
  // (specs/provider-neutral-models.md "Images a model rejects").
  const requestInputFormat = effectiveModelInputFormat(
    model.properties.inputFormat,
    this.imageRejectingModels?.has(imageRejectingModelKey(model)) === true,
  );
  const videoMessages = await describeVideosForModel(this, options, mediaPathMessages);
  const visionMessages = requestInputFormat.supportsImage ? videoMessages
    : await describeImagesForTextModel(this, options, projectMessagesForMediaBudget(videoMessages, {
      latestRealUserMessageIndex: options.latestRealUserMessageIndex,
    }).messages);
  const capabilityProjection = projectMessagesForInputFormat(
    visionMessages,
    requestInputFormat,
  );
  logMediaCapabilityProjection(this.logger, options.traceContext, capabilityProjection, {
    event: "model.request.media_capability_projection",
    message: "Model request media capability projection",
    model: `${model.providerId}/${model.modelId}`,
  });
  const mediaProjection = projectMessagesForMediaBudget(capabilityProjection.messages, {
    latestRealUserMessageIndex: options.latestRealUserMessageIndex,
  });
  logMediaBudgetProjection(this.logger, options.traceContext, mediaProjection, {
    event: "model.request.media_projection",
    message: "Model request media budget projection",
  });
  const projectedOptions =
    mediaProjection.messages === options.messages
      ? options
      : { ...options, messages: mediaProjection.messages };
  logModelRequestMediaSummary(this.logger, projectedOptions.traceContext, {
    incomingMessages: options.messages,
    mediaProjection,
    providerMessages: projectedOptions.messages,
  });
  // Normally requested transmission model level effective the budget, Compact Transmitted min(effective, 20K) of summary
  // The task budget; adapter Only do provider Compatibility and no longer independence global cap.
  const modelInvocationContext = {
    contextDocuments: buildRequestDocumentCandidates(this, options.documentSourceEntries ?? options.sourceEntries ?? [], projectedOptions.messages),
    metadata: traceContextToLogContext(projectedOptions.traceContext),
    ...(options.withheldTools?.length ? { withheldTools: options.withheldTools } : {}),
    modelRequestSessionType: resolveModelRequestSessionTypeFromTaskType(this.config.taskType),
    // Re-test budget and access ports are not set here: they are runtime The field, by createRuntimeModel Tie it to the handle turn step The same source is called with the model inside the tool.
    modelCall: {
      // Normal Agent Step Previously only based metadata.querySource in Adapter The repressive
      // operation/actor; When the metadata is changed or missed, it is misleading tool_internal_model_call.
      // Runtime It has already the original executive meaning, it should be directly declared at the request border, the old display is only compatible with the bottom.
      actorKind: this.agentTelemetry.actorKind,
      operation: "agent_step" as const,
      operationId: projectedOptions.traceContext.spanId,
      ...(projectedOptions.streamRecovery
        ? {
            callCause: "recovery" as const,
            attributes: {
              streamRecoveryNumber: projectedOptions.streamRecovery.retryNumber,
            },
          }
        : {}),
    },
    statusSink: this.createModelStatusSink(projectedOptions.traceContext, projectedOptions.events, {
      ...(projectedOptions.onModelNetworkStatus
        ? { onStatus: projectedOptions.onModelNetworkStatus }
        : {}),
      ...(projectedOptions.streamRecovery
        ? { streamRecovery: projectedOptions.streamRecovery }
        : {}),
    }),
    traceContext: projectedOptions.traceContext,
    // Raw provider activity for the sleep watch (specs/interrupted-turns.md).
    onProviderStreamActivity: () => {
      this.lastProviderStreamActivityAt = Date.now();
    },
    refreshRuntimeHeadersBeforeAttempt: createRefreshRuntimeHeadersBeforeModelAttempt(this, {
      abortSignal: projectedOptions.abortSignal,
      model,
      traceContext: projectedOptions.traceContext,
    }),
    // SSE After the exit core recovery Request for new applications; these requests are adapter It seems all attempt=1,
    // must be given recovery The number of times passes, and you can idle timeout The first request window is increased by time.
    streamIdleTimeoutRetryNumber: projectedOptions.streamRecovery?.retryNumber,
    streamRecovery: projectedOptions.streamRecovery,
  };
  // Forked subagents (specs/forked-subagents.md): a fork child's step starts with the parent's last
  // request; a task's own main session keeps its last request for forks, in memory only.
  const ownRequest = { messages: projectedOptions.messages, tools: projectedOptions.tools };
  let forkedRequest = ownRequest;
  const forkPrefix = this.config.forkPrefix;
  if (forkPrefix && this.forkPrefixDropped !== true) {
    // The seed takes the same input-format projection as the child's own messages.
    const seedMessages = projectMessagesForInputFormat([...forkPrefix.snapshot.messages], requestInputFormat).messages;
    const candidate = applyForkPrefix(
      ownRequest,
      { messages: seedMessages, ...(forkPrefix.snapshot.tools ? { tools: forkPrefix.snapshot.tools } : {}) },
      FORK_PREFIX_PARTS,
    );
    const childUsage = buildProviderUsageTokenOverride(options.messages, options.sourceEntries ?? [])?.tokenCount;
    const tokens = forkedRequestTokens({
      snapshot: forkPrefix.snapshot,
      childMessages: ownRequest.messages,
      childTools: ownRequest.tools,
      ...(childUsage === undefined ? {} : { childProviderUsageTokens: childUsage }),
    });
    if (forkedRequestFits(tokens, model.properties.contextWindow)) {
      forkedRequest = { messages: candidate.messages, tools: candidate.tools ?? [] };
    } else {
      // The seed would crowd the window and the child's compaction cannot shrink it: continue as an
      // ordinary subagent from here on (specs/forked-subagents.md "5. The context window").
      this.forkPrefixDropped = true;
      this.logger?.warn("Fork child dropped its seed near the context window", {
        ...traceContextToLogContext(projectedOptions.traceContext),
        event: "subagent.fork.prefix_dropped",
        module: "core.runtime",
        estimatedTokens: tokens,
        contextWindow: model.properties.contextWindow,
      });
    }
  }
  if (episode) {
    forkedRequest = {
      ...forkedRequest,
      tools: episode.toolsForRequest(forkedRequest.tools ?? [], options.traceContext, options.modelStepIndex),
    };
  }
  // A task's main session keeps this step's request, and the tool calls it produces, for forks.
  let stepSnapshot: ForkStepSnapshot | undefined;
  if (!forkPrefix && isForkableSession(this)) {
    stepSnapshot = {
      messages: forkedRequest.messages,
      ...(forkedRequest.tools ? { tools: forkedRequest.tools } : {}),
      providerId: String(model.providerId),
      modelId: String(model.modelId),
      toolCallIds: new Set(),
    };
    this.forkStepSnapshot = stepSnapshot;
  }
  const generationDefaults = this.config.agentProfile?.generationDefaults;
  const outputLimit =
    generationDefaults?.maxOutputTokens !== undefined
      ? Math.min(
          generationDefaults.maxOutputTokens,
          projectedOptions.maxOutputTokens ?? Number.POSITIVE_INFINITY,
          model.optionSpecs.maxOutputTokens.max,
        )
      : projectedOptions.maxOutputTokens;
  const modelRequest = {
    messages: forkedRequest.messages,
    tools: forkedRequest.tools,
    toolChoice: projectInterviewToolChoice(this, projectedOptions.traceContext.turnId, forkedRequest.tools ?? []),
    abortSignal: projectedOptions.abortSignal,
    ...(generationDefaults?.temperature !== undefined
      ? { temperature: generationDefaults.temperature }
      : {}),
    ...(generationDefaults?.topP !== undefined ? { topP: generationDefaults.topP } : {}),
    ...(generationDefaults?.topK !== undefined ? { topK: generationDefaults.topK } : {}),
    ...(outputLimit !== undefined
      ? { options: { maxOutputTokens: outputLimit } }
      : {}),
  };

  this.logger?.debug(
    "Model request token limits",
    modelRequestTokenLimitLogContext({
      contextWindow: model.properties.contextWindow,
      maxOutputTokens: projectedOptions.maxOutputTokens,
      modelContextBudgetStrategy: this.config.modelContextBudgetStrategy,
      traceContext: projectedOptions.traceContext,
    }),
  );
  const contextUsageSnapshot = this.buildContextUsageSnapshot(projectedOptions);
  const contextUsageBreakdown = this.buildContextUsageBreakdownFromSnapshot(contextUsageSnapshot);
  this.logContextUsageSnapshot(projectedOptions, contextUsageSnapshot);
  const contextUsageDetail = buildRuntimeContextUsageDetail(this, projectedOptions, contextUsageSnapshot);

  const tasteAttribution = await persistTasteRequestStart(this, options.assistantMessageId, options.traceContext, modelRequest.messages);

  if (!this.shouldStreamModelText()) {
    const result = await runWithModelInvocationContext(modelInvocationContext, () =>
      model.generateText(modelRequest),
    );
    // Non-streaming providers still project the exact reply's durable instruction receipt.
    if (tasteAttribution && result.text && !options.abortSignal?.aborted) {
      for (const [kind, delta] of [["text_start", ""], ["text_delta", result.text], ["text_end", ""]] as const) {
        await this.emitModelStreamingEvent({ kind, delta, done: false, assistantMessageId: options.assistantMessageId, ...(kind === "text_start" ? { tasteAttribution } : {}) }, options.traceContext, options.events);
      }
    }
    const normalizedToolCalls = normalizeModelToolCallsForRuntime(result.toolCalls, {
      logger: this.logger,
      model: executionModelSelection,
      source: "generateText",
      traceContext: projectedOptions.traceContext,
    });
    return {
      ...result,
      ...(contextUsageBreakdown.length > 0 ? { contextUsageBreakdown } : {}),
      contextUsageDetail,
      toolCalls: normalizedToolCalls,
    };
  }

  return runModelStream.call(this, {
    tasteAttribution,
    options,
    modelInvocationContext,
    modelRequest,
    executionModelSelection,
    stepSnapshot,
    contextUsageBreakdown,
    contextUsageDetail,
  });
}
