// WebSearch through the backend the user chose in Settings (specs/web-search.md).

import {
  CoreErrorType,
  WebSearchBackendUnavailableError,
  createCoreError,
  type WebSearchBackendConfig,
  type WebSearchInput,
  type WebSearchOutput,
} from "@orvlet/contracts";
import type { ToolExecutionContext } from "../types.js";
import { searchWithBackend, type WebSearchNetworkStatus } from "./websearch-backends.js";
import { webSearchTraceFromContext } from "./websearch-support.js";
import { emitNetworkRequestStatus } from "./webfetch-trace.js";

const WEBSEARCH_TOOL_NAME = "WebSearch";

export async function runConfiguredBackendSearch(
  input: WebSearchInput,
  context: ToolExecutionContext,
  startedAt: number,
): Promise<WebSearchOutput> {
  const config = await resolveBackendConfig(context);
  const http = context.httpClientPort;
  if (!http) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "HttpClientPort is not configured for WebSearch",
      { context: { toolCallId: context.toolCallId, toolName: WEBSEARCH_TOOL_NAME }, recoverable: false },
    );
  }
  const requestId = `net_${crypto.randomUUID()}`;
  const requestStartedAt = new Date().toISOString();
  const result = await searchWithBackend({
    query: input.query,
    allowedDomains: input.allowed_domains,
    blockedDomains: input.blocked_domains,
    config,
    http,
    signal: context.abortSignal,
    trace: webSearchTraceFromContext(context),
    onNetworkStatus: (status) => reportNetworkStatus(context, requestId, requestStartedAt, status),
  });
  return {
    query: input.query,
    results: result.results,
    sources: result.results.map((item) => ({
      url: item.url,
      ...(item.title ? { title: item.title } : {}),
    })),
    durationMs: Date.now() - startedAt,
    backend: result.backendLabel,
  };
}

async function resolveBackendConfig(context: ToolExecutionContext): Promise<WebSearchBackendConfig> {
  const port = context.webSearchBackendPort;
  if (!port) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "This model has no built-in web search and no search backend is available here. Choose one in Settings > Web search.",
      { context: { toolCallId: context.toolCallId, toolName: WEBSEARCH_TOOL_NAME }, recoverable: true },
    );
  }
  try {
    return await port.resolve({ sessionId: context.sessionId, abortSignal: context.abortSignal });
  } catch (error) {
    if (error instanceof WebSearchBackendUnavailableError) {
      throw createCoreError(CoreErrorType.ConfigurationError, error.message, {
        context: { toolCallId: context.toolCallId, toolName: WEBSEARCH_TOOL_NAME },
        recoverable: true,
      });
    }
    throw error;
  }
}

async function reportNetworkStatus(
  context: ToolExecutionContext,
  requestId: string,
  startedAt: string,
  status: WebSearchNetworkStatus,
): Promise<void> {
  // The URL never carries a key: keyed backends send it in a header (specs/web-search.md).
  await emitNetworkRequestStatus(context, {
    method: status.method,
    requestId,
    source: "http_client",
    startedAt,
    status: status.phase,
    toolCallId: context.toolCallId,
    toolName: WEBSEARCH_TOOL_NAME,
    url: status.url,
    ...(status.phase === "pending" ? {} : { completedAt: new Date().toISOString() }),
    ...(status.durationMs !== undefined ? { durationMs: status.durationMs } : {}),
    ...(status.statusCode !== undefined ? { statusCode: status.statusCode } : {}),
    ...(status.error ? { error: status.error } : {}),
  });
}
