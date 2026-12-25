// `mcp/signOut` (specs/mcp-oauth-storage.md, "Reconnect and sign-in again"): removes an HTTP/SSE
// server's sign-in records from this agent's OS-backed store (the Host's store under a Host). The
// records are found from the server as the caller sees it and from the agent's own configuration of
// that name, so the key the agent connects with is always covered. The live connections keep their
// leases: their next request (the status refresh's ping) finds no token, gets 401 and reconnects,
// which starts a new sign-in. Dropping the Settings lease here instead would leave the refresh
// unable to see that sign-in's authorization URL.
import type { McpServerConfig } from "@orvlet/contracts";
import { createConfig } from "@orvlet/adapters/config";
import { signOutMcpServer } from "@orvlet/adapters/mcp";
import { orvletMcpSignOutParamsSchema, type OrvletMcpSignOutResult } from "@orvlet/shared";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

function agentOwnConfig(
  context: OrvletProtocolAgentServerContext,
  workspace: { workspacePath: string; workspaceIdentity?: string },
  name: string,
): McpServerConfig | undefined {
  try {
    const configResult = createConfig({
      env: context.deps.env,
      workingDirectory: workspace.workspacePath,
      ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
    });
    return configResult.config.mcp.servers[name];
  } catch {
    return undefined;
  }
}

export async function signOutMcpServerOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletMcpSignOutResult> {
  const params = parseParams(orvletMcpSignOutParamsSchema, rawParams);
  const config = {
    type: params.transport,
    url: params.url,
    ...(params.oauth ? { oauth: { type: "authorization_code", ...params.oauth } } : {}),
  } as unknown as McpServerConfig;
  const own = agentOwnConfig(context, params.workspace, params.serverName);
  const result = await signOutMcpServer({
    name: params.serverName,
    config,
    ...(own ? { alsoConfigs: [own] } : {}),
    env: context.deps.env,
  });
  context.logger?.info("MCP server signed out", {
    event: "mcp.oauth.sign_out",
    mcpServerName: params.serverName,
    module: "bootstrap.orvlet_protocol",
    status: "completed",
    removed: result.removed,
  });
  return { signedOut: result.removed > 0, removed: result.removed };
}
