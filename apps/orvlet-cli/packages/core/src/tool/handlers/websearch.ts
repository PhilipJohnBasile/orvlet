// ============================================================
// WebSearch Tool
// ============================================================

import {
  CoreErrorType,
  WEBSEARCH_PROVIDER_NATIVE_SPEC,
  WEBSEARCH_TOOL_CONTRACT,
  WebSearchInputJsonSchema,
  WebSearchInputSchema,
  WebSearchOutputJsonSchema,
  WebSearchOutputSchema,
  createCoreError,
  runWithModelInvocationContext,
  toWebSearchProviderNativeArgs,
  type ModelStreamEvent,
  type ModelTextResult,
  type ModelToolCall,
  type ModelUsage,
  type ModelToolContract,
  type WebSearchInput,
  type WebSearchOutput,
} from "@orvlet/contracts";
import type { ToolEntry, ToolExecutionContext, ToolHandler } from "../types.js";
import { auxiliaryModelOptions } from "../../model/auxiliary-model-options.js";
import { buildWebSearchOutput, formatWebSearchModelContent } from "./websearch-results.js";
import { webSearchTraceFromContext } from "./websearch-support.js";
import { runConfiguredBackendSearch } from "./websearch-backend-run.js";
import {
  filterByWebDomainPolicy,
  invalidWebDomainPolicyMessage,
  isWebDomainPolicyActive,
  webDomainPolicyRequestHints,
  type WebDomainPolicy,
} from "@orvlet/shared/web-domain-policy";
import { loadWebDomainPolicy } from "../web-domain-policy.js";

const WEBSEARCH_TOOL_NAME = "WebSearch";
const PROVIDER_WEBSEARCH_TOOL_NAME = "web_search";
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_USES = 8;

const WEBSEARCH_MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

function buildWebSearchProviderDescription(now: Date = new Date()): string {
  const currentMonth = `${WEBSEARCH_MONTH_NAMES[now.getMonth()]} ${now.getFullYear()}`;
  // Kept short: WebSearch is part of the Compact tool set (specs/web-search.md "Prompt size").
  return [
    "Search the web. Returns titles, URLs and snippets.",
    "",
    `- The current month is ${currentMonth} — use this when searching for recent information.`,
    "- `allowed_domains` / `blocked_domains` filter results.",
    '- Include a closing "Sources:" section citing every URL you relied on as a Markdown link.',
  ].join("\n");
}

const webSearchHandler: ToolHandler<WebSearchInput, WebSearchOutput> = async (originalInput, context) => {
  const startedAt = Date.now();
  const model = context.model;

  if (!model) {
    throw createCoreError(CoreErrorType.ConfigurationError, "Model is required for WebSearch", {
      context: { toolCallId: context.toolCallId, toolName: WEBSEARCH_TOOL_NAME },
      recoverable: false,
    });
  }

  // Runaway cap on the task's web searches, shared with its subagents (specs/subagent-delegation-controls.md).
  const capRefusal = context.taskCaps?.admitWebSearch();
  if (capRefusal) {
    throw createCoreError(CoreErrorType.ToolExecutionFailed, capRefusal.message, {
      context: { toolCallId: context.toolCallId, toolName: WEBSEARCH_TOOL_NAME, code: "web_search_limit_reached", limit: capRefusal.limit },
      recoverable: true,
    });
  }

  // The user's web domain policy filters every result (specs/web-domain-policy.md). An invalid
  // policy file refuses the search; with an active policy the lists are also sent as request hints
  // when the model gave none.
  const domainPolicy = await loadWebDomainPolicy({ projectFolder: context.workspaceRoot });
  if (domainPolicy.invalid) {
    throw createCoreError(CoreErrorType.ToolExecutionFailed, invalidWebDomainPolicyMessage(domainPolicy.invalid), {
      context: { toolCallId: context.toolCallId, toolName: WEBSEARCH_TOOL_NAME },
      recoverable: true,
    });
  }
  const input = withDomainPolicyHints(originalInput, domainPolicy);

  // Provider search stays preferred when the model has it and the user allows it; otherwise the
  // backend chosen in Settings answers (specs/web-search.md).
  if (!shouldUseProviderSearch(model, context.webSearchPreference)) {
    return applyWebDomainPolicy(await runConfiguredBackendSearch(input, context, startedAt), domainPolicy);
  }

  const request: Parameters<typeof model.streamText>[0] = {
    messages: [
      {
        role: "system",
        content: "You are an assistant for performing a web search tool use.",
      },
      {
        role: "user",
        content: `Perform a web search for the query: ${input.query}`,
      },
    ],
    tools: [createProviderNativeWebSearchContract(input)],
    // Some Anthropic-compatible endpoints reject a forced tool_choice that names the server-side
    // web_search tool, so tool choice stays automatic; the single-tool request and the prompt are
    // enough to trigger the provider-native search.
    options: {
      ...auxiliaryModelOptions(model),
      maxOutputTokens: Math.min(4096, model.optionSpecs.maxOutputTokens.max),
    },
    abortSignal: context.abortSignal,
  };

  // Some Anthropic-compatible endpoints return the provider's internal web_search result as a bare
  // assistant-side tool_result in non-streaming JSON, which fails AI SDK schema validation as an
  // invalid JSON response. Streaming reuses the existing SSE compatibility layer instead.
  const result = await collectWebSearchStreamResult({
    events: runWithModelInvocationContext(
      {
        metadata: {
          traceId: context.traceId,
          sessionId: context.sessionId,
          turnId: context.turnId,
          toolCallId: context.toolCallId,
          toolName: WEBSEARCH_TOOL_NAME,
          querySource: "web_search_tool",
        },
        modelRequestSessionType: "other",
        oneShotSideRequest: true,
        modelCall: { operation: "web_search" },
        // No statusSink here: the context.model supplied by the executor already emits session events.
        traceContext: webSearchTraceFromContext(context),
      },
      () => model.streamText(request),
    ),
  });

  return applyWebDomainPolicy(buildWebSearchOutput(input, result, startedAt), domainPolicy);
};

function withDomainPolicyHints(input: WebSearchInput, policy: WebDomainPolicy): WebSearchInput {
  if (!isWebDomainPolicyActive(policy)) return input;
  if (input.allowed_domains?.length || input.blocked_domains?.length) return input;
  const hints = webDomainPolicyRequestHints(policy);
  return {
    ...input,
    ...(hints.allowedDomains ? { allowed_domains: hints.allowedDomains } : {}),
    ...(hints.blockedDomains ? { blocked_domains: hints.blockedDomains } : {}),
  };
}

/** Removes results and links on domains the policy refuses (specs/web-domain-policy.md). */
export function applyWebDomainPolicy(output: WebSearchOutput, policy: WebDomainPolicy): WebSearchOutput {
  if (!isWebDomainPolicyActive(policy)) return output;
  const results = filterByWebDomainPolicy(policy, output.results);
  const sources = filterByWebDomainPolicy(policy, output.sources);
  const removed = Math.max(results.removed, sources.removed);
  // The provider's written summary can quote a refused page, so it is dropped under a policy.
  const { summary: _summary, ...rest } = output;
  return {
    ...rest,
    results: results.kept,
    sources: sources.kept,
    ...(removed > 0 ? { domainPolicyRemoved: removed } : {}),
  };
}

function shouldUseProviderSearch(
  model: NonNullable<ToolExecutionContext["model"]>,
  preference: ToolExecutionContext["webSearchPreference"],
): boolean {
  return model.properties.supportsNativeWebSearch && preference?.useProviderSearch !== false;
}

export const webSearchToolEntry: ToolEntry = {
  ...WEBSEARCH_TOOL_CONTRACT,
  providerNative: undefined,
  // specs/privacy-filter.md "Tool egress": the query goes to a search provider.
  resolvePrivacyEgress: () => "a web search provider",
  metadata: {
    name: WEBSEARCH_TOOL_NAME,
    // A hard-coded month would make the model-visible description go stale. Regenerate it on every
    // read so a long-running process does not keep reporting last month.
    get description() {
      return buildWebSearchProviderDescription();
    },
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxOutputBytes: 20_000,
    sideEffectScope: "network",
    riskLevel: "low",
    untrustedContent: "outside",
    needsApproval: false,
  },
  handler: webSearchHandler as ToolHandler,
  formatModelContent: formatWebSearchModelContent,
  inputSchema: WebSearchInputJsonSchema,
  outputSchema: WebSearchOutputJsonSchema,
  runtimeInputSchema: WebSearchInputSchema,
  runtimeOutputSchema: WebSearchOutputSchema,
};

function createProviderNativeWebSearchContract(input: WebSearchInput): ModelToolContract {
  return {
    name: PROVIDER_WEBSEARCH_TOOL_NAME,
    capability: "web_search",
    description: "Provider-native web search used internally by the WebSearch tool",
    executionMode: "providerNative",
    providerNative: {
      ...WEBSEARCH_PROVIDER_NATIVE_SPEC,
      args: toWebSearchProviderNativeArgs(input, {
        maxUses: DEFAULT_MAX_USES,
      }),
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
      },
      required: ["query"],
    },
    outputSchema: { type: "object" },
  };
}

async function collectWebSearchStreamResult(input: {
  events: AsyncIterable<ModelStreamEvent>;
}): Promise<ModelTextResult> {
  let text = "";
  let finishReason = "unknown";
  let providerMetadata: Record<string, unknown> | undefined;
  let usage: ModelUsage = {};
  const toolCalls: ModelToolCall[] = [];

  for await (const event of input.events) {
    switch (event.type) {
      case "text_delta":
        text += event.text;
        break;
      case "tool_call":
        toolCalls.push(event.toolCall);
        break;
      case "finish":
        finishReason = event.finishReason;
        usage = event.usage;
        providerMetadata = event.providerMetadata;
        break;
      case "error":
        throw normalizeStreamError(event.error);
    }
  }

  return {
    finishReason,
    providerMetadata,
    text,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    usage,
  };
}

function normalizeStreamError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return createCoreError(CoreErrorType.ModelError, "WebSearch stream failed", {
    context: { error },
    recoverable: true,
  });
}
