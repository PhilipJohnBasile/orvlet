import { randomUUID } from "node:crypto";
import {
  orvletMcpAppPageToolResultSchema,
  orvletMcpAppSetPageToolsParamsSchema,
  orvletProtocolMethods,
  type OrvletMcpAppPageToolResult,
  type OrvletMcpAppSetPageToolsResult,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import type { McpAppPageToolInvokePort } from "@orvlet/core";
import {
  ProtocolRequestError,
  parseParams,
  requireSession,
  type OrvletProtocolAgentServerContext,
} from "../server-types.js";

/**
 * Page-registered MCP App tools (specs/mcp-apps.md, row 1621): the Host publishes one mount's
 * descriptors into the live session; an approved model call routes back to the owning Host
 * over `interaction/mcpAppInvokePageTool`, whose window bridge asks the user before the page
 * runs. Publishing starts no turn and touches no command admission.
 */

/** A bridge approval plus the page call: bounded like an app tool call (15 minutes). */
export const MCP_APP_PAGE_TOOL_INVOKE_TIMEOUT_MS = 15 * 60_000;

export function createMcpAppPageToolInvokePort(input: {
  context: Pick<OrvletProtocolAgentServerContext, "requestClient">;
  sessionId: string;
  workspace: OrvletWorkspaceRef;
}): McpAppPageToolInvokePort {
  return {
    async invoke(call): Promise<OrvletMcpAppPageToolResult> {
      try {
        return await input.context.requestClient(
          orvletProtocolMethods.interactionMcpAppInvokePageTool,
          {
            requestId: `${input.sessionId}:page-tool:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace: input.workspace,
            mountId: call.mountId,
            serverName: call.serverName,
            exposedName: call.exposedName,
            arguments: call.arguments,
          },
          orvletMcpAppPageToolResultSchema,
          { signal: call.signal, timeoutMs: MCP_APP_PAGE_TOOL_INVOKE_TIMEOUT_MS },
        );
      } catch (error) {
        // Only "method not found" proves an older Host; everything else keeps its own message.
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          return {
            content: [{ type: "text", text: "This host cannot run app-registered tools" }],
            isError: true,
          };
        }
        throw error;
      }
    },
  };
}

export function setMcpAppPageTools(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): OrvletMcpAppSetPageToolsResult {
  const params = parseParams(orvletMcpAppSetPageToolsParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, { operation: "mcpApp.setPageTools" });
  const runtime = record.app.runtime;
  if (typeof runtime.setMcpAppPageTools !== "function") {
    throw new ProtocolRequestError(-32601, "Page-registered tools are not supported by this agent");
  }
  try {
    return runtime.setMcpAppPageTools({
      mountId: params.mountId,
      serverName: params.serverName,
      tools: params.tools,
      invoke: createMcpAppPageToolInvokePort({
        context,
        sessionId: params.sessionId,
        workspace: record.workspace,
      }),
    });
  } catch (error) {
    // A refused publish changes nothing; say so as a plain protocol error.
    throw new ProtocolRequestError(
      -32602,
      error instanceof Error && error.message
        ? error.message
        : "The page tools could not be published",
    );
  }
}
