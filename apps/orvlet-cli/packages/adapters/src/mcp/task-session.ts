// Per-connection task session (specs/mcp-tasks-extension.md): the adapter attaches one to a
// stateless-era client; `callToolOnClient` asks it to turn a task handle into the final tool result.
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  type Client,
  type Transport,
} from "@modelcontextprotocol/client";
import type { Logger, McpServerConfig, McpToolCallResult } from "@orvlet/contracts";
import { MCP_TASK_RESULT_META_KEY, MCP_TASKS_EXTENSION_ID } from "./adapter-policy.js";
import { isRecord } from "./adapter-values.js";
import { answerMcpElicitation, type ElicitationCreateParams, type McpElicitationRouter } from "./elicitation.js";
import { pollMcpTask, type McpPollBounds } from "./task-poller.js";
import { createTaskTransport, type McpTaskChannel } from "./task-transport.js";

export interface McpTaskSession {
  channel: McpTaskChannel;
  serverName: string;
  router: McpElicitationRouter;
  logger?: Logger;
  bounds?: McpPollBounds;
}

const sessions = new WeakMap<Client, McpTaskSession>();

/** Stateless-era HTTP and stdio connections take part; legacy and SSE connections never do. */
export function mcpTasksEnabled(config: McpServerConfig): boolean {
  return config.type !== "sse" && config.protocolVersion !== "legacy";
}

export function withMcpTasksExtension(
  extensions: Record<string, Record<string, unknown>>,
  enabled: boolean,
): Record<string, Record<string, unknown>> {
  return enabled ? { ...extensions, [MCP_TASKS_EXTENSION_ID]: {} } : extensions;
}

export function attachMcpTaskSession(input: {
  client: () => Client | undefined;
  transport: Transport;
  capabilities: Record<string, unknown>;
  clientInfo: { name: string; version: string };
  serverName: string;
  router: McpElicitationRouter;
  logger?: Logger;
}): { transport: Transport; bind(client: Client): void } {
  const { transport, channel } = createTaskTransport(input.transport, () => ({
    [PROTOCOL_VERSION_META_KEY]: input.client()?.getNegotiatedProtocolVersion(),
    [CLIENT_CAPABILITIES_META_KEY]: input.capabilities,
    [CLIENT_INFO_META_KEY]: input.clientInfo,
  }));
  return {
    transport,
    bind(client) {
      sessions.set(client, {
        channel,
        serverName: input.serverName,
        router: input.router,
        ...(input.logger ? { logger: input.logger } : {}),
      });
    },
  };
}

/** The task handle a placeholder result carries, if any. */
export function mcpTaskHandle(result: { _meta?: unknown }): Record<string, unknown> | undefined {
  const meta = isRecord(result._meta) ? result._meta[MCP_TASK_RESULT_META_KEY] : undefined;
  return isRecord(meta) ? meta : undefined;
}

export async function followMcpTask(
  client: Client,
  handle: Record<string, unknown>,
  call: { deadlineAt: number; signal: AbortSignal | undefined; timeoutMessage: string },
): Promise<McpToolCallResult> {
  const session = sessions.get(client);
  if (!session) throw new Error("The MCP server returned a task handle but task polling is not enabled for this connection");
  const { channel, logger, router, serverName } = session;
  const taskId = String(handle.taskId);
  logger?.info("MCP task created", { event: "mcp.task.created", mcpServerName: serverName, status: "started", taskId });
  const stream = await openTaskStream(client, taskId, logger);
  const signal = call.signal;
  try {
    const result = await pollMcpTask({
      handle,
      channel,
      deadlineAt: call.deadlineAt,
      timeoutMessage: call.timeoutMessage,
      ...(signal ? { signal } : {}),
      ...(logger ? { logger } : {}),
      ...(session.bounds ? { bounds: session.bounds } : {}),
      async answerInput(_key, request) {
        if (request.method !== "elicitation/create") throw new Error(`unsupported server request ${String(request.method)}`);
        return answerMcpElicitation({
          serverName,
          params: (isRecord(request.params) ? request.params : {}) as ElicitationCreateParams,
          router,
          signal: signal ?? new AbortController().signal,
          ...(logger ? { logger } : {}),
        });
      },
    });
    return {
      content: Array.isArray(result.content) ? (result.content as McpToolCallResult["content"]) : [{ type: "text", text: "" }],
      structuredContent: result.structuredContent,
      isError: typeof result.isError === "boolean" ? result.isError : undefined,
      _meta: isRecord(result._meta) ? result._meta : undefined,
    };
  } finally {
    await stream?.close().catch(() => undefined);
  }
}

async function openTaskStream(client: Client, taskId: string, logger: Logger | undefined): Promise<{ close(): Promise<void> } | undefined> {
  if (client.getProtocolEra() !== "modern") return undefined;
  try {
    return await client.listen({ taskIds: [taskId] } as never, { timeout: 5_000 });
  } catch (error) {
    logger?.debug("MCP task notification stream unavailable; polling only", {
      error: error instanceof Error ? error.message : String(error),
      event: "mcp.task.listen",
      status: "failed",
      taskId,
    });
    return undefined;
  }
}
