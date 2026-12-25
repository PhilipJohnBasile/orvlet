// MCP servers passed by the ACP client, added to one session in memory (specs/acp.md,
// "MCP servers from the client"). They never replace or shadow a configured, plugin or built-in
// server, and they are ignored when MCP is turned off in the user's configuration.
import type { McpServerConfig } from "@orvlet/contracts";
import type { AcpMcpServer } from "./protocol.js";

/** Built-in server names that are merged after all others and cannot be taken by a client. */
const RESERVED_SERVER_NAMES = new Set(["node_repl", "apple_data", "computer-use", "computer_use"]);

export interface ClientMcpMergeResult {
  /** The servers for this session, or undefined when the session keeps the configured servers. */
  servers?: Record<string, McpServerConfig>;
  skipped: { name: string; reason: string }[];
}

export function clientMcpServerName(name: string): string {
  return name.trim().replace(/[^A-Za-z0-9_.-]+/gu, "_").slice(0, 64) || "server";
}

export function toMcpServerConfig(server: AcpMcpServer): McpServerConfig {
  if (server.type === "http" || server.type === "sse")
    return {
      type: server.type,
      url: server.url,
      ...(server.headers.length > 0
        ? { headers: Object.fromEntries(server.headers.map((header) => [header.name, header.value])) }
        : {}),
    };
  return {
    type: "stdio",
    command: server.command,
    args: [...server.args],
    ...(server.env.length > 0
      ? { env: Object.fromEntries(server.env.map((entry) => [entry.name, entry.value])) }
      : {}),
  };
}

export function mergeClientMcpServers(input: {
  clientServers: readonly AcpMcpServer[];
  configuredServers: Record<string, McpServerConfig>;
  mcpEnabled: boolean;
}): ClientMcpMergeResult {
  if (input.clientServers.length === 0) return { skipped: [] };
  if (!input.mcpEnabled)
    return {
      skipped: input.clientServers.map((server) => ({
        name: server.name,
        reason: "MCP is turned off in the Orvlet configuration",
      })),
    };
  const servers: Record<string, McpServerConfig> = { ...input.configuredServers };
  const skipped: ClientMcpMergeResult["skipped"] = [];
  for (const server of input.clientServers) {
    const name = clientMcpServerName(server.name);
    if (RESERVED_SERVER_NAMES.has(name) || name in servers) {
      skipped.push({ name: server.name, reason: "a server with this name already exists" });
      continue;
    }
    servers[name] = toMcpServerConfig(server);
  }
  return { servers, skipped };
}
