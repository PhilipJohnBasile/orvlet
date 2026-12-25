import type { ToolCall } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../../runtime/internal.js";
import { isMcpToolCallableByApp, markMcpAppToolCall } from "./app-tool-calls.js";

/** Input of a tool call an MCP App requested through the bridge (specs/mcp-apps.md). */
export interface McpAppToolCallInput {
  serverName: string;
  toolName: string;
  arguments: Record<string, unknown>;
  /** `mcpapp_…` id chosen by the caller so it can report progress before the call ends. */
  toolCallId?: string;
}

export interface McpAppToolCallOutput {
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
}

const MAX_RESULT_CHARS = 1024 * 1024;

function errorResult(message: string): McpAppToolCallOutput {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Waits for this session's MCP startup before an app reads its resource (specs/mcp-apps.md,
 * "Panel retention across a relaunch"). A task restored after a relaunch starts connecting its
 * servers when its runtime is built and only waits for them on its first turn; an app reopened
 * before that turn would otherwise find its server still connecting.
 */
export async function prepareMcpAppServers(this: AgentRuntimeInternal): Promise<void> {
  await this.initializeMcp?.(this.rootTraceContext);
}

/**
 * Runs a tool call an MCP App requested. Only a tool of the same server whose visibility includes
 * "app" is accepted. The call goes through the session's normal executor, so hooks, project rules,
 * the permission mode and the approval prompt apply exactly as for a model call.
 */
export async function executeMcpAppToolCall(
  this: AgentRuntimeInternal,
  input: McpAppToolCallInput,
): Promise<McpAppToolCallOutput> {
  // A restored session registers MCP tools on its first turn; an app can call before that.
  await this.initializeMcp?.(this.rootTraceContext);
  const entryName = this.registry
    .list()
    .find((name) => {
      const presentation = this.registry.getMetadata(name)?.mcpPresentation;
      return (
        presentation?.serverName === input.serverName && presentation.toolName === input.toolName
      );
    });
  const entry = entryName ? this.registry.get(entryName) : undefined;
  if (!entryName || !entry) {
    return errorResult(`Tool ${input.toolName} is not provided by ${input.serverName}`);
  }
  const appVisibility = entry.metadata.mcpAppVisibility;
  if (!isMcpToolCallableByApp({ ui: appVisibility ? { visibility: appVisibility } : undefined })) {
    return errorResult(`Tool ${input.toolName} cannot be called from an app`);
  }
  const toolCall: ToolCall = {
    id: input.toolCallId?.startsWith("mcpapp_") ? input.toolCallId : `mcpapp_${crypto.randomUUID()}`,
    name: entryName,
    input: input.arguments,
  } as ToolCall;
  const release = markMcpAppToolCall(toolCall.id);
  try {
    const schedule = await this.scheduleTools([toolCall]);
    const { results } = await this.executeTools([toolCall], schedule);
    const result = results[0];
    if (!result) return errorResult("The tool did not run");
    if (!result.success) return errorResult(result.error?.message ?? "The tool call failed");
    return boundAppToolOutput(result.output);
  } finally {
    release();
  }
}

function boundAppToolOutput(output: unknown): McpAppToolCallOutput {
  const record = typeof output === "object" && output !== null ? (output as Record<string, unknown>) : {};
  const content = Array.isArray(record.content)
    ? record.content.filter(
        (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
      )
    : [];
  const bounded: McpAppToolCallOutput = {
    content,
    ...(record.structuredContent !== undefined ? { structuredContent: record.structuredContent } : {}),
    ...(record.isError === true ? { isError: true } : {}),
  };
  try {
    if (JSON.stringify(bounded).length > MAX_RESULT_CHARS) {
      return errorResult("The tool result is too large for the app");
    }
  } catch {
    return errorResult("The tool result cannot be sent to the app");
  }
  return bounded;
}
