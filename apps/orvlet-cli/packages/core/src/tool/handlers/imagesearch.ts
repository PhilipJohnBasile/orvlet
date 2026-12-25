// ImageSearch (specs/image-search.md; ledger row 2382): images through the SearXNG or Brave backend
// chosen in Settings, with the same host port WebSearch uses. Read-only; no retries.
import {
  CoreErrorType,
  WebSearchBackendUnavailableError,
  createCoreError,
  type ImageSearchInput,
  type ImageSearchOutput,
  type WebSearchBackendConfig,
} from "@orvlet/contracts";
import {
  IMAGE_SEARCH_TOOL_NAME,
  ImageSearchInputJsonSchema,
  ImageSearchInputSchema,
  ImageSearchOutputJsonSchema,
  ImageSearchOutputSchema,
  IMAGE_SEARCH_TOOL_CONTRACT,
} from "@orvlet/contracts";
import type { ToolEntry, ToolExecutionContext, ToolHandler } from "../types.js";
import { searchImagesWithBackend } from "./imagesearch-backends.js";
import { webSearchTraceFromContext } from "./websearch-support.js";
import { emitNetworkRequestStatus } from "./webfetch-trace.js";

const TOOL_NAME = IMAGE_SEARCH_TOOL_NAME;
const DEFAULT_COUNT = 6;

const DESCRIPTION = [
  "Find images on the web. Returns a title, the page and the image URL for each result.",
  "",
  "- Use it for pictures, screenshots, diagrams or product photos the user asked to see.",
  "- The image URLs are outside links; do not claim to have inspected the pixels.",
].join("\n");

const handler: ToolHandler<ImageSearchInput, ImageSearchOutput> = async (input, context) => {
  const startedAt = Date.now();
  const parsed = ImageSearchInputSchema.parse(input);
  const config = await resolveBackendConfig(context);
  const http = context.httpClientPort;
  if (!http) {
    throw createCoreError(CoreErrorType.ConfigurationError, "HttpClientPort is not configured for ImageSearch", {
      context: { toolCallId: context.toolCallId, toolName: TOOL_NAME },
      recoverable: false,
    });
  }
  const requestId = `net_${crypto.randomUUID()}`;
  const requestStartedAt = new Date().toISOString();
  const result = await searchImagesWithBackend({
    query: parsed.query,
    count: parsed.count ?? DEFAULT_COUNT,
    config,
    http,
    signal: context.abortSignal,
    trace: webSearchTraceFromContext(context),
    onNetworkStatus: async (status) => {
      await emitNetworkRequestStatus(context, {
        method: status.method,
        requestId,
        source: "http_client",
        startedAt: requestStartedAt,
        status: status.phase,
        toolCallId: context.toolCallId,
        toolName: TOOL_NAME,
        url: status.url,
        ...(status.phase === "pending" ? {} : { completedAt: new Date().toISOString() }),
        ...(status.durationMs !== undefined ? { durationMs: status.durationMs } : {}),
        ...(status.statusCode !== undefined ? { statusCode: status.statusCode } : {}),
        ...(status.error ? { error: status.error } : {}),
      });
    },
  });
  return {
    query: parsed.query,
    results: result.results,
    backend: result.backendLabel,
    durationMs: Date.now() - startedAt,
  };
};

async function resolveBackendConfig(context: ToolExecutionContext): Promise<WebSearchBackendConfig> {
  const port = context.webSearchBackendPort;
  if (!port) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "ImageSearch needs a search backend. Choose SearXNG or Brave Search in Settings > Web search.",
      { context: { toolCallId: context.toolCallId, toolName: TOOL_NAME }, recoverable: true },
    );
  }
  try {
    return await port.resolve({ sessionId: context.sessionId, abortSignal: context.abortSignal });
  } catch (error) {
    if (error instanceof WebSearchBackendUnavailableError) {
      throw createCoreError(CoreErrorType.ConfigurationError, error.message, {
        context: { toolCallId: context.toolCallId, toolName: TOOL_NAME },
        recoverable: true,
      });
    }
    throw error;
  }
}

function formatModelContent(output: unknown): string {
  const parsed = ImageSearchOutputSchema.safeParse(output);
  if (!parsed.success) return "No image results.";
  const { query, results, backend } = parsed.data;
  if (results.length === 0) return `No images found for "${query}" through ${backend}.`;
  const lines = [`${results.length} image result(s) for "${query}" through ${backend}:`];
  for (const [index, item] of results.entries()) {
    lines.push(`${index + 1}. ${item.title ?? "Untitled"} — page: ${item.pageUrl} — image: ${item.imageUrl}${item.source ? ` (${item.source})` : ""}`);
  }
  return lines.join("\n");
}

export const imageSearchToolEntry: ToolEntry = {
  ...IMAGE_SEARCH_TOOL_CONTRACT,
  providerNative: undefined,
  // specs/privacy-filter.md "Tool egress": the query goes to a search provider.
  resolvePrivacyEgress: () => "a web search provider",
  metadata: {
    name: TOOL_NAME,
    description: DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 60_000,
    maxOutputBytes: 20_000,
    sideEffectScope: "network",
    riskLevel: "low",
    untrustedContent: "outside",
    needsApproval: false,
  },
  handler: handler as ToolHandler,
  formatModelContent,
  inputSchema: ImageSearchInputJsonSchema,
  outputSchema: ImageSearchOutputJsonSchema,
  runtimeInputSchema: ImageSearchInputSchema,
  runtimeOutputSchema: ImageSearchOutputSchema,
};
