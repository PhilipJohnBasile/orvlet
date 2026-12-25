// SPDX-License-Identifier: Apache-2.0
import type { McpPort, McpServerConfig, McpServerStatus, McpToolDescriptor } from "@orvlet/contracts";
import type { WaitForMcpServersResult } from "../../tool/handlers/wait-for-mcp-servers.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { visibleServers } from "./task-mcp-servers.js";

type PortWithSnapshot = McpPort & {
  getToolSnapshot?(): Record<string, { status: McpServerStatus; tools?: readonly McpToolDescriptor[] }>;
};

/** A previous catalog can explain a pending connection. It never supplies callable tools. */
export function describePendingCatalogs(
  runtime: AgentRuntimeInternal,
  port: PortWithSnapshot | undefined,
  servers: Record<string, McpServerConfig>,
  result: WaitForMcpServersResult,
): void {
  if (!port || runtime.mcpPort !== port || !result.stillPending.length || runtime.shuttingDown ||
      runtime.config.mcp?.enabled === false) return;
  const catalog = port.getToolSnapshot?.();
  const current = visibleServers(runtime);
  for (const server of new Set(result.stillPending)) {
    const row = catalog?.[server];
    if (!row?.tools?.length || row.status.status !== "connecting" || row.status.transport !== "stdio" ||
        row.status.authorization || runtime.taskDisabledMcpServers.has(server) || servers[server] !== current[server] ||
        !row.tools.every(tool => tool.serverName === server && "cached" in tool && tool.cached === true)) continue;
    (result.previousToolCounts ??= []).push({ server, count: row.tools.length });
  }
}
