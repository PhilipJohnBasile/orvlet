import { sameMcpServerConfig } from "@orvlet/adapters/mcp";
import type {
  McpPort,
  McpServerConfig,
  McpServerStatus,
  McpStdioServerConfig,
} from "@orvlet/contracts";
import type { ProjectMcpApprovalInfo } from "@orvlet/shared/project-mcp-approval";
import {
  isOrvletCuaMcpCommand,
  isOrvletCuaMcpPackageArg,
  ORVLET_CUA_OFFICIAL_PLUGIN_ID,
  ORVLET_PLUGIN_ID_ENV_KEY,
} from "@orvlet/shared";

const NODE_REPL_SERVER_NAME = "node_repl";

/** Project servers that must not start, and every project server's approval state. */
export interface McpServerGateView {
  blocked: ReadonlyMap<string, { message: string; approval?: ProjectMcpApprovalInfo }>;
  projectServers?: ReadonlyMap<string, ProjectMcpApprovalInfo>;
}

const NO_GATE: McpServerGateView = { blocked: new Map() };

export async function listMcpServerStatuses(
  mcpPort: McpPort | undefined,
  servers: Record<string, McpServerConfig>,
  gate: McpServerGateView = NO_GATE,
  options: {
    /**
     * Also list live pool entries that are not in `servers`. A pool shared by several workspaces
     * (the status process) must pass false so one workspace never sees another's servers
     * (specs/prompt-suggestions.md, "From connected apps").
     */
    includeUnconfiguredLive?: boolean;
    /**
     * The configuration each live entry was connected with. When given, a live status is used only
     * for a server whose configured definition is the same; otherwise the server reads as idle.
     */
    liveConfigs?: Record<string, McpServerConfig>;
  } = {},
): Promise<Record<string, McpServerStatus>> {
  const liveStatuses = mcpPort ? await mcpPort.status() : {};
  const updatedAt = new Date().toISOString();
  const statuses: Record<string, McpServerStatus> = {};

  for (const [name, config] of Object.entries(servers)) {
    // Retired Computer Use MCP entries from old profiles stay on disk but are neither listed nor spawned.
    if (isRetiredCuaMcpServer(name, config)) continue;
    const blocked = gate.blocked.get(name);
    // A blocked project server is reported as such even when a live entry of that name exists.
    const sameLive =
      options.liveConfigs === undefined || sameMcpServerConfig(options.liveConfigs[name], config);
    const base: McpServerStatus = (!blocked && sameLive ? liveStatuses[name] : undefined) ?? {
      status: blocked ? "untrusted" : config.enabled === false ? "disabled" : "disconnected",
      transport: config.type,
      toolCount: 0,
      updatedAt,
      ...(blocked && config.enabled !== false
        ? { error: blocked.message, failureKind: "status_unavailable" as const }
        : {}),
    };
    // specs/tool-approvals.md "Project MCP servers": Settings → MCP shows what to approve.
    const projectApproval = blocked?.approval ?? gate.projectServers?.get(name);
    const status: McpServerStatus & { projectApproval?: ProjectMcpApprovalInfo } = projectApproval
      ? { ...base, projectApproval }
      : base;
    statuses[name] = status;
  }

  if (options.includeUnconfiguredLive === false) return statuses;
  for (const [name, status] of Object.entries(liveStatuses)) {
    if (!(name in statuses) && !isRetiredCuaMcpServer(name, servers[name])) statuses[name] = status;
  }

  return statuses;
}

export function omitMcpServers(
  servers: Record<string, McpServerConfig>,
  omittedNames: ReadonlySet<string>,
): Record<string, McpServerConfig> {
  return Object.fromEntries(
    Object.entries(servers).filter(
      ([name, config]) => !omittedNames.has(name) && !isRetiredCuaMcpServer(name, config),
    ),
  );
}

/**
 * This build ships no Computer Use runtime. Old user or project configs may still contain
 * Computer Use MCP entries (by name, command/package spec, or the retired official plugin id).
 * They are preserved on disk so old profiles load unchanged, but they are never spawned or listed.
 */
function isRetiredCuaMcpServer(name: string, config: McpServerConfig | undefined): boolean {
  if (name === NODE_REPL_SERVER_NAME || config === undefined || config.type !== "stdio") {
    return false;
  }
  return isRetiredCuaStdioServer(name, config);
}

function isRetiredCuaStdioServer(name: string, config: McpStdioServerConfig): boolean {
  if (name === "computer-use") return true;
  if (
    config.env?.[ORVLET_PLUGIN_ID_ENV_KEY]?.trim().toLowerCase() === ORVLET_CUA_OFFICIAL_PLUGIN_ID
  ) {
    return true;
  }
  if (isOrvletCuaMcpCommand(config.command)) return true;
  return (config.args ?? []).some(isOrvletCuaMcpPackageArg);
}
