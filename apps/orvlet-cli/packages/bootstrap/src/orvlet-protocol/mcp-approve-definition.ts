// `mcp/approveToolDefinition` (specs/mcp-tool-definition-changes.md, "Re-approval"): the user's
// explicit re-approval of a held tool whose definition changed since an earlier session. It names
// the exact current definition hash, so a server that changed again is refused. Only the Settings
// action sends it; the model and the server never do. Hashes only are logged, never definition text.

import { orvletMcpApproveToolDefinitionParamsSchema, type OrvletMcpApproveToolDefinitionResult } from "@orvlet/shared";
import { ProtocolRequestError, parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

export async function approveMcpToolDefinitionOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletMcpApproveToolDefinitionResult> {
  const params = parseParams(orvletMcpApproveToolDefinitionParamsSchema, rawParams);
  const mcpPort = context.deps.mcpPort;
  if (!mcpPort?.approveToolDefinition) throw new ProtocolRequestError(-32003, "MCP is not available in this agent.");
  const approved = await mcpPort.approveToolDefinition(params.serverName, params.toolName, params.definitionHash);
  context.logger?.info("MCP tool definition re-approval", {
    event: "mcp.tool_definition.approval",
    mcpServerName: params.serverName,
    module: "bootstrap.orvlet_protocol",
    status: approved ? "completed" : "failed",
    definitionHash: params.definitionHash,
  });
  return { approved };
}
