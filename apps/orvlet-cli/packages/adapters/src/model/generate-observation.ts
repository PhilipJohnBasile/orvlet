import { providerPromptCacheProjection } from "./prompt-cache-attribution-row-1386.js";
import { takeCacheUsageReport, takeWireCacheControls } from "./provider-cache-controls-row-1500.js";
import type { Logger } from "@orvlet/contracts";
import type { ClassifiedModelFailure } from "./failure-classifier.js";
import { unwrapRetryError } from "./failure-inspection.js";
import { detectProviderBusinessFinishError } from "./provider-finish-business-error.js";
import {
  normalizeReasoning,
  normalizeSources,
  normalizeToolCalls,
  normalizeToolResults,
  normalizeUsage,
  orderGeneratedContent,
} from "./runner-normalization.js";
import { recordGenerateTextDebug } from "./runner-debug.js";
import { getGenerateTextResultMetadata, logGenerateTextDiagnostics } from "./runner-diagnostics.js";
import { normalizeModelNetworkHeaders, sanitizeModelNetworkHeaders } from "./runner-network-headers.js";
import { createAttemptStatusContext, publishModelStatus } from "./runner-status.js";
import type { AiSdkModelTextRequest, ResolvedAiSdkModel } from "./runner-runtime.js";
import { modelFailureStatusFields, providerRequestIdFromHeaders } from "./runner-failure-attribution.js";
import { type AttemptAdmission } from "./request-admission.js";
import type { AiSdkGenerateTextOptions, AiSdkGenerateTextResult } from "./runner-runtime.js";
import type { GenerateTextInput } from "./generate-types.js";
import { statusPublishOptions } from "./generate-status.js";
import { serializeStructuredOutput } from "./generate-result.js";
import { recoverQwenXmlToolCalls } from "./xml-tool-call-recovery.js";

export interface GenerateAttemptObservation {
  attempt: number;
  attemptRequest: AiSdkModelTextRequest;
  startedAt: number;
  isDev: boolean;
  options?: AiSdkGenerateTextOptions;
  recordModelIO: boolean;
  resolved: ResolvedAiSdkModel;
  statusContext: ReturnType<typeof createAttemptStatusContext>;
  admission: AttemptAdmission;
  requestHeaderCount: number;
  requestHeaders: Record<string, string>;
}

export function projectGenerateCompletion(
  request: AiSdkModelTextRequest,
  resolved: ResolvedAiSdkModel,
  result: AiSdkGenerateTextResult,
  logger?: Logger,
) {
  const rawResponseHeaders = getGenerateTextResultMetadata(result)?.response?.headers;
  const responseHeaders = sanitizeModelNetworkHeaders(rawResponseHeaders);
  // Read from the raw headers: the sanitized map keeps names only (specs/request-timing.md).
  const providerRequestId = providerRequestIdFromHeaders(normalizeModelNetworkHeaders(rawResponseHeaders));
  const providerBusinessFinishError = detectProviderBusinessFinishError({
    providerId: String(resolved.providerId),
    providerKind: resolved.providerKind,
    source: {
      finishReason: result.finishReason,
      providerMetadata: result.providerMetadata,
      rawFinishReason: (result.providerMetadata as Record<string, unknown> | undefined)
        ?.rawFinishReason,
      response: (result as unknown as { response?: unknown }).response,
    },
  });
  if (providerBusinessFinishError) {
    throw providerBusinessFinishError;
  }
  const usage = normalizeUsage(result.totalUsage ?? result.usage);
  let toolCalls = normalizeToolCalls(result, logger, resolved.providerKind === "openai" ? resolved.toolWire : undefined);
  const toolResults = normalizeToolResults(result, toolCalls);
  const sources = normalizeSources(result);
  let text = request.responseJsonSchema
    ? serializeStructuredOutput(result)
    : result.text;
  if (
    (!toolCalls || toolCalls.length === 0) &&
    !request.responseJsonSchema &&
    resolved.providerKind === "openai-compatible" &&
    result.finishReason !== "length" &&
    (request.tools?.length ?? 0) > 0 &&
    text.includes("<function=")
  ) {
    const recovered = recoverQwenXmlToolCalls(
      text,
      request.tools!.map((tool) => tool.name),
    );
    if (recovered.kind === "calls" && recovered.calls.length > 0) {
      toolCalls = recovered.calls.map((call) => ({
        id: `call_${crypto.randomUUID().replace(/-/g, "")}`,
        name: call.name,
        input: call.input,
      }));
      text = recovered.text;
    }
  }
  const reasoning = normalizeReasoning(result.reasoning);
  const textBlocks = orderGeneratedContent(result, { text, reasoning, toolCalls });
  const reasoningLength = (reasoning ?? []).reduce(
    (total, block) => total + block.text.length,
    0,
  );
  return {
    responseHeaders,
    providerRequestId,
    usage,
    toolCalls,
    toolResults,
    sources,
    text,
    textBlocks,
    reasoning,
    reasoningLength,
  };
}

export function observeGenerateCompletion(
  input: GenerateTextInput,
  observation: GenerateAttemptObservation & { options: AiSdkGenerateTextOptions },
  completion: ReturnType<typeof projectGenerateCompletion>,
  result: AiSdkGenerateTextResult,
  completedAt: number,
): Promise<void> {
  const { attempt, attemptRequest, startedAt, isDev, options, recordModelIO, resolved, statusContext, admission, requestHeaderCount, requestHeaders } = observation;
  const { toolCalls, usage, responseHeaders, providerRequestId } = completion;
  recordGenerateTextDebug({
    modelIoFullRetentionEnabled: input.modelIoFullRetentionEnabled,
    attempt,
    debugDir: input.debugDir,
    isDev,
    normalizedToolCalls: toolCalls,
    options,
    recordModelIO,
    request: attemptRequest,
    requestId: statusContext.requestId,
    resolved,
    result,
    startedAt,
  });
  logGenerateTextDiagnostics({
    attempt,
    completedAt,
    logger: input.logger,
    result,
    statusContext,
    startedAt,
    toolCallCount: toolCalls?.length ?? 0,
    usage,
  });
  return publishModelStatus(
    {
      ...statusContext,
      attempt,
      durationMs: completedAt - startedAt,
      finishReason: result.finishReason,
      requestHeaderCount,
      requestHeaders,
      responseHeaderCount: Object.keys(responseHeaders).length,
      responseHeaders,
      providerRequestId,
      timestamp: new Date(completedAt).toISOString(),
      cacheMissCause: input.request.abortSignal?.aborted ? undefined : input.promptCacheObserver?.observe({
        sessionId: statusContext.sessionId,
        querySource: statusContext.querySource,
        providerId: String(statusContext.providerId),
        providerKind: statusContext.providerKind,
        providerBaseUrl: resolved.baseURL,
        modelId: String(statusContext.modelId),
        startedAt,
        ...providerPromptCacheProjection(options),
        usage: usage ?? {},
      }),
      cacheControls: takeWireCacheControls(statusContext.requestId),
      cacheUsageReport: takeCacheUsageReport(statusContext.requestId),
      type: "model_request_completed",
      usage,
    },
    statusPublishOptions(input, admission),
  );

}

export function observeGenerateFailure(
  input: GenerateTextInput,
  observation: GenerateAttemptObservation,
  failed: {
    error: unknown;
    completedAt: number;
    failure: ClassifiedModelFailure;
    canRetry: boolean;
    responseHeaders: Record<string, string>;
  },
): Promise<void> {
  const { attempt, attemptRequest, startedAt, isDev, options, recordModelIO, resolved, statusContext, admission, requestHeaderCount, requestHeaders } = observation;
  const { error, completedAt, failure, canRetry, responseHeaders } = failed;
  if (options) {
    recordGenerateTextDebug({
      modelIoFullRetentionEnabled: input.modelIoFullRetentionEnabled,
      attempt,
      debugDir: input.debugDir,
      error,
      isDev,
      normalizedToolCalls: undefined,
      options,
      recordModelIO,
      request: attemptRequest,
      requestId: statusContext.requestId,
      resolved,
      startedAt,
    });
  }
  return publishModelStatus(
    {
      ...statusContext,
      attempt,
      durationMs: completedAt - startedAt,
      message: failure.message,
      reason: failure.reason,
      requestHeaderCount,
      requestHeaders,
      responseHeaderCount: Object.keys(responseHeaders).length,
      responseHeaders,
      retryable: canRetry,
      statusCode: failure.statusCode,
      ...modelFailureStatusFields(error, failure, options ? "response" : "prepare"),
      timestamp: new Date(completedAt).toISOString(),
      type: "model_request_failed",
    },
    {
      ...statusPublishOptions(input, admission),
      failureError: unwrapRetryError(error),
    },
  );

}
