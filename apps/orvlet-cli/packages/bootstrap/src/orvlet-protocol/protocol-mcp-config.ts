import type { McpServerConfig } from "@orvlet/contracts";
import type { OrvletProtocolMcpServer } from "@orvlet/shared";

export function protocolMcpServersToRuntimeMcpConfig(
  servers: OrvletProtocolMcpServer[] | undefined,
): { enabled: true; servers: Record<string, McpServerConfig> } | undefined {
  if (!servers || servers.length === 0) {
    return undefined;
  }

  const runtimeServers: Record<string, McpServerConfig> = {};
  for (const server of servers) {
    if ("command" in server) {
      runtimeServers[server.name] = {
        type: "stdio",
        command: server.command,
        args: server.args,
        env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
        // Orvlet Protocol of mcpServers is session/runtime and the full coverage of the status query configuration.
        // If not returned here timeoutMs, UI The stored overtime will be initiated by real tools or mcp/list Lost before detection.
        ...(server.timeoutMs !== undefined ? { timeoutMs: server.timeoutMs } : {}),
        ...(server.isolation !== undefined ? { isolation: server.isolation } : {}),
        ...(server.protocolVersion !== undefined
          ? { protocolVersion: server.protocolVersion }
          : {}),
        // Per-server command sandbox (specs/mcp-sandbox.md).
        ...(server.sandbox !== undefined ? { sandbox: server.sandbox } : {}),
        ...startupAndOutputFields(server),
      };
      continue;
    }
    runtimeServers[server.name] = {
      type: server.type,
      url: server.url,
      headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
      ...(server.oauth !== undefined ? { oauth: server.oauth } : {}),
      // HTTP/SSE MCP Repeat the same protocol The link is covered, and stdio Keep overtime as well.
      ...(server.timeoutMs !== undefined ? { timeoutMs: server.timeoutMs } : {}),
      ...(server.isolation !== undefined ? { isolation: server.isolation } : {}),
      ...(server.protocolVersion !== undefined ? { protocolVersion: server.protocolVersion } : {}),
      ...startupAndOutputFields(server),
    };
  }

  return { enabled: true, servers: runtimeServers };
}

/** Optional servers and output limits (specs/mcp-optional-servers-and-output-limits.md). */
function startupAndOutputFields(server: OrvletProtocolMcpServer) {
  return {
    ...(server.enabledTools !== undefined ? { enabledTools: [...server.enabledTools] } : {}),
    ...(server.disabledTools !== undefined ? { disabledTools: [...server.disabledTools] } : {}),
    ...(server.startupTimeoutMs !== undefined ? { startupTimeoutMs: server.startupTimeoutMs } : {}),
    ...(server.toolTimeoutMs !== undefined ? { toolTimeoutMs: server.toolTimeoutMs } : {}),
    ...(server.optional !== undefined ? { optional: server.optional } : {}),
    ...(server.startupGraceMs !== undefined ? { startupGraceMs: server.startupGraceMs } : {}),
    ...(server.maxOutputTokens !== undefined ? { maxOutputTokens: server.maxOutputTokens } : {}),
    ...(server.toolMaxOutputTokens !== undefined
      ? { toolMaxOutputTokens: { ...server.toolMaxOutputTokens } }
      : {}),
    ...(server.exposeFlaggedTools !== undefined
      ? { exposeFlaggedTools: { ...server.exposeFlaggedTools } }
      : {}),
    // Always-loaded tools (specs/mcp-always-loaded-tools.md).
    ...(server.alwaysLoadTools !== undefined
      ? { alwaysLoadTools: { ...server.alwaysLoadTools } }
      : {}),
    // Read-only tools without asking (specs/approval-controls.md).
    ...(server.autoApproveReadOnly === true ? { autoApproveReadOnly: true } : {}),
    // Channels (specs/mcp-channels.md).
    ...(server.channelEnabled === true ? { channelEnabled: true } : {}),
    ...(server.channelAllowedSenders !== undefined ? { channelAllowedSenders: [...server.channelAllowedSenders] } : {}),
    ...(server.channelRelayApprovals === true ? { channelRelayApprovals: true } : {}),
  };
}
