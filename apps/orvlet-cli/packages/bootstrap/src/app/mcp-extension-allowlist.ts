// Startup enforcement of the extension allowlist for MCP servers (specs/extension-allowlist.md):
// the agent drops every configured MCP server (user, project, plugin, inherited) the allowlist
// refuses before anything is started or connected, and logs the reason. Built-in servers are exempt.
import { join } from "node:path";
import { homedir } from "node:os";
import {
  EXTENSION_ALLOWLIST_PATH_SEGMENTS,
  evaluateExtensionAllowlist,
  mcpServerAllowlistCandidate,
  type ExtensionAllowlistPolicy,
} from "@orvlet/shared/extension-allowlist";
import { readExtensionAllowlistPolicy } from "@orvlet/shared/node";
import {
  EXTENSION_ALLOWLIST_BUILT_IN_MCP_SERVERS,
} from "@orvlet/shared/extension-allowlist";
import {
  isMcpServerAllowed,
  MANAGED_REQUIREMENT_BLOCKED_MESSAGE,
  type ManagedRequirements,
} from "@orvlet/shared/managed-requirements";

export interface BlockedMcpServer {
  name: string;
  reason: string;
}

export function resolveAgentExtensionAllowlistPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME?.trim() || homedir(), ...EXTENSION_ALLOWLIST_PATH_SEGMENTS);
}

export function filterMcpServerMapByPolicy<T>(
  servers: Readonly<Record<string, T>>,
  policy: ExtensionAllowlistPolicy,
): { servers: Record<string, T>; blocked: BlockedMcpServer[] } {
  const kept: Record<string, T> = {};
  const blocked: BlockedMcpServer[] = [];
  for (const [name, server] of Object.entries(servers)) {
    const shape = (server && typeof server === "object" ? server : {}) as { command?: unknown; args?: unknown; url?: unknown };
    const decision = evaluateExtensionAllowlist(policy, mcpServerAllowlistCandidate(name, shape));
    if (decision.allowed) kept[name] = server;
    else blocked.push({ name, reason: decision.reason });
  }
  return { servers: kept, blocked };
}

export async function filterMcpServerMapByExtensionAllowlist<T>(
  servers: Readonly<Record<string, T>>,
  options: {
    env?: NodeJS.ProcessEnv;
    logger?: { warn: (message: string, context?: Record<string, unknown>) => void };
  } = {},
): Promise<{ servers: Record<string, T>; blocked: BlockedMcpServer[] }> {
  const policy = await readExtensionAllowlistPolicy(resolveAgentExtensionAllowlistPath(options.env));
  const result = filterMcpServerMapByPolicy(servers, policy);
  for (const entry of result.blocked) {
    options.logger?.warn("MCP server blocked by the extension allowlist", {
      event: "mcp.extension_allowlist.blocked",
      server: entry.name,
      reason: entry.reason,
    });
  }
  return result;
}

/**
 * Managed requirements (specs/managed-policy.md): an MCP server whose name is not on the
 * administrator's `mcpServerAllowlist` is never started or connected. Orvlet's built-in servers are
 * exempt, as for the extension allowlist.
 */
export function filterMcpServerMapByManagedRequirements<T>(
  servers: Readonly<Record<string, T>>,
  requirements: ManagedRequirements | null | undefined,
  logger?: { warn: (message: string, context?: Record<string, unknown>) => void },
): Record<string, T> {
  if (!requirements?.mcpServerAllowlist) return { ...servers };
  const kept: Record<string, T> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (EXTENSION_ALLOWLIST_BUILT_IN_MCP_SERVERS.has(name) || isMcpServerAllowed(requirements, name)) {
      kept[name] = server;
      continue;
    }
    logger?.warn("MCP server blocked by managed requirements", {
      event: "mcp.managed_requirements.blocked",
      server: name,
      reason: MANAGED_REQUIREMENT_BLOCKED_MESSAGE,
    });
  }
  return kept;
}

/** Apply both startup policies to the configured catalog and the effective runtime subset. */
export async function filterStartupMcpServers<T>(
  servers: Readonly<Record<string, T>>,
  requirements: ManagedRequirements | null | undefined,
  env: NodeJS.ProcessEnv | undefined,
  logger?: { warn: (message: string, context?: Record<string, unknown>) => void },
): Promise<Record<string, T>> {
  const allowed = await filterMcpServerMapByExtensionAllowlist(servers, { ...(env && { env }), ...(logger && { logger }) });
  return filterMcpServerMapByManagedRequirements(allowed.servers, requirements, logger);
}
