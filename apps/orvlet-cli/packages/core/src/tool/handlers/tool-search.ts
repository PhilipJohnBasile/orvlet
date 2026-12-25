// ============================================================
// ToolSearch Tool Handler (specs/provider-neutral-models.md "Tool search")
// ============================================================
// Loads the full schemas of deferred MCP and plugin tools. The result lists each schema; from the
// next model request on, those tools are sent with the request. Loading never runs a tool.

import {
  TOOL_SEARCH_DEFAULT_MAX_RESULTS,
  TOOL_SEARCH_MAX_RESULTS,
  TOOL_SEARCH_TOOL_NAME,
  ToolSearchInputJsonSchema,
  ToolSearchInputSchema,
  ToolSearchOutputJsonSchema,
  ToolSearchOutputSchema,
  type ModelMessageContent,
  type ModelToolContract,
  type ToolSearchOutput,
} from "@orvlet/contracts";
import { formatLoadedToolSchema, searchDeferredTools } from "../deferred-tools.js";
import { rankToolsHybrid, type ToolVectorCache } from "../hybrid-tool-ranking.js";
import type { ToolEntry, ToolHandler } from "../types.js";

const TOOL_SEARCH_TIMEOUT_MS = 5_000;
const TOOL_SEARCH_MODEL_BYTES = 64_000;
/** The encoder may take this long inside a search; then the word matching answers (the tool times out at 5 s). */
export const TOOL_SEARCH_EMBED_DEADLINE_MS = 3_000;

export const TOOL_SEARCH_DESCRIPTION = [
  "Loads the full schemas of deferred tools so you can call them. Deferred tools are listed below by name with a short summary; their parameters are not known until loaded.",
  "",
  '- Query with words from the task (for example "calendar events") or load exact tools with "select:NameA,NameB".',
  "- Loaded tools are callable from your next step on and stay available for the rest of the session. Do not load a tool again.",
  "- Loading a tool does not run it; calling it follows the usual approvals.",
].join("\n");

function createToolSearchHandler(
  getDeferredTools: () => readonly ModelToolContract[],
  getVectorCache: (() => ToolVectorCache) | undefined,
): ToolHandler {
  return async (input, context) => {
    const parsed = ToolSearchInputSchema.parse(input);
    const maxResults = parsed.max_results ?? TOOL_SEARCH_DEFAULT_MAX_RESULTS;
    let result = null as ReturnType<typeof searchDeferredTools> | null;
    // By meaning too when the Host's encoder runs on this Mac (specs/hybrid-tool-search.md);
    // otherwise, and for `select:`, the word matching below.
    const port = context.knowledgeSearchPort;
    if (getVectorCache && port?.embed && !parsed.query.trim().toLowerCase().startsWith("select:")) {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      context.abortSignal?.addEventListener("abort", onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const ranking = await Promise.race([
          rankToolsHybrid({
            tools: getDeferredTools(),
            query: parsed.query,
            cache: getVectorCache(),
            embed: (texts, purpose) =>
              port.embed!({
                sessionId: String(context.sessionId),
                texts,
                purpose,
                abortSignal: controller.signal,
              }),
          }).catch(() => null),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => {
              controller.abort();
              resolve(null);
            }, TOOL_SEARCH_EMBED_DEADLINE_MS);
          }),
        ]);
        if (ranking && ranking.ranked.length > 0) {
          const limit = Math.max(1, Math.min(TOOL_SEARCH_MAX_RESULTS, Math.floor(maxResults)));
          result = { tools: ranking.ranked.slice(0, limit).map((entry) => entry.tool), unknown: [] };
        }
      } finally {
        if (timer) clearTimeout(timer);
        context.abortSignal?.removeEventListener("abort", onAbort);
      }
    }
    result ??= searchDeferredTools(getDeferredTools(), parsed.query, maxResults);
    return {
      query: parsed.query,
      tools: result.tools.map((tool) => ({
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        parameters: (tool.inputSchema ?? { type: "object", properties: {} }) as Record<
          string,
          unknown
        >,
      })),
      ...(result.unknown.length > 0 ? { unknown: result.unknown } : {}),
    } satisfies ToolSearchOutput;
  };
}

export function formatToolSearchModelContent(output: unknown): ModelMessageContent {
  const parsed = ToolSearchOutputSchema.safeParse(output);
  if (!parsed.success) return "ToolSearch returned an invalid result.";
  const { tools, unknown } = parsed.data;
  const lines: string[] = [];
  if (tools.length === 0) {
    lines.push(
      `No deferred tool matches "${parsed.data.query}". Try other words from the tool list, or "select:" with exact names.`,
    );
  } else {
    lines.push(
      `Loaded ${tools.length} tool${tools.length === 1 ? "" : "s"}. They are callable from your next step on and stay available for the rest of this session.`,
    );
    for (const tool of tools) {
      lines.push(
        formatLoadedToolSchema({
          name: tool.name,
          ...(tool.description === undefined ? {} : { description: tool.description }),
          inputSchema: tool.parameters,
        }),
      );
    }
  }
  if (unknown && unknown.length > 0) {
    lines.push(`Not deferred tools of this session: ${unknown.join(", ")}.`);
  }
  return lines.join("\n");
}

/** One entry per runtime: the handler reads that runtime's current deferred tools. */
export function createToolSearchToolEntry(
  getDeferredTools: () => readonly ModelToolContract[],
  getVectorCache?: () => ToolVectorCache,
): ToolEntry {
  return {
    capability: "Load the full schemas of deferred MCP and plugin tools",
    metadata: {
      name: TOOL_SEARCH_TOOL_NAME,
      description: TOOL_SEARCH_DESCRIPTION,
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      timeoutMs: TOOL_SEARCH_TIMEOUT_MS,
      maxOutputBytes: TOOL_SEARCH_MODEL_BYTES,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: createToolSearchHandler(getDeferredTools, getVectorCache),
    inputSchema: ToolSearchInputJsonSchema,
    outputSchema: ToolSearchOutputJsonSchema,
    runtimeInputSchema: ToolSearchInputSchema,
    runtimeOutputSchema: ToolSearchOutputSchema,
    formatModelContent: formatToolSearchModelContent,
    permission: {
      permission: "toolSearch",
      reason: "ToolSearch only reads the schemas of tools already connected to this session",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["toolName"],
      alwaysAllowPatternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: TOOL_SEARCH_MODEL_BYTES,
      maxModelBytes: TOOL_SEARCH_MODEL_BYTES,
      strategy: "truncate",
      preview: { maxBytes: TOOL_SEARCH_MODEL_BYTES, direction: "head" },
    },
    timeout: {
      kind: "timed",
      defaultMs: TOOL_SEARCH_TIMEOUT_MS,
      maxMs: TOOL_SEARCH_TIMEOUT_MS,
      allowCallOverride: false,
    },
    cancellation: {
      supported: false,
      cleanup: "none",
      userVisibleMessage: "ToolSearch reads schemas in memory and cannot be cancelled",
    },
    trace: {
      required: true,
      propagateToAdapters: false,
      recordInput: "summary",
      recordOutput: "summary",
    },
  };
}
