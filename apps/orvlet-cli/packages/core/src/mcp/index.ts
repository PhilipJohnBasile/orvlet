// MCP tool bridge - projects MCP descriptors into core tool entries

import { isMcpAppToolCall, isMcpToolVisibleToModel } from "./mcp-apps/app-tool-calls.js";
import {
  MCP_TOOL_MAX_TOTAL_TIMEOUT_MS,
  modelMessageContentToText,
  ORVLET_MCP_ERROR_PRESENTATION_MESSAGE_ONLY,
  ORVLET_MCP_ERROR_PRESENTATION_META_KEY,
  type JsonSchema,
  type McpPort,
  type McpToolCallResult,
  type McpToolDescriptor,
  type ModelMessageContent,
  type ModelMessageContentBlock,
  type ModelToolSideEffectScope,
  type RiskLevel,
} from "@orvlet/contracts";
import type { ToolRegistry } from "../tool/registry.js";
import type { ToolEntry } from "../tool/types.js";
import { createToolRuleNameSet } from "../tool/tool-visibility.js";
import { resolveProfileMcpServerScope } from "./profile-server-scope.js";
import {
  asDataUrl,
  base64PayloadFromMcpImageData,
  normalizeMcpToolResultForModel,
} from "./image-normalization.js";
import { toMcpToolName } from "./name.js";
import { prepareMcpJoin } from "./join-background.js";
import { applyMcpOutputLimit } from "./output-limit.js";
import { createMcpProgressReporter } from "./tool-progress-events.js";
import { toolDefinitionOf } from "../tool/executor/tool-definition-permission.js";
import { isAppleDataAlwaysAskTool } from "@orvlet/shared";
import { canonicalizeMcpToolListForCache } from "@orvlet/shared/dec2026-audit-hardening";
import { admitMcpToolDefinition, mcpDefinitionRefusal, type McpDefinitionScan } from "./definition-scan.js";

export { toMcpToolName } from "./name.js";

export {
  HOST_NODE_REPL_IMAGE_MAX_DIMENSION,
  MCP_IMAGE_INLINE_BASE64_BYTES,
  MCP_IMAGE_INLINE_RAW_BYTES,
} from "./image-normalization.js";

const MCP_TOOL_TIMEOUT_MS = 30_000;
/** The adapter's hard-limit timeout names the server and tool, so it must fire before the executor's. */
const MCP_TOOL_EXECUTOR_GRACE_MS = 5_000;
export interface RegisterMcpToolsOptions {
  /** Recheck the session binding after approval and the asynchronous live-definition read. */
  isServerCurrent?: (serverName: string) => boolean;
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
  /**
   * MCP servers a main-agent profile allows (specs/agent-profiles.md). Tools of other servers are
   * not offered; the Host's built-in servers (`builtInServers`) are never hidden by this list.
   */
  allowedServers?: readonly string[];
  /** Servers the Host supplied as built-in (`mcp.builtInServerNames`), identified by origin. */
  builtInServers?: readonly string[];
  /** Called for each definition held back as a possible prompt injection (never registered). */
  /** Called for each definition held back because it changed since an earlier session (never registered). */
  onChangedDefinition?: (descriptor: McpToolDescriptor) => void;
  onBlockedDefinition?: (descriptor: McpToolDescriptor, scan: McpDefinitionScan) => void;
}

export function registerMcpTools(
  registry: ToolRegistry,
  mcpPort: McpPort,
  descriptors: readonly McpToolDescriptor[],
  options: RegisterMcpToolsOptions = {},
): string[] {
  const allowed = options.allowedTools ? new Set(options.allowedTools) : undefined;
  const disallowed = createToolRuleNameSet(options.disallowedTools);
  const registered: string[] = [];

  const allowedServers = resolveProfileMcpServerScope(options.allowedServers, options.builtInServers);
  // Deterministic (server, tool) order stabilizes KV prompt-cache prefixes across reconnects (#3454).
  const orderedDescriptors = canonicalizeMcpToolListForCache(
    descriptors.map((descriptor) => ({ server: descriptor.serverName, name: descriptor.toolName, descriptor })),
  );
  for (const { descriptor } of orderedDescriptors) {
    if ("cached" in descriptor && descriptor.cached) continue;
    const name = toMcpToolName(descriptor);
    if (allowedServers && !allowedServers.has(descriptor.serverName)) continue;
    if (allowed && !allowed.has(name)) continue;
    if (disallowed?.has(name)) continue;
    // A definition that looks like a prompt injection is never offered (specs/prompt-injection-warnings.md).
    const admission = admitMcpToolDefinition(descriptor);
    if (!admission.admitted) {
      if (registry.has(name)) registry.unregister(name);
      if (admission.held) options.onChangedDefinition?.(descriptor);
      else options.onBlockedDefinition?.(descriptor, admission.scan);
      continue;
    }
    registry.register(createMcpToolEntry(name, descriptor, mcpPort,
      descriptor.serverName === "node_repl" && descriptor.toolName === "js" &&
      options.builtInServers?.includes("node_repl") === true, options.isServerCurrent));
    registered.push(name);
  }

  return registered;
}

function createMcpToolEntry(
  name: string,
  descriptor: McpToolDescriptor,
  mcpPort: McpPort,
  officialNodeRepl: boolean,
  isServerCurrent?: (serverName: string) => boolean,
): ToolEntry {
  const readOnly = descriptor.annotations?.readOnlyHint === true;
  const destructive = descriptor.annotations?.destructiveHint === true;
  const isHostNodeReplExecution =
    descriptor.serverName === "node_repl" && descriptor.toolName === "js";
  // The host node_repl of js can perform the aircraft Node Code, not to follow the usual unknown MCP of medium/network
  // Standard value; otherwise authorization UI They will file the documents/Process level ability error is described as a ordinary network call.
  const sideEffectScope: ModelToolSideEffectScope = isHostNodeReplExecution ? "system" : "network";
  const riskLevel: RiskLevel = isHostNodeReplExecution
    ? "high"
    : destructive
      ? "high"
      : readOnly
        ? "low"
        : "medium";
  const needsApproval = true;
  // Sending a message with the Messages connector asks every time and offers no "always" choice
  // (specs/apple-connectors.md, "Approvals").
  const alwaysAsk = isAppleDataAlwaysAskTool(
    { serverName: descriptor.serverName, command: descriptor.serverCommand },
    descriptor.toolName,
  );
  const timeoutMs = descriptor.timeoutMs ?? MCP_TOOL_TIMEOUT_MS;
  // Progress resets the idle `timeoutMs`; the hard limit bounds the call (specs/mcp-tool-progress.md).
  const maxTotalTimeoutMs = Math.max(timeoutMs, MCP_TOOL_MAX_TOTAL_TIMEOUT_MS);
  const resultBudget = isHostNodeReplExecution
    ? {
        maxInlineBytes: 1_000_000,
        maxModelBytes: 64 * 1024,
        strategy: "artifact" as const,
        preview: { direction: "tail" as const, maxBytes: 64 * 1024 },
        artifact: { enabled: true, retention: "session" as const },
      }
    : {
        maxInlineBytes: 100_000,
        maxModelBytes: 50_000,
        strategy: "truncate" as const,
        preview: { direction: "head" as const },
      };

  return {
    capability: `MCP tool exposed by ${descriptor.serverName}: ${descriptor.toolName}`,
    inputSchema: normalizeInputSchema(descriptor.inputSchema),
    outputSchema: McpToolOutputJsonSchema,
    // "Always allow" rules are pinned to this definition (specs/tool-approvals.md).
    approvalDefinition: toolDefinitionOf({
      name: descriptor.toolName,
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
      ...(descriptor.serverFingerprint ? { serverFingerprint: descriptor.serverFingerprint } : {}),
    }),
    metadata: {
      concurrentSafe: readOnly || descriptor.annotations?.idempotentHint === true,
      destructive,
      // must be given MCP tool of description to communicate metadata, let registry Enter it into the model
      // Otherwise, the model side is only seen name + inputSchema, Called MCP There is a lack of judgment basis.
      description: descriptor.description,
      name,
      mcpPresentation: {
        serverName: descriptor.serverName,
        toolName: descriptor.toolName,
        ...(officialNodeRepl ? { official: true } : {}),
        ...(descriptor.description ? { description: descriptor.description } : {}),
        ...(descriptor.ui?.resourceUri ? { appResourceUri: descriptor.ui.resourceUri } : {}),
      },
      ...(descriptor.ui?.visibility ? { mcpAppVisibility: [...descriptor.ui.visibility] } : {}),
      // Offered without tool search, within its budget (specs/mcp-always-loaded-tools.md).
      ...(descriptor.alwaysLoad === true ? { alwaysLoad: true } : {}),
      // MCP Apps: a tool whose visibility excludes "model" is never offered to the model.
      ...(isMcpToolVisibleToModel(descriptor) ? {} : { providerVisible: false }),
      needsApproval,
      readOnly,
      riskLevel,
      sideEffectScope,
      timeoutMs,
      // An MCP server's text is outside content whatever the tool is called (row 1978).
      untrustedContent: "outside",
    },
    permission: {
      permission: "mcp",
      reason: `MCP tool ${descriptor.serverName}/${descriptor.toolName} executes through an external server`,
      riskLevel,
      sideEffectScope,
      needsApproval,
      patternSources: ["toolName", "input", "network"],
      denyPriority: "beforeAsk",
      ...(alwaysAsk ? { alwaysAsk: true, askOptions: { allowAlways: false } } : {}),
    },
    // The user's "Run read-only tools without asking" for this server (specs/approval-controls.md);
    // the adapter sets it only for a tool the server declares read-only.
    ...(descriptor.autoApproveReadOnly === true && readOnly && !destructive && !isHostNodeReplExecution && !alwaysAsk
      ? { resolvePermissionCapability: () => ({ mcpReadOnlyAutoApprove: true }) }
      : {}),
    resultBudget,
    // specs/privacy-filter.md "Tool egress": Browser Use (the host node_repl) reaches the web, and a
    // remote (HTTP or SSE) server receives the arguments over the network. A local stdio server does
    // not count; a server whose transport is unknown does (fail closed).
    resolvePrivacyEgress: async () => {
      if (isHostNodeReplExecution) return "the web (Browser Use)";
      const statuses: Record<string, { transport?: string }> = await mcpPort.status().catch(() => ({}));
      const transport = statuses[descriptor.serverName]?.transport;
      return transport === "stdio" ? undefined : `the MCP server ${descriptor.serverName}`;
    },
    timeout: {
      defaultMs: maxTotalTimeoutMs,
      cleanupGraceMs: MCP_TOOL_EXECUTOR_GRACE_MS,
      allowCallOverride: false,
    },
    cancellation: {
      supported: true,
      cleanup: "bestEffort",
      userVisibleMessage: `MCP tool ${name} was cancelled`,
    },
    trace: {
      required: true,
      propagateToAdapters: true,
      recordInput: "summary",
      recordOutput: "summary",
    },
    handler: async (input, context) => {
      if (!isMcpToolVisibleToModel(descriptor) && !isMcpAppToolCall(context.toolCallId)) {
        throw new Error(`MCP tool ${name} can only be called from its app`);
      }
      // The server may have changed the definition since it was registered (a reconnect): the
      // current one is scanned again before the call, and the user's override must name it.
      // A listing failure falls back to the registered definition, which was scanned when registered.
      const listed = await Promise.resolve()
        .then(() => mcpPort.listTools())
        .catch(() => [] as McpToolDescriptor[]);
      const current = listed.find(
        (tool) => tool.serverName === descriptor.serverName && tool.toolName === descriptor.toolName,
      );
      const admission = admitMcpToolDefinition(current ?? descriptor);
      if (!admission.admitted) throw new Error(mcpDefinitionRefusal(current ?? descriptor, admission.scan));
      if (isServerCurrent && !isServerCurrent(descriptor.serverName)) {
        throw new Error("The MCP server changed while this call was pending. Request the tool again.");
      }
      // Send now (Join) may move this call to the background (specs/queued-prompts.md; row 1661).
      const join = prepareMcpJoin(context);
      const callPromise = mcpPort.callTool(
        {
          serverName: descriptor.serverName,
          toolName: descriptor.toolName,
          arguments: toRecordInput(input),
          trace: {
            traceId: context.traceId,
            spanId: context.spanId,
            parentSpanId: context.parentSpanId,
            sessionId: context.sessionId,
            turnId: context.turnId,
          },
          runtimeScope: context.runtimeScope ?? "main",
          workspacePath: context.workingDirectory,
          ...(context.remoteSessionId ? { remoteSessionId: context.remoteSessionId } : {}),
          ...(context.workspaceIdentity?.trim()
            ? {
                workspaceIdentity: context.workspaceIdentity.trim(),
                workspaceKey: context.workspaceIdentity.trim(),
              }
            : { workspaceKey: context.workingDirectory }),
          ...(context.turnId ? { turnId: context.turnId } : {}),
          clientMode: context.clientMode ?? "desktop-continuous",
          deliveryKind: context.deliveryKind ?? "desktop-continuous",
        },
        {
          signal: join.signal,
          timeoutMs,
          maxTotalTimeoutMs,
          onProgress: createMcpProgressReporter(context, name),
          ...(context.mcpElicitation ? { elicitation: context.mcpElicitation } : {}),
        },
      );
      const finish = async (result: Awaited<typeof callPromise>) => {
        // MCP server It will return big base64 the picture; resultBudget See only the picture in the text,
        // must be in handler Stage to save a copy and replace the model visible content, to avoid provider The request body was exploded.
        const normalized = await normalizeMcpToolResultForModel({
          compressOversizedImages: isHostNodeReplExecution,
          context,
          descriptor,
          result,
          toolName: name,
        });
        // The configured output limit (specs/mcp-optional-servers-and-output-limits.md): the stored
        // result is the truncated one, so a resumed session sends the same text.
        return applyMcpOutputLimit(
          normalized,
          descriptor.maxOutputTokens,
          `${descriptor.serverName}/${descriptor.toolName}`,
          {
            resultText: mcpResultText,
            blockText: (block) => modelMessageContentToText(formatContentBlock(block)),
          },
        );
      };
      return join.settle(callPromise, finish, `${descriptor.serverName}/${descriptor.toolName}`, mcpResultText);
    },
    formatModelContent: (output) => formatMcpToolResult(output),
  };
}

export const McpToolOutputJsonSchema = {
  type: "object",
  required: ["content"],
  properties: {
    content: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: true,
      },
    },
    structuredContent: {},
    isError: {
      type: "boolean",
    },
    // A call moved to the background by Send now (Join) (row 1661).
    status: {
      type: "string",
      enum: ["backgrounded"],
    },
    backgroundTaskId: {
      type: "string",
    },
    _meta: {
      type: "object",
      additionalProperties: true,
    },
  },
  additionalProperties: false,
} satisfies JsonSchema;

function normalizeInputSchema(schema: JsonSchema | undefined): JsonSchema {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {}, additionalProperties: true };
  }

  return {
    ...schema,
    type: "object",
    properties: schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? schema.properties
      : {},
  };
}

function hasInformativeStructuredContent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

export function formatMcpToolResult(output: unknown): ModelMessageContent {
  if (!isMcpToolCallResult(output)) {
    return stringify(output);
  }

  const blocks = output.content.flatMap(formatContentBlock);
  // Production adapter will be retained structuredContent The empty key; undefined, null, The empty object and
  // No empty number group has model information, no adding false information "Structured content" There is a mistake in detail
  // It is still to be retained, authority to guide depending on this structured channel.
  if (hasInformativeStructuredContent(output.structuredContent)) {
    blocks.push({
      type: "text",
      text: `Structured content:\n${stringify(output.structuredContent)}`,
    });
  }

  const content = blocks.length > 0 ? collapseModelBlocks(blocks) : stringify(output);
  if (!output.isError) return content;
  // Showing Strategy MCP result A clear statement; General bridge Not to identify specific server,
  // You should not guess which content belongs to the stack by analyzing the error string.
  const errorPresentation = output._meta?.[ORVLET_MCP_ERROR_PRESENTATION_META_KEY];
  return typeof errorPresentation === "string" &&
    errorPresentation === ORVLET_MCP_ERROR_PRESENTATION_MESSAGE_ONLY
    ? content
    : `MCP tool returned an error:\n${modelMessageContentToText(content)}`;
}

function formatContentBlock(block: Record<string, unknown>): ModelMessageContentBlock[] {
  if (block.type === "text" && typeof block.text === "string") {
    return block.text.length > 0 ? [{ type: "text", text: block.text }] : [];
  }
  if (block.type === "image") {
    const mimeType = typeof block.mimeType === "string" ? block.mimeType : "unknown";
    if (typeof block.data === "string" && typeof block.mimeType === "string") {
      return [
        {
          type: "image",
          mediaType: block.mimeType,
          dataUrl: asDataUrl(block.data, block.mimeType),
          source: {
            id: "mcp-image",
            kind: "inline",
            mimeType: block.mimeType,
            placeholder: "MCP image",
            sizeBytes: estimateBase64Bytes(block.data),
          },
        },
      ];
    }
    return [{ type: "text", text: `[MCP image content omitted: ${mimeType}]` }];
  }
  if (block.type === "audio") {
    const mimeType = typeof block.mimeType === "string" ? block.mimeType : "unknown";
    return [{ type: "text", text: `[MCP audio content omitted: ${mimeType}]` }];
  }
  if (block.type === "resource") {
    return [{ type: "text", text: `MCP resource content:\n${stringify(block.resource ?? block)}` }];
  }
  return [{ type: "text", text: stringify(block) }];
}

function collapseModelBlocks(blocks: ModelMessageContentBlock[]): ModelMessageContent {
  if (blocks.every((block) => block.type === "text")) {
    return blocks.map((block) => (block.type === "text" ? block.text : "")).join("\n\n");
  }
  return blocks;
}

function estimateBase64Bytes(value: string): number | undefined {
  const data = base64PayloadFromMcpImageData(value);
  if (data.length === 0) return undefined;
  return Math.floor((data.replace(/=+$/, "").length * 3) / 4);
}

function isMcpToolCallResult(value: unknown): value is McpToolCallResult {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as McpToolCallResult).content)
  );
}

function toRecordInput(input: unknown): Record<string, unknown> {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return {};
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

function mcpResultText(output: unknown): string {
  const content = formatMcpToolResult(output);
  return typeof content === "string" ? content : content.filter((block) => block.type === "text").map((block) => block.text).join("\n\n");
}
