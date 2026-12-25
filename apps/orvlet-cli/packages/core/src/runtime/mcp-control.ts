// Runtime MCP server control for SDK hosts (specs/sdk-host-control.md, row 1810): add, remove,
// reconnect, enable or disable servers of a running session, set a request timeout, set a
// per-tool always-ask or always-deny policy, and read each server's status, source, capabilities,
// tools and errors. Every change registers or removes the server's tools at once, so the next turn
// sees it. Nothing here approves anything: a tool still goes through the permission service, and a
// policy only narrows what the model may do.
import type { McpServerConfig, McpServerStatus, McpToolDescriptor } from "@orvlet/contracts";
import { admitMcpToolDefinition, type McpDefinitionScan } from "../mcp/definition-scan.js";
import { registerMcpTools } from "../mcp/index.js";
import { toMcpToolName } from "../mcp/name.js";
import { profileBuiltInServers } from "../mcp/profile-server-scope.js";
import type { McpPort } from "./deps.js";
import type { AgentRuntimeInternal } from "./internal.js";

export type McpToolPolicy = "ask" | "deny" | "default";
export type McpServerSource = "builtin" | "plugin" | "configured" | "sdk";

interface McpControlState {
  /** Servers added through the control surface (not configuration, plugins or built-ins). */
  sdkServers: Set<string>;
  /** The policy of a tool by its model-facing name. */
  policies: Map<string, "ask" | "deny">;
}

const states = new WeakMap<object, McpControlState>();

function stateOf(runtime: AgentRuntimeInternal): McpControlState {
  let state = states.get(runtime);
  if (!state) {
    state = { sdkServers: new Set(), policies: new Map() };
    states.set(runtime, state);
  }
  return state;
}

export class McpControlError extends Error {
  constructor(
    readonly code: "unavailable" | "not_found" | "invalid" | "refused" | "failed",
    message: string,
  ) {
    super(message);
    this.name = "McpControlError";
  }
}

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

function requirePort(runtime: AgentRuntimeInternal) {
  if (!runtime.mcpPort || runtime.config.mcp?.enabled === false)
    throw new McpControlError("unavailable", "MCP is not available in this session.");
  return runtime.mcpPort;
}

function serverNames(runtime: AgentRuntimeInternal): string[] {
  return Object.keys(runtime.config.mcp?.servers ?? {});
}

function sourceOf(runtime: AgentRuntimeInternal, name: string): McpServerSource {
  if (stateOf(runtime).sdkServers.has(name)) return "sdk";
  if ((runtime.config.mcp?.builtInServerNames ?? []).includes(name)) return "builtin";
  const config = runtime.config.mcp?.servers?.[name] as (McpServerConfig & { source?: { kind?: string } }) | undefined;
  if (config?.source?.kind === "plugin") return "plugin";
  if (config?.source?.kind === "builtin") return "builtin";
  return "configured";
}

/** Removes the tools of a server from the registry. */
function unregisterServerTools(runtime: AgentRuntimeInternal, server: string): void {
  for (const name of runtime.registry.list()) {
    if (runtime.registry.get(name)?.metadata.mcpPresentation?.serverName === server) runtime.registry.unregister(name);
  }
}

/** Registers the server's current tools and applies the tool policies. */
async function syncServerTools(runtime: AgentRuntimeInternal, server: string): Promise<string[]> {
  const port = requirePort(runtime);
  unregisterServerTools(runtime, server);
  const descriptors = (await port.listTools()).filter((tool) => tool.serverName === server);
  const registered = registerSessionMcpTools(runtime, port, descriptors);
  runtime.invalidateToolCache();
  return registered;
}

function mcpToolRegistrationOptions(runtime: AgentRuntimeInternal) {
  return {
    onBlockedDefinition: (descriptor: McpToolDescriptor, scan: McpDefinitionScan) => {
      runtime.logger?.warn("MCP tool definition held back as a possible prompt injection", { event: "mcp.tool_definition.blocked", module: "core.runtime", mcpServerName: descriptor.serverName, mcpToolName: descriptor.toolName, definitionHash: scan.definitionHash, signals: scan.signals.map((s) => s.id), status: "completed", outcome: "blocked" });
    },
    onChangedDefinition: (descriptor: McpToolDescriptor) => {
      runtime.logger?.warn("MCP tool definition held back: changed since an earlier session", { event: "mcp.tool_definition.held", module: "core.runtime", mcpServerName: descriptor.serverName, mcpToolName: descriptor.toolName, fields: descriptor.definitionChange?.fields, status: "completed", outcome: "held" });
    },
    allowedTools: runtime.config.toolAllowlist,
    disallowedTools: runtime.config.toolDisallowlist,
    builtInServers: profileBuiltInServers(runtime.config.mcp?.builtInServerNames, runtime.config.agentProfile?.hiddenBuiltInMcpServers),
    ...(runtime.config.agentProfile?.mcpServers ? { allowedServers: runtime.config.agentProfile.mcpServers } : {}),
  };
}

/** Initial, late and reconnected tools all respect the session's ask and deny policies. */
export function registerSessionMcpTools(
  runtime: AgentRuntimeInternal,
  port: McpPort,
  descriptors: readonly McpToolDescriptor[],
): string[] {
  const state = stateOf(runtime);
  const allowed = descriptors.filter((tool) => state.policies.get(toMcpToolName(tool)) !== "deny");
  const definitions = runtime.config.mcp?.servers;
  const registered = registerMcpTools(runtime.registry, port, allowed, {
    ...mcpToolRegistrationOptions(runtime),
    isServerCurrent: (name) => !runtime.shuttingDown && runtime.mcpPort === port &&
      runtime.config.mcp?.enabled !== false && !runtime.taskDisabledMcpServers.has(name) &&
      definitions?.[name] === runtime.config.mcp?.servers?.[name],
  });
  for (const name of registered) {
    if (state.policies.get(name) !== "ask") continue;
    const entry = runtime.registry.get(name);
    if (!entry) continue;
    runtime.registry.register(
      { ...entry, permission: { ...entry.permission!, alwaysAsk: true, askOptions: { allowAlways: false } } },
      { silentDuplicateWarning: true },
    );
  }
  return registered;
}

export interface McpControlTool {
  /** The server's own tool name. */
  toolName: string;
  /** The name the model sees. */
  name: string;
  title?: string;
  description?: string;
  annotations?: Record<string, unknown>;
  /** `ask`: always asks; `deny`: never runs; `default`: the permission service decides. */
  policy: McpToolPolicy;
  /** Whether the model is offered the tool right now. */
  offered: boolean;
}

export interface McpControlServer {
  name: string;
  source: McpServerSource;
  status: McpServerStatus["status"] | "unknown";
  transport?: McpServerStatus["transport"];
  /** Turned off for this session (`setEnabled`). */
  enabled: boolean;
  timeoutMs?: number;
  /** What the server advertises: tools always, resources and prompts when it has them. */
  capabilities: { tools: boolean; resources: boolean; prompts: boolean };
  tools: McpControlTool[];
  error?: string;
  failureKind?: string;
}

export async function mcpControlStatus(runtime: AgentRuntimeInternal): Promise<McpControlServer[]> {
  const port = requirePort(runtime);
  const [statuses, tools, resourceServers] = await Promise.all([
    port.status(),
    port.listTools(),
    port.listResourceServers?.() ?? Promise.resolve([] as string[]),
  ]);
  const state = stateOf(runtime);
  // A server removed from the session may leave a disconnected record in the port; it is not listed.
  const configured = new Set(serverNames(runtime));
  const names = new Set([...configured, ...Object.keys(statuses).filter((name) => configured.has(name) || statuses[name]?.status !== "disconnected")]);
  const out: McpControlServer[] = [];
  for (const name of [...names].sort()) {
    const status = statuses[name];
    const config = runtime.config.mcp?.servers?.[name];
    const serverTools = tools.filter((tool) => tool.serverName === name);
    let prompts = false;
    if (status?.status === "connected" && port.listPrompts) {
      prompts = await port.listPrompts({ serverName: name }).then((listing) => listing.supported).catch(() => false);
    }
    out.push({
      name,
      source: sourceOf(runtime, name),
      status: status?.status ?? "unknown",
      ...(status?.transport ? { transport: status.transport } : {}),
      enabled: !runtime.taskDisabledMcpServers.has(name),
      ...(config?.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      capabilities: { tools: serverTools.length > 0 || status?.status === "connected", resources: resourceServers.includes(name), prompts },
      tools: serverTools.map((tool: McpToolDescriptor): McpControlTool => {
        const modelName = toMcpToolName(tool);
        return {
          toolName: tool.toolName,
          name: modelName,
          ...(tool.title ? { title: tool.title } : {}),
          ...(tool.description ? { description: tool.description } : {}),
          ...(tool.annotations ? { annotations: { ...tool.annotations } } : {}),
          policy: state.policies.get(modelName) ?? "default",
          offered: runtime.registry.has(modelName),
        };
      }),
      ...(status?.error ? { error: status.error } : {}),
      ...(status?.failureKind ? { failureKind: String(status.failureKind) } : {}),
    });
  }
  return out;
}

/** Adds (or replaces) a server of this session, connects it and registers its tools. */
export async function mcpControlAddServer(runtime: AgentRuntimeInternal, name: string, config: McpServerConfig): Promise<McpControlServer> {
  const port = requirePort(runtime);
  if (!SERVER_NAME.test(name)) throw new McpControlError("invalid", "A server name is 1 to 64 letters, digits, dashes or underscores.");
  const existing = runtime.config.mcp?.servers?.[name];
  if (existing && sourceOf(runtime, name) !== "sdk")
    throw new McpControlError("refused", `The server "${name}" comes from configuration, a plugin or Orvlet itself; it cannot be replaced.`);
  const servers = { ...runtime.config.mcp?.servers, [name]: config };
  runtime.config = { ...runtime.config, mcp: { ...(runtime.config.mcp ?? { enabled: true }), enabled: true, servers } };
  stateOf(runtime).sdkServers.add(name);
  try {
    await port.connectServer(name, config, {
      trace: runtime.rootTraceContext,
      workingDirectory: runtime.workingDirectory,
      ...(runtime.config.workspaceIdentity ? { workspaceIdentity: String(runtime.config.workspaceIdentity) } : {}),
    });
  } catch (error) {
    throw new McpControlError("failed", error instanceof Error ? error.message : "The server could not be connected.");
  }
  await syncServerTools(runtime, name);
  return await serverInfo(runtime, name);
}

export async function mcpControlRemoveServer(runtime: AgentRuntimeInternal, name: string): Promise<void> {
  const port = requirePort(runtime);
  if (!runtime.config.mcp?.servers?.[name]) throw new McpControlError("not_found", `No MCP server "${name}" in this session.`);
  if (sourceOf(runtime, name) === "builtin")
    throw new McpControlError("refused", `The server "${name}" is part of Orvlet and cannot be removed.`);
  await port.disconnectServer(name).catch(() => undefined);
  unregisterServerTools(runtime, name);
  const { [name]: _removed, ...rest } = runtime.config.mcp?.servers ?? {};
  runtime.config = { ...runtime.config, mcp: { ...(runtime.config.mcp ?? { enabled: true }), enabled: true, servers: rest } };
  stateOf(runtime).sdkServers.delete(name);
  runtime.invalidateToolCache();
}

export async function mcpControlReconnectServer(runtime: AgentRuntimeInternal, name: string): Promise<McpControlServer> {
  const port = requirePort(runtime);
  const config = runtime.config.mcp?.servers?.[name];
  if (!config) throw new McpControlError("not_found", `No MCP server "${name}" in this session.`);
  await port.disconnectServer(name).catch(() => undefined);
  try {
    await port.connectServer(name, config, {
      trace: runtime.rootTraceContext,
      workingDirectory: runtime.workingDirectory,
      revalidate: true,
    });
  } catch (error) {
    unregisterServerTools(runtime, name);
    runtime.invalidateToolCache();
    throw new McpControlError("failed", error instanceof Error ? error.message : "The server could not be reconnected.");
  }
  await syncServerTools(runtime, name);
  return await serverInfo(runtime, name);
}

/** The request timeout of a server (milliseconds); the server is reconnected so its tools use it. */
export async function mcpControlSetTimeout(runtime: AgentRuntimeInternal, name: string, timeoutMs: number): Promise<McpControlServer> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 3_600_000)
    throw new McpControlError("invalid", "A timeout is a whole number of milliseconds between 1,000 and 3,600,000.");
  const config = runtime.config.mcp?.servers?.[name];
  if (!config) throw new McpControlError("not_found", `No MCP server "${name}" in this session.`);
  const servers = { ...runtime.config.mcp?.servers, [name]: { ...config, timeoutMs } as McpServerConfig };
  runtime.config = { ...runtime.config, mcp: { ...(runtime.config.mcp ?? { enabled: true }), enabled: true, servers } };
  return await mcpControlReconnectServer(runtime, name);
}

export async function mcpControlSetToolPolicy(
  runtime: AgentRuntimeInternal,
  server: string,
  tool: string,
  policy: McpToolPolicy,
): Promise<McpControlServer> {
  requirePort(runtime);
  const descriptor = (await runtime.mcpPort!.listTools()).find((entry) => entry.serverName === server && entry.toolName === tool);
  if (!descriptor) throw new McpControlError("not_found", `The server "${server}" has no tool "${tool}".`);
  const name = toMcpToolName(descriptor);
  const state = stateOf(runtime);
  if (policy === "default") state.policies.delete(name);
  else state.policies.set(name, policy);
  await syncServerTools(runtime, server);
  return await serverInfo(runtime, server);
}

async function serverInfo(runtime: AgentRuntimeInternal, name: string): Promise<McpControlServer> {
  const server = (await mcpControlStatus(runtime)).find((entry) => entry.name === name);
  if (!server) throw new McpControlError("not_found", `No MCP server "${name}" in this session.`);
  return server;
}

/** A tool descriptor the control surface may call directly, or the reason it may not. */
export async function mcpControlResolveTool(
  runtime: AgentRuntimeInternal,
  server: string,
  tool: string,
): Promise<{ descriptor: McpToolDescriptor; modelName: string }> {
  const port = requirePort(runtime);
  const status = (await port.status())[server];
  if (status?.status !== "connected") throw new McpControlError("unavailable", "This server is not connected.");
  if (runtime.taskDisabledMcpServers.has(server)) throw new McpControlError("refused", `The server "${server}" is turned off for this session.`);
  const descriptor = (await port.listTools()).find((entry) => entry.serverName === server && entry.toolName === tool);
  if (!descriptor) throw new McpControlError("not_found", "This server does not offer that tool.");
  const modelName = toMcpToolName(descriptor);
  if (stateOf(runtime).policies.get(modelName) === "deny") throw new McpControlError("refused", `The tool "${tool}" is set to never run in this session.`);
  const admission = admitMcpToolDefinition(descriptor);
  if (!admission.admitted) throw new McpControlError("refused", "This tool's definition is held back as a possible prompt injection.");
  return { descriptor, modelName };
}

export async function mcpControlCallTool(
  runtime: AgentRuntimeInternal,
  server: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ result: unknown; durationMs: number }> {
  const port = requirePort(runtime);
  await mcpControlResolveTool(runtime, server, tool);
  const startedAt = Date.now();
  try {
    const result = await port.callTool({
      serverName: server,
      toolName: tool,
      arguments: args,
      workspacePath: runtime.workspaceRoot,
      ...(runtime.config.workspaceIdentity ? { workspaceIdentity: String(runtime.config.workspaceIdentity) } : {}),
    });
    return { result, durationMs: Date.now() - startedAt };
  } catch (error) {
    throw new McpControlError("failed", error instanceof Error ? error.message : "The tool call failed.");
  }
}

export async function mcpControlReadResource(runtime: AgentRuntimeInternal, server: string, uri: string): Promise<{ contents: unknown[] }> {
  const port = requirePort(runtime);
  if (!port.readResource) throw new McpControlError("unavailable", "MCP resources are not supported.");
  if (runtime.taskDisabledMcpServers.has(server)) throw new McpControlError("refused", `The server "${server}" is turned off for this session.`);
  const status = (await port.status())[server];
  if (status?.status !== "connected") throw new McpControlError("unavailable", "This server is not connected.");
  try {
    return (await port.readResource({ serverName: server, uri })) as { contents: unknown[] };
  } catch (error) {
    throw new McpControlError("failed", error instanceof Error ? error.message : "The resource could not be read.");
  }
}
