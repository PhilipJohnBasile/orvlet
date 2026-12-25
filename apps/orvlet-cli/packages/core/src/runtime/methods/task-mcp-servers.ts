// Connectors for this task (specs/composer-controls.md, "Connectors for this task"): the user turns
// individual MCP servers off for one task from the composer. The runtime owns the set: it persists
// it as a session entry (restored on resume), records a TaskMcpServersChanged event for the
// conversation projection, and leaves the servers' tools out of the tools offered at the next model
// step, so the "only offered tools run" gate also refuses them. Global MCP settings are unchanged.

import {
  SESSION_ENTRY_TASK_MCP_SERVERS,
  SessionEventType,
  type McpPort,
  type McpServerConfig,
  type SessionEntryInfo,
  type SessionId,
  type TraceContext,
} from "@orvlet/contracts";
import { profileBuiltInServers, resolveProfileMcpServerScope } from "../../mcp/profile-server-scope.js";
import type { AgentRuntimeInternal } from "../internal.js";

export function visibleServers(runtime: AgentRuntimeInternal): Record<string, McpServerConfig> {
  const servers = runtime.config.mcp?.servers ?? {};
  const profile = runtime.config.agentProfile;
  const allowed = resolveProfileMcpServerScope(
    profile?.mcpServers, profileBuiltInServers(runtime.config.mcp?.builtInServerNames, profile?.hiddenBuiltInMcpServers),
  );
  return allowed ? Object.fromEntries(Object.entries(servers).filter(([name]) => allowed.has(name))) : servers;
}

/**
 * Reserved entry in the same per-task set: the Shell switch of the composer tool menu
 * (specs/shell-tool-switch.md). It is not an MCP server name; when present the shell tools are
 * left out of the tools offered to the model. The UI carries the same literal.
 */
export const TASK_SHELL_SWITCH_NAME = "orvlet:shell";
/** Built-in tools the Shell switch removes. */
export const TASK_SHELL_TOOL_NAMES: readonly string[] = ["Bash"];

/** Longest server name accepted; configured names are short. */
export const TASK_MCP_SERVER_NAME_MAX_CHARS = 200;
/** Most servers a task can turn off. */
export const TASK_MCP_SERVERS_MAX = 100;

function normalizeServerNames(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const names = values
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter((value) => value.length > 0 && value.length <= TASK_MCP_SERVER_NAME_MAX_CHARS);
  return [...new Set(names)].sort().slice(0, TASK_MCP_SERVERS_MAX);
}

export function buildTaskMcpServersEntry(sessionId: SessionId, disabledServers: readonly string[]): SessionEntryInfo {
  const timestamp = Date.now();
  return {
    id: `${sessionId}:runtime-task-mcp-servers`,
    sessionID: sessionId,
    type: SESSION_ENTRY_TASK_MCP_SERVERS,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: { disabledServers: [...disabledServers] },
  };
}

/** The servers this task turned off (sorted). */
export function getTaskDisabledMcpServers(this: AgentRuntimeInternal): string[] {
  return [...this.taskDisabledMcpServers].sort();
}

/**
 * Turns one MCP server on or off for this task. Persists before the in-memory set changes, so a
 * failed save changes nothing; an unchanged value records nothing.
 */
export async function setTaskMcpServerEnabled(
  this: AgentRuntimeInternal,
  options: { server: string; enabled: boolean; traceContext?: TraceContext },
): Promise<string[]> {
  const server = options.server.trim();
  if (!server || server.length > TASK_MCP_SERVER_NAME_MAX_CHARS) {
    throw new Error("A connector name is required (at most 200 characters).");
  }
  const next = new Set(this.taskDisabledMcpServers);
  if (options.enabled) next.delete(server);
  else next.add(server);
  const disabledServers = normalizeServerNames([...next]);
  const previous = getTaskDisabledMcpServers.call(this);
  if (disabledServers.length === previous.length && disabledServers.every((name, index) => name === previous[index])) {
    return previous;
  }
  if (this.sessionPersisted && this.sessionStore?.saveSessionEntry) {
    await this.sessionStore.saveSessionEntry(buildTaskMcpServersEntry(this.sessionId, disabledServers));
  }
  this.taskDisabledMcpServers = new Set(disabledServers);
  const trace = options.traceContext ?? this.rootTraceContext;
  await this.appendEvent(
    this.createEvent(SessionEventType.TaskMcpServersChanged, { disabledServers }, trace),
    trace,
  );
  return disabledServers;
}

/** Restores the set from the session's latest entry (resume). */
export async function restoreTaskMcpServers(this: AgentRuntimeInternal): Promise<void> {
  const entries = await this.sessionStore?.sessionEntries?.({
    sessionID: this.sessionId,
    type: SESSION_ENTRY_TASK_MCP_SERVERS,
  });
  const data = entries?.at(-1)?.data as { disabledServers?: unknown } | undefined;
  this.taskDisabledMcpServers = new Set(normalizeServerNames(data?.disabledServers));
}

/**
 * The MCP port the resource tools use: listing and reading resources of a server this task turned
 * off fails (checked on every call, so turning a server back on works without reconnecting).
 */
export function excludeTaskDisabledMcpResources(
  port: McpPort,
  isDisabled: (serverName: string) => boolean,
): McpPort {
  const turnedOff = (serverName: string) => new Error(`MCP server ${serverName} is turned off for this task.`);
  return {
    ...port,
    ...(port.listResources
      ? {
          listResources: async (request, options) => {
            if (request?.serverName !== undefined && isDisabled(request.serverName)) throw turnedOff(request.serverName);
            const listing = await port.listResources!(request, options);
            return {
              resources: listing.resources.filter((entry) => !isDisabled(entry.serverName)),
              templates: listing.templates.filter((entry) => !isDisabled(entry.serverName)),
              errors: listing.errors.filter((entry) => !isDisabled(entry.serverName)),
            };
          },
        }
      : {}),
    ...(port.readResource
      ? {
          readResource: async (request, options) => {
            if (isDisabled(request.serverName)) throw turnedOff(request.serverName);
            return port.readResource!(request, options);
          },
        }
      : {}),
  };
}

/** Registered tool names of the servers this task turned off (for the step's hidden tools). */
export function taskDisabledMcpToolNames(this: AgentRuntimeInternal): string[] {
  if (this.taskDisabledMcpServers.size === 0) return [];
  const names: string[] = [];
  if (this.taskDisabledMcpServers.has(TASK_SHELL_SWITCH_NAME)) {
    for (const name of TASK_SHELL_TOOL_NAMES) if (this.registry.has(name)) names.push(name);
  }
  for (const name of this.registry.list()) {
    const server = this.registry.get(name)?.metadata.mcpPresentation?.serverName;
    if (server && this.taskDisabledMcpServers.has(server)) names.push(name);
  }
  return names;
}
