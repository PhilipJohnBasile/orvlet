// The MCP server list of a main-agent profile (specs/agent-profiles.md, `mcpServers`). The list
// hides the tools of other servers from the task. It applies to every path that reaches a server
// on the model's behalf: MCP tools, the MCP resource tools and the MCP access subagents borrow.

import type { McpConnectionSnapshot, McpPort } from "@orvlet/contracts";

/**
 * The servers a profile's list allows; undefined allows all. Orvlet's built-in servers are added
 * by origin: `builtInServers` names only the servers the Host itself supplied
 * (`mcp.builtInServerNames`), never a user or project server that uses the same name.
 */
export function resolveProfileMcpServerScope(
  profileServers: readonly string[] | undefined,
  builtInServers: readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  return profileServers ? new Set([...profileServers, ...(builtInServers ?? [])]) : undefined;
}

/**
 * The Host's built-in servers a profile does not hide (specs/dots.md, `hiddenBuiltInMcpServers`).
 * A profile can only remove built-in servers, never add one.
 */
export function profileBuiltInServers(
  builtInServers: readonly string[] | undefined,
  hidden: readonly string[] | undefined,
): string[] {
  const hiddenSet = new Set(hidden ?? []);
  return (builtInServers ?? []).filter((name) => !hiddenSet.has(name));
}

/** The startup snapshot without the servers (statuses and tools) outside the scope. */
export function scopeMcpConnectionSnapshot(
  snapshot: McpConnectionSnapshot,
  scope: ReadonlySet<string> | undefined,
): McpConnectionSnapshot {
  if (!scope) return snapshot;
  return {
    ...snapshot,
    statuses: Object.fromEntries(
      Object.entries(snapshot.statuses).filter(([serverName]) => scope.has(serverName)),
    ),
    tools: snapshot.tools.filter((descriptor) => scope.has(descriptor.serverName)),
  };
}

/**
 * A view of the port for the resource tools that lists, reads and reports only servers inside the
 * scope. Other methods pass through unchanged.
 */
export function scopeMcpResourcePort(port: McpPort, scope: ReadonlySet<string> | undefined): McpPort {
  if (!scope) return port;
  const outside = (serverName: string) =>
    new Error(`MCP server ${serverName} is not available to this task's profile`);
  return {
    ...port,
    callTool: (request, options) => port.callTool(request, options),
    close: () => port.close(),
    connectConfiguredServers: (servers, options) => port.connectConfiguredServers(servers, options),
    connectServer: (name, config, options) => port.connectServer(name, config, options),
    disconnectServer: (name) => port.disconnectServer(name),
    listTools: async () => (await port.listTools()).filter((tool) => scope.has(tool.serverName)),
    status: async () =>
      Object.fromEntries(Object.entries(await port.status()).filter(([serverName]) => scope.has(serverName))),
    ...(port.listResourceServers
      ? {
          listResourceServers: async () =>
            (await port.listResourceServers!()).filter((serverName) => scope.has(serverName)),
        }
      : {}),
    ...(port.listResources
      ? {
          listResources: async (request, options) => {
            if (request?.serverName !== undefined && !scope.has(request.serverName)) {
              throw outside(request.serverName);
            }
            const listing = await port.listResources!(request, options);
            return {
              resources: listing.resources.filter((entry) => scope.has(entry.serverName)),
              templates: listing.templates.filter((entry) => scope.has(entry.serverName)),
              errors: listing.errors.filter((entry) => scope.has(entry.serverName)),
            };
          },
        }
      : {}),
    ...(port.readResource
      ? {
          readResource: async (request, options) => {
            if (!scope.has(request.serverName)) throw outside(request.serverName);
            return port.readResource!(request, options);
          },
        }
      : {}),
  };
}
