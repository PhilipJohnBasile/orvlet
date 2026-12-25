import { approveMcpToolDefinitionOp } from "./mcp-approve-definition.js";
import { signOutMcpServerOp } from "./mcp-sign-out.js";
import {
  orvletMcpAppMethods,
  orvletLiveArtifactMethods,
  orvletMcpAppsPageMethods,
  orvletMcpInspectMethods,
  orvletMcpResourceMethods,
  orvletProtocolMethods,
  type OrvletProtocolRequest,
} from "@orvlet/shared";
import { listMcpResources } from "./mcp-resource-operations.js";
import {
  callMcpAppPageToolOp,
  callMcpToolFromInspectorOp,
  inspectMcpServerOp,
  listMcpAppsOp,
  readMcpAppPageResourceOp,
} from "./mcp-inspect.js";
import {
  callMcpAppTool,
  readMcpAppCallResult,
  readMcpAppResource,
} from "./mcp-apps/mcp-app-operations.js";
import { setMcpAppPageTools } from "./mcp-apps/mcp-app-page-tools.js";
import { callLiveArtifactTool, readLiveArtifactCallResult } from "./live-artifacts/live-artifact-operations.js";
import { testProviderModelConnectivity } from "./workspace-model-runtime.js";
import { listMcpServers } from "./mcp.js";
import { ProtocolRequestError } from "./server-types.js";
import type { ProtocolDispatchOwner } from "./server-operation-contracts.js";

export async function dispatchToolsProtocolRequest(owner: ProtocolDispatchOwner, request: OrvletProtocolRequest) {
  switch (request.method) {
      case orvletProtocolMethods.providerTestModelConnectivity:
        return await testProviderModelConnectivity(owner.context, request.params);
      // MCP Apps (specs/mcp-apps.md): resource read and approval-gated app tool calls.
      case orvletMcpAppMethods.readResource:
        return await readMcpAppResource(owner.context, request.params);
      case orvletMcpAppMethods.callTool:
        return await callMcpAppTool(owner.context, request.params);
      case orvletMcpResourceMethods.listResources:
        return await listMcpResources(owner.context, request.params);
      case orvletMcpAppMethods.callResult:
        return readMcpAppCallResult(owner.context, request.params);
      case orvletMcpAppMethods.setPageTools:
        return setMcpAppPageTools(owner.context, request.params);
      // Live artifacts (specs/live-artifacts.md): approval-gated page tool calls.
      case orvletLiveArtifactMethods.callTool:
        return callLiveArtifactTool(owner.context, request.params);
      case orvletLiveArtifactMethods.callResult:
        return readLiveArtifactCallResult(owner.context, request.params);
      case orvletProtocolMethods.mcpList:
        return await listMcpServers(owner.context, request.params);
      // MCP tool inspector in Settings (specs/mcp-server-mode.md).
      case orvletMcpInspectMethods.inspect:
        return await inspectMcpServerOp(owner.context, request.params);
      case orvletMcpInspectMethods.callTool:
        return await callMcpToolFromInspectorOp(owner.context, request.params, owner.context.logger);
      case orvletMcpInspectMethods.signOut:
        return await signOutMcpServerOp(owner.context, request.params);
      case orvletMcpInspectMethods.approveToolDefinition:
        return await approveMcpToolDefinitionOp(owner.context, request.params);
      // Apps page (specs/mcp-apps.md, "Apps page").
      case orvletMcpAppsPageMethods.listApps:
        return await listMcpAppsOp(owner.context, request.params);
      case orvletMcpAppsPageMethods.readResource:
        return await readMcpAppPageResourceOp(owner.context, request.params);
      case orvletMcpAppsPageMethods.callTool:
        return await callMcpAppPageToolOp(owner.context, request.params, owner.context.logger);
    default:
      throw new ProtocolRequestError(-32601, `Method not found: ${request.method}`);
  }
}
