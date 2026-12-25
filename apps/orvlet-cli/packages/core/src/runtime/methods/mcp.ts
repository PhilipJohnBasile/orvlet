import { describePendingCatalogs } from "./pending-mcp-catalog.js";
import { currentAiCapabilities } from "./ai-runs.js";
import { traceContextToLogContext } from "../deps.js";
import { registerSessionMcpTools } from "../mcp-control.js";
import { subscribeMcpChannels } from "../../mcp/channels.js";
import { toMcpToolName } from "../../mcp/name.js";
import { optionalServersGraceMs, startupWithGracePeriod } from "./mcp-optional-startup.js";
import { MCP_RESOURCE_TOOL_NAMES, registerMcpResourceTools } from "../../mcp/resource-tools.js";
import { profileBuiltInServers } from "../../mcp/profile-server-scope.js";
import { excludeTaskDisabledMcpResources, visibleServers } from "./task-mcp-servers.js";
import {
  MCP_LATE_BIND_WAIT_MS,
  WAIT_FOR_MCP_SERVERS_TOOL_NAME,
  WAIT_FOR_MCP_SERVERS_WAIT_MS,
  classifyMcpServerStatus,
  createReplyLateBindingWaitBudget,
  createWaitForMcpServersToolEntry,
  extractRawMcpServerSegment,
  formatUnavailableMcpToolError,
  matchExactMcpServerName,
  parseMcpToolServerName,
  waitForPromiseBounded,
  type LateBindingMcpToolResolution,
  type McpServerWaitPort,
  type ReplyLateBindingWaitBudget,
  type WaitForMcpServersResult,
} from "../../tool/handlers/wait-for-mcp-servers.js";
import type { McpConnectionSnapshot, McpPort, TraceContext } from "../deps.js";
import type { McpServerConfig, McpServerStatus, McpToolDescriptor } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

export {
  MCP_LATE_BIND_WAIT_MS, createReplyLateBindingWaitBudget, parseMcpToolServerName,
  type LateBindingMcpToolResolution, type ReplyLateBindingWaitBudget,
};

const MCP_SESSION_OAUTH_AUTHORIZATION_TIMEOUT_MS = 15_000;
const stopObservation = new WeakMap<AgentRuntimeInternal, () => void>();

interface LiveMcpPortHooks {
  onSnapshotChanged?(listener: () => void): () => void;
  getToolSnapshot?(): Record<string, { status: McpServerStatus; tools?: readonly McpToolDescriptor[]; toolsVersion?: string }>;
  waitForServer?(serverName: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<{ timedOut: boolean }>;
}

const exhaustedInitialWaitByRuntime = new WeakMap<AgentRuntimeInternal, Map<string, string>>();

export function startMcpStartup(this: AgentRuntimeInternal, traceContext: TraceContext): Promise<McpConnectionSnapshot> | undefined {
  if (this.mcpInitialized) return this.mcpStartupPromise;
  if (this.shuttingDown || this.config.phoneControl?.localOnly || !currentAiCapabilities(this).tools.orvletMcp) return undefined;
  this.mcpInitialized = true;
  if (!this.mcpPort || this.config.mcp?.enabled === false) {
    this.mcpToolsRegistered = true;
    return undefined;
  }

  const servers = this.config.mcp?.servers ?? {};
  if (this.config.taskType !== "subagent_child" && !this.mcpChannelUnsubscribe) {
    this.mcpChannelUnsubscribe = subscribeMcpChannels(this.mcpPort, servers, (text) => {
      this.enqueueBackgroundTaskNotification({ text, toolName: "mcp-channel", traceContext: this.rootTraceContext });
    });
  }
  if (Object.keys(servers).length === 0) {
    const startup = Promise.all([this.mcpPort.status(), this.mcpPort.listTools()])
      .then(([statuses, tools]) => ({ statuses, tools }))
      .catch((error) => {
        this.logger?.warn("MCP existing tool discovery failed", { ...traceContextToLogContext(traceContext), error: error instanceof Error ? error.message : String(error), event: "mcp.existing_tools.failed", module: "core.runtime", status: "failed" });
        return { statuses: {}, tools: [] };
      });
    this.mcpStartupPromise = this.trackResidencyBlockingWork(startup);
    return this.mcpStartupPromise;
  }

  const startedAt = Date.now();
  const startup = this.mcpPort
    .connectConfiguredServers(servers, {
      oauthAuthorizationTimeoutMs: MCP_SESSION_OAUTH_AUTHORIZATION_TIMEOUT_MS,
      trace: traceContext,
      workingDirectory: this.workingDirectory,
      workspaceIdentity: this.config.workspaceIdentity?.toString(),
    })
    .then((snapshot) => {
      const statusCounts = Object.values(snapshot.statuses).reduce<Record<string, number>>((counts, status) => {
        counts[status.status] = (counts[status.status] ?? 0) + 1;
        return counts;
      }, {});
      this.logger?.info("MCP startup completed", { ...traceContextToLogContext(traceContext), durationMs: Date.now() - startedAt, event: "mcp.startup.completed", module: "core.runtime", serverCount: Object.keys(servers).length, status: "completed", statusCounts, toolCount: snapshot.tools.length });
      return snapshot;
    })
    .catch((error) => {
      this.logger?.warn("MCP startup failed", { ...traceContextToLogContext(traceContext), durationMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error), event: "mcp.startup.failed", module: "core.runtime", status: "failed" });
      return { statuses: {}, tools: [] };
    });
  const tracked = this.trackResidencyBlockingWork(startup);
  // The desktop observes individual connections and needs no optional-server polling timer.
  const graceMs = useBackgroundStartup(this) ? undefined : optionalServersGraceMs(servers);
  if (graceMs === undefined) {
    this.mcpStartupPromise = tracked;
  } else {
    this.mcpFullStartupPromise = tracked;
    this.mcpStartupPromise = startupWithGracePeriod({ port: this.mcpPort, servers, graceMs, fullStartup: tracked });
  }
  this.logger?.debug("MCP startup scheduled", { ...traceContextToLogContext(traceContext), event: "mcp.startup.scheduled", module: "core.runtime", serverCount: Object.keys(servers).length, status: "started" });
  return this.mcpStartupPromise;
}

function useBackgroundStartup(runtime: AgentRuntimeInternal): boolean {
  return runtime.config.taskType === "interactive" && runtime.config.mcp?.asyncStartup === true &&
    Object.keys(runtime.config.mcp.servers ?? {}).length > 0;
}

/** Observe only this session's initial server definitions until startup completes or the session closes. */
export function startMcpBackgroundStartup(runtime: AgentRuntimeInternal, traceContext: TraceContext): void {
  stopObservation.get(runtime)?.();
  const startup = runtime.startMcpStartup(traceContext);
  const port = runtime.mcpPort as (McpPort & LiveMcpPortHooks) | undefined;
  runtime.mcpToolsRegistered = true;
  if (!startup || !port || runtime.shuttingDown) return;
  const config = runtime.config.mcp;
  const servers = { ...config?.servers };
  const current = () => !runtime.shuttingDown && runtime.mcpPort === port &&
    runtime.config.mcp === config && config?.enabled !== false;
  const reportFailure = () => {
    if (current()) runtime.logger?.warn("MCP background discovery failed", { ...traceContextToLogContext(traceContext), event: "mcp.background.failed", module: "core.runtime", status: "failed" });
  };
  const observed = new Set<string>();
  const publish = (snapshot?: McpConnectionSnapshot) => {
    if (!current()) return;
    const live = port.getToolSnapshot?.();
    const connected = Object.keys(servers).filter((name) => {
      const status = live ? live[name]?.status : snapshot?.statuses[name];
      return status?.status === "connected" && servers[name]?.enabled !== false && servers[name] === config?.servers?.[name];
    });
    const tools = live
      ? connected.flatMap((name) => live[name]?.tools?.filter((tool) => tool.serverName === name) ?? [])
      : snapshot?.tools.filter((tool) => connected.includes(tool.serverName)) ?? [];
    registerLateMcpTools(runtime, port, tools, traceContext);
    // Resource-only servers have no tool descriptors. Probe once as each peer becomes ready.
    if (!connected.some((name) => !observed.has(name))) return;
    for (const name of connected) observed.add(name);
    const refresh = registerRuntimeMcpResources(runtime, port).then((resources) => {
      if (current() && resources.length) runtime.invalidateToolCache();
    });
    void runtime.trackResidencyBlockingWork(refresh).catch(reportFailure);
  };
  const unsubscribe = port.onSnapshotChanged?.(() => publish());
  const stop = () => {
    if (stopObservation.get(runtime) !== stop) return;
    stopObservation.delete(runtime);
    runtime.shutdownSignal.removeEventListener("abort", stop);
    unsubscribe?.();
  };
  stopObservation.set(runtime, stop);
  runtime.shutdownSignal.addEventListener("abort", stop, { once: true });
  publish();
  maybeRegisterWaitForMcpServersTool(runtime);
  const complete = async () => {
    try {
      publish(await startup);
    } finally {
      stop();
    }
  };
  void runtime.trackResidencyBlockingWork(complete()).catch(reportFailure);
}

export async function initializeMcp(this: AgentRuntimeInternal, traceContext: TraceContext): Promise<void> {
  if (this.mcpToolsRegistered || !currentAiCapabilities(this).tools.orvletMcp) return;
  if (this.config.phoneControl?.localOnly) { this.mcpToolsRegistered = true; return; }
  if (useBackgroundStartup(this)) {
    startMcpBackgroundStartup(this, traceContext);
    return;
  }

  const startup = this.startMcpStartup(traceContext);
  const mcpPort = this.mcpPort;
  if (!startup || !mcpPort) { this.mcpToolsRegistered = true; return; }
  const config = this.config.mcp;
  const serverCount = Object.keys(config?.servers ?? {}).length;

  try {
    const snapshot = await startup;
    if (this.shuttingDown || this.mcpPort !== mcpPort || this.config.mcp !== config) return;
    const registered = registerSessionMcpTools(this, mcpPort, snapshot.tools);
    const resourceTools = await registerRuntimeMcpResources(this, mcpPort);
    if (registered.length > 0 || resourceTools.length > 0) this.invalidateToolCache();
    this.logger?.info("MCP tools registered", { ...traceContextToLogContext(traceContext), event: "mcp.tools.registered", module: "core.runtime", registeredToolCount: registered.length, serverCount, status: "completed" });
  } catch (error) {
    this.mcpToolsRegistered = true;
    this.logger?.warn("MCP initialization failed", { ...traceContextToLogContext(traceContext), error: error instanceof Error ? error.message : String(error), event: "mcp.initialization.failed", module: "core.runtime", status: "failed" });
  }
  this.mcpToolsRegistered = true;
  const fullStartup = this.mcpFullStartupPromise;
  if (fullStartup) void fullStartup.then((snapshot) => registerLateMcpTools(this, mcpPort, snapshot.tools, traceContext));
}

/** Shared 10s reply-budget late-binding resolution for calls targeting still-connecting MCP tools. */
export async function waitForLateBindingMcpTool(input: {
  runtime: AgentRuntimeInternal;
  toolName: string;
  budget: ReplyLateBindingWaitBudget;
  signal?: AbortSignal;
  traceContext?: TraceContext;
}): Promise<LateBindingMcpToolResolution> {
  const { runtime, toolName, budget, signal } = input;
  if (runtime.registry.has(toolName)) return { status: "ready", toolName };

  const config = runtime.config.mcp;
  const servers = visibleServers(runtime);
  const mcpEnabled = runtime.config.mcp?.enabled !== false;
  const serverName = parseMcpToolServerName(toolName, Object.keys(servers));
  if (!serverName) {
    return { status: "unavailable", serverName: extractRawMcpServerSegment(toolName) ?? "unknown", classification: "not_configured", message: `Error: No such tool available: ${toolName}` };
  }

  const mcpPort = runtime.mcpPort;
  const hasWaitTool = runtime.registry.has(WAIT_FOR_MCP_SERVERS_TOOL_NAME);
  if (!mcpPort || !mcpEnabled || servers[serverName]?.enabled === false || runtime.taskDisabledMcpServers.has(serverName) ||
      runtime.config.phoneControl?.localOnly || !currentAiCapabilities(runtime).tools.orvletMcp) {
    return { status: "unavailable", serverName, classification: "disabled", message: formatUnavailableMcpToolError(toolName, serverName, "disabled", hasWaitTool) };
  }

  const current = () => !signal?.aborted && !runtime.shuttingDown && runtime.mcpPort === mcpPort &&
    runtime.config.mcp === config && !runtime.taskDisabledMcpServers.has(serverName);
  const tryRegisterLiveTool = async (): Promise<boolean> => {
    if (!current()) return false;
    const matching = (await mcpPort.listTools().catch(() => [] as McpToolDescriptor[])).filter(
      (d) => d.serverName === serverName && toMcpToolName(d) === toolName,
    );
    if (matching.length === 0 || !current()) return false;
    const status = await mcpPort.status().catch(() => undefined);
    if (!current() || status?.[serverName]?.status !== "connected") return false;
    if (registerSessionMcpTools(runtime, mcpPort, matching).length > 0) {
      runtime.invalidateToolCache();
      return true;
    }
    return runtime.registry.has(toolName);
  };

  if (await tryRegisterLiveTool()) return { status: "ready", toolName };

  const statuses = await mcpPort.status().catch(() => ({} as Record<string, McpServerStatus>));
  const currentStatus = statuses[serverName];
  const snapshot = (mcpPort as McpPort & LiveMcpPortHooks).getToolSnapshot?.()[serverName];
  const hasRetainedTools = snapshot?.tools?.some((tool) => !("cached" in tool && tool.cached));
  const generation = currentStatus?.updatedAt ?? "";
  let runtimeExhausted = exhaustedInitialWaitByRuntime.get(runtime);
  if (!runtimeExhausted) { runtimeExhausted = new Map<string, string>(); exhaustedInitialWaitByRuntime.set(runtime, runtimeExhausted); }

  if (
    current() && currentStatus?.status === "connecting" &&
    !currentStatus.authorization &&
    !hasRetainedTools &&
    !budget.hasExhausted(serverName) &&
    runtimeExhausted.get(serverName) !== generation
  ) {
    const remaining = budget.remainingMs();
    if (remaining > 0) {
      const outcome = await waitForSingleServer(runtime, mcpPort, serverName, remaining, signal);
      if (outcome.timedOut && current()) { budget.markExhausted(serverName); runtimeExhausted.set(serverName, generation); }
      if (await tryRegisterLiveTool()) return { status: "ready", toolName };
    } else {
      budget.markExhausted(serverName);
    }
  }

  const latest = await mcpPort.status().catch(() => ({} as Record<string, McpServerStatus>));
  const classification = classifyMcpServerStatus(servers[serverName], latest[serverName], mcpEnabled);
  return { status: "unavailable", serverName, classification, message: formatUnavailableMcpToolError(toolName, serverName, classification, hasWaitTool) };
}

/** Creates an `McpServerWaitPort` backing `WaitForMcpServers`. */
export function createRuntimeMcpServerWaitPort(runtime: AgentRuntimeInternal, options: { waitMs?: number } = {}): McpServerWaitPort {
  const waitMs = Math.max(0, Math.floor(options.waitMs ?? WAIT_FOR_MCP_SERVERS_WAIT_MS));
  return {
    async waitForServers(requestedServers, signal): Promise<WaitForMcpServersResult> {
      signal?.throwIfAborted();
      const servers = visibleServers(runtime);
      const mcpEnabled = runtime.config.mcp?.enabled !== false;
      const mcpPort = runtime.mcpPort;
      const configuredNames = Object.keys(servers);
      const initialStatuses = mcpPort ? await mcpPort.status().catch(() => ({} as Record<string, McpServerStatus>)) : {};

      const targets: Array<{ requested: string; configured?: string }> = [];
      if (requestedServers && requestedServers.length > 0) {
        const seen = new Set<string>();
        for (const raw of requestedServers) {
          const trimmed = raw.trim();
          if (!trimmed || seen.has(trimmed)) continue;
          seen.add(trimmed);
          targets.push({ requested: trimmed, configured: matchExactMcpServerName(trimmed, configuredNames) });
        }
      } else {
        const pending = configuredNames.filter((n) => !runtime.taskDisabledMcpServers.has(n) && classifyMcpServerStatus(servers[n], initialStatuses[n], mcpEnabled) === "pending").sort();
        const fallback = pending.length > 0 ? pending : configuredNames.filter((n) => {
          const kind = classifyMcpServerStatus(servers[n], initialStatuses[n], mcpEnabled);
          return kind === "failed" || kind === "absent" || kind === "needs_auth";
        }).sort();
        for (const name of fallback) targets.push({ requested: name, configured: name });
      }

      if (mcpPort && waitMs > 0) {
        const toWait = targets.map((t) => t.configured).filter((n): n is string => n !== undefined && !runtime.taskDisabledMcpServers.has(n) && classifyMcpServerStatus(servers[n], initialStatuses[n], mcpEnabled) === "pending");
        if (toWait.length > 0) {
          const deadlineAt = Date.now() + waitMs;
          await Promise.all(toWait.map((n) => waitForSingleServer(runtime, mcpPort, n, Math.max(0, deadlineAt - Date.now()), signal)));
        }
      }

      signal?.throwIfAborted();
      const finalStatuses = mcpPort ? await mcpPort.status().catch(() => ({} as Record<string, McpServerStatus>)) : {};
      if (mcpPort) {
        const tools = await mcpPort.listTools().catch(() => [] as McpToolDescriptor[]);
        signal?.throwIfAborted();
        const ready = tools.filter(({ serverName }) =>
          finalStatuses[serverName]?.status === "connected" &&
          servers[serverName] && servers[serverName].enabled !== false &&
          servers[serverName] === runtime.config.mcp?.servers?.[serverName],
        );
        if (ready.length > 0) registerLateMcpTools(runtime, mcpPort, ready, runtime.rootTraceContext);
      }

      const result: WaitForMcpServersResult = { ready: true, connected: [], failed: [], stillPending: [], needsAuth: [], disabled: [], unknown: [] };
      for (const target of targets) {
        if (!target.configured) { result.unknown.push(target.requested); continue; }
        const name = target.configured;
        const kind = runtime.taskDisabledMcpServers.has(name) ? "disabled" : classifyMcpServerStatus(servers[name], finalStatuses[name], mcpEnabled);
        if (kind === "connected") result.connected.push(name);
        else if (kind === "pending") result.stillPending.push(name);
        else if (kind === "needs_auth") result.needsAuth.push(name);
        else if (kind === "disabled") result.disabled.push(name);
        else if (kind === "not_configured") result.unknown.push(target.requested);
        else result.failed.push(name);
      }
      describePendingCatalogs(runtime, mcpPort, servers, result);
      result.ready = result.failed.length === 0 && result.stillPending.length === 0 && result.needsAuth.length === 0 && result.disabled.length === 0 && result.unknown.length === 0;
      return result;
    },
  };
}

/** Reconciles live MCP servers against a dynamic configuration snapshot. */
export async function reconcileRuntimeMcpConfig(
  runtime: AgentRuntimeInternal,
  nextServers: Record<string, McpServerConfig>,
  options: { enabled?: boolean; traceContext?: TraceContext; nonBlocking?: boolean } = {},
): Promise<void> {
  if (runtime.shuttingDown || !runtime.mcpPort) return;
  const traceContext = options.traceContext ?? runtime.rootTraceContext;
  const enabled = options.enabled ?? runtime.config.mcp?.enabled ?? true;
  const port = runtime.mcpPort;
  const previousServers = runtime.config.mcp?.servers ?? {};
  const servers = enabled ? nextServers : {};
  const replaced = new Set(Object.keys(previousServers).filter((name) =>
    !Object.hasOwn(servers, name) || previousServers[name] !== servers[name]));
  stopObservation.get(runtime)?.();
  runtime.mcpChannelUnsubscribe?.();
  runtime.mcpChannelUnsubscribe = undefined;
  runtime.config.mcp = { ...runtime.config.mcp, enabled, servers };
  for (const name of replaced) exhaustedInitialWaitByRuntime.get(runtime)?.delete(name);
  for (const name of runtime.registry.list()) {
    const server = runtime.registry.getMetadata(name)?.mcpPresentation?.serverName;
    if ((server && replaced.has(server)) || MCP_RESOURCE_TOOL_NAMES.has(name) ||
        (name === WAIT_FOR_MCP_SERVERS_TOOL_NAME && Object.keys(servers).length === 0)) {
      runtime.registry.unregister(name);
    }
  }
  runtime.invalidateToolCache();

  const hadStarted = runtime.mcpInitialized || runtime.mcpToolsRegistered;
  runtime.mcpInitialized = false;
  runtime.mcpToolsRegistered = false;
  runtime.mcpStartupPromise = undefined;
  runtime.mcpFullStartupPromise = undefined;
  // Leave an unstarted desktop task lazy. Revocation still applies to explicit connections.
  if (!enabled || !Object.keys(servers).length || runtime.config.phoneControl?.localOnly ||
      !currentAiCapabilities(runtime).tools.orvletMcp || (options.nonBlocking && !hadStarted)) {
    await Promise.all([...replaced].map((name) => port.disconnectServer(name).catch(() => undefined)));
    return;
  }
  if (options.nonBlocking) {
    startMcpBackgroundStartup(runtime, traceContext);
    return;
  }
  await initializeMcp.call(runtime, traceContext);
}

async function waitForSingleServer(
  runtime: AgentRuntimeInternal,
  mcpPort: McpPort,
  serverName: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ timedOut: boolean }> {
  const livePort = mcpPort as McpPort & LiveMcpPortHooks;
  if (livePort.waitForServer) return await livePort.waitForServer(serverName, { timeoutMs, signal });
  const startup = runtime.mcpFullStartupPromise ?? runtime.mcpStartupPromise;
  return startup ? await waitForPromiseBounded(startup, timeoutMs, signal) : { timedOut: false };
}

function maybeRegisterWaitForMcpServersTool(runtime: AgentRuntimeInternal): void {
  if (Object.keys(visibleServers(runtime)).length === 0) return;
  if (runtime.registry.has(WAIT_FOR_MCP_SERVERS_TOOL_NAME)) return;
  if (runtime.config.toolAllowlist && !runtime.config.toolAllowlist.includes(WAIT_FOR_MCP_SERVERS_TOOL_NAME)) return;
  if (runtime.config.toolDisallowlist?.includes(WAIT_FOR_MCP_SERVERS_TOOL_NAME)) return;
  runtime.registry.register(createWaitForMcpServersToolEntry(createRuntimeMcpServerWaitPort(runtime)));
  runtime.invalidateToolCache();
}

async function registerRuntimeMcpResources(runtime: AgentRuntimeInternal, mcpPort: McpPort): Promise<string[]> {
  const config = runtime.config.mcp;
  return await registerMcpResourceTools(
    runtime.registry,
    excludeTaskDisabledMcpResources(mcpPort, (server) => runtime.taskDisabledMcpServers.has(server)),
    {
      isCurrent: () => !runtime.shuttingDown && !runtime.shutdownSignal?.aborted &&
        runtime.mcpPort === mcpPort && runtime.config.mcp === config && config?.enabled !== false,
      allowedTools: runtime.config.toolAllowlist,
      disallowedTools: runtime.config.toolDisallowlist,
      ...(runtime.config.agentProfile?.mcpServers
        ? {
            allowedServers: runtime.config.agentProfile.mcpServers,
            builtInServers: profileBuiltInServers(runtime.config.mcp?.builtInServerNames, runtime.config.agentProfile.hiddenBuiltInMcpServers),
          }
        : {}),
    },
  );
}

function registerLateMcpTools(runtime: AgentRuntimeInternal, mcpPort: McpPort, tools: readonly McpToolDescriptor[], traceContext: TraceContext): void {
  if (runtime.shuttingDown || runtime.mcpPort !== mcpPort || runtime.config.mcp?.enabled === false) return;
  // As at synchronous startup, task switches filter the provider step. Keep the admitted
  // definition so turning a connector back on does not require reconnecting the server.
  const late = tools.filter((d) => !("cached" in d && d.cached) && !runtime.registry.has(toMcpToolName(d)));
  if (late.length === 0) return;
  const registered = registerSessionMcpTools(runtime, mcpPort, late);
  if (registered.length === 0) return;
  runtime.invalidateToolCache();
  runtime.logger?.info("Late MCP tools registered", { ...traceContextToLogContext(traceContext), event: "mcp.tools.late_registered", module: "core.runtime", registeredToolCount: registered.length, status: "completed" });
}
