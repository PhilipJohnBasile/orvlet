import { appleDataOfflineRefusal } from "@orvlet/shared";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import type {
  McpCallToolOptions,
  McpCallToolRequest,
  McpConnectOptions,
  McpConnectionSnapshot,
  McpPort,
  McpResourceListing,
  McpServerConfig,
  McpServerStatus,
  McpToolCallResult,
  McpToolDescriptor,
} from "@orvlet/contracts";
import { createPooledMcp2xPortMethods } from "./pool-extensions.js";
import { connectionKey, createConnectionContext } from "./pool-key.js";
import { createCatalogSnapshotReader } from "./catalog-snapshot.js";
import type { McpConnectionPool, McpConnectionPoolOptions, PoolEntry } from "./pool-types.js";
import {
  awaitWithAbortSignal,
  type McpServerToolSnapshot,
  type McpToolCatalogCache,
  type McpToolCatalogPublication,
} from "./tool-catalog-cache.js";
import type { InternalMcpCallToolOptions } from "./transport-errors.js";

export type { McpConnectionContext, McpConnectionPool, McpConnectionPoolOptions } from "./pool-types.js";

const DEFAULT_IDLE_GRACE_MS = 30_000;

export interface McpLivePortExtensions {
  onSnapshotChanged?(listener: () => void): () => void;
  getToolSnapshot?(): Record<string, McpServerToolSnapshot>;
  waitForServer?(serverName: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<{ timedOut: boolean }>;
}

export type PooledMcpPort = McpPort & McpLivePortExtensions;

export interface McpConnectionPoolOptionsWithCatalog extends McpConnectionPoolOptions {
  toolCatalogCache?: McpToolCatalogCache;
}

export function createMcpConnectionPool(options: McpConnectionPoolOptionsWithCatalog): McpConnectionPool {
  const entries = new Map<string, PoolEntry>();
  const idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS;
  const isOffline = options.isOffline ?? (() => currentOfflineModeState()?.isOffline() === true);
  const logger = options.logger?.child({ module: "adapters.mcp.pool" });
  const toolCatalogCache = options.toolCatalogCache;
  let closed = false;
  let leaseSequence = 0;

  const snapshotListeners = new Set<() => void>();
  const notifySnapshot = () => {
    for (const listener of Array.from(snapshotListeners)) {
      try { listener(); } catch (error) {
        logger?.error("MCP snapshot listener failed", error instanceof Error ? error : new Error(String(error)), { event: "mcp.snapshot.listener_failed" });
      }
    }
  };

  const closeEntry = async (entry: PoolEntry): Promise<void> => {
    const startedAt = Date.now();
    entry.catalogPublishers.clear();
    entry.stopObserving?.();
    if (entry.closeTimer) clearTimeout(entry.closeTimer);
    entry.closeTimer = undefined;
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    try {
      await entry.adapter.close();
      logger?.info("MCP pooled connection closed", { ...entry.connectionContext, durationMs: Date.now() - startedAt, event: "mcp.pool.connection.closed", mcpServerName: entry.serverName, status: "completed" });
    } catch (error) {
      logger?.warn("MCP pooled connection close failed", { ...entry.connectionContext, error: error instanceof Error ? error.message : String(error), event: "mcp.pool.connection.close.failed", mcpServerName: entry.serverName });
    } finally {
      options.telemetry?.unregisterConnection({ connectionId: entry.connectionContext.mcpConnectionId });
    }
  };

  const scheduleClose = (entry: PoolEntry): void => {
    if (entry.closeTimer) return;
    if (idleGraceMs <= 0) { void closeEntry(entry); return; }
    entry.closeTimer = setTimeout(() => {
      entry.closeTimer = undefined;
      if (entry.refs.size === 0) void closeEntry(entry);
    }, idleGraceMs);
    entry.closeTimer.unref?.();
  };

  const revalidateEntry = async (entry: PoolEntry, config: McpServerConfig, connectOptions: McpConnectOptions): Promise<void> => {
    if (entry.revalidating) { await entry.revalidating; return; }
    const run = (async () => {
      const connected = await entry.connecting.then(() => true, () => false);
      const state = connected ? (await entry.adapter.status())[entry.serverName]?.status : undefined;
      if (state === "connecting" || state === "disabled" || state === "untrusted") return;
      if (state === "connected" && ((await entry.adapter.pingServer?.(entry.serverName)) ?? true)) {
        logger?.debug("MCP pooled connection revalidated", { ...entry.connectionContext, event: "mcp.pool.connection.revalidated", mcpServerName: entry.serverName, status: "completed" });
        return;
      }
      logger?.warn("MCP pooled connection is stale; reconnecting", { ...entry.connectionContext, event: "mcp.pool.connection.stale", mcpConnectionState: state ?? "unknown", mcpServerName: entry.serverName, status: "started" });
      entry.connecting = entry.adapter.connectServer(entry.serverName, config, connectOptions);
      await entry.connecting.catch(() => undefined);
    })();
    entry.revalidating = run.finally(() => { entry.revalidating = undefined; });
    await entry.revalidating;
  };

  const acquireLease = (leaseOptions: { leaseId?: string; sessionId?: string } = {}): PooledMcpPort => {
    if (closed) throw new Error("MCP connection pool is closed");
    const leaseId = `${++leaseSequence}:${leaseOptions.leaseId ?? "lease"}`;
    const sessionId = leaseOptions.sessionId?.trim() || undefined;
    const readCatalog = createCatalogSnapshotReader(sessionId ? logger : undefined);
    const leased = new Map<string, string>();
    const leaseListeners = new Set<() => void>();
    const leaseShutdown = new AbortController();
    let leaseClosed = false;
    let catalogPublication: McpToolCatalogPublication | undefined;
    let preparing: Set<string> | undefined;

    const callerSignal = (signal?: AbortSignal) =>
      signal ? AbortSignal.any([leaseShutdown.signal, signal]) : leaseShutdown.signal;

    const requireEntry = (serverName: string): PoolEntry => {
      if (leaseClosed || closed) throw new Error("MCP session lease is closed");
      const key = leased.get(serverName);
      const entry = key ? entries.get(key) : undefined;
      if (!entry) throw new Error(`MCP server is not leased by this session: ${serverName}`);
      return entry;
    };

    const releaseEntryOwner = (entry: PoolEntry, serverName: string): void => {
      if (!entry.refs.delete(leaseId)) return;
      entry.catalogPublishers.delete(publishCatalogSnapshot);
      options.telemetry?.releaseOwner({ connectionId: entry.connectionContext.mcpConnectionId, ownerId: leaseId });
      logger?.info("MCP connection lease released", { ...entry.connectionContext, event: "mcp.pool.lease.released", mcpLeaseId: leaseId, mcpServerName: serverName, refCount: entry.refs.size, ...(sessionId ? { sessionId } : {}) });
      if (entry.refs.size === 0) scheduleClose(entry);
    };

    const release = (serverName: string): void => {
      const key = leased.get(serverName);
      if (!key) return;
      leased.delete(serverName);
      queueMicrotask(notifySnapshot);
      const entry = entries.get(key);
      if (entry) releaseEntryOwner(entry, serverName);
    };

    const readRawToolSnapshot = (): Record<string, McpServerToolSnapshot> => {
      const result: Record<string, McpServerToolSnapshot> = {};
      for (const [serverName, key] of leased) {
        const entry = entries.get(key);
        const current = (entry?.adapter as PooledMcpPort | undefined)?.getToolSnapshot?.()?.[serverName];
        if (!entry || !current) continue;
        result[serverName] = current.toolsVersion
          ? { ...current, toolsVersion: `${entry.connectionContext.mcpConnectionId}:${current.toolsVersion}` }
          : current;
      }
      return result;
    };

    const publishCatalogSnapshot = () => { catalogPublication?.publish(readRawToolSnapshot()); };

    const acquire = async (
      serverName: string,
      config: McpServerConfig,
      connectOptions: McpConnectOptions = {},
    ): Promise<McpServerStatus> => {
      if (leaseClosed || closed) throw new Error("MCP session lease is closed");
      const signal = callerSignal(connectOptions.signal);
      signal.throwIfAborted();
      const key = connectionKey({ config, connectOptions, leaseId, serverName });
      const previousKey = leased.get(serverName);
      let entry = entries.get(key);
      let ownerAdded = false;
      if (entry) {
        if (entry.closeTimer) clearTimeout(entry.closeTimer);
        entry.closeTimer = undefined;
        const previousRefCount = entry.refs.size;
        entry.refs.add(leaseId);
        ownerAdded = entry.refs.size !== previousRefCount;
        if (connectOptions.revalidate) await revalidateEntry(entry, config, connectOptions);
      } else {
        const connectionContext = createConnectionContext({ config, connectOptions, sessionId });
        options.telemetry?.registerConnection({ connectionId: connectionContext.mcpConnectionId, isolation: connectionContext.mcpIsolation, serverName, ...(config.source ? { source: config.source.kind } : {}) });
        const adapter = options.createAdapter({ connectionContext, config, serverName, workingDirectory: connectOptions.workingDirectory }) as PooledMcpPort;
        const catalogPublishers = new Set<() => void>();
        const stopObserving = adapter.onSnapshotChanged?.(() => {
          for (const publish of catalogPublishers) publish();
          notifySnapshot();
        });
        const poolConnectOptions: McpConnectOptions =
          connectionContext.mcpIsolation === "workspace" ? { ...connectOptions, signal: undefined } : connectOptions;
        entry = {
          adapter,
          config,
          connectionContext,
          connecting: adapter.connectServer(serverName, config, poolConnectOptions),
          key,
          refs: new Set([leaseId]),
          catalogPublishers,
          ...(stopObserving ? { stopObserving } : {}),
          serverName,
        };
        entries.set(key, entry);
        ownerAdded = true;
        logger?.info("MCP pooled connection created", { ...connectionContext, event: "mcp.pool.connection.created", mcpServerName: serverName, transport: config.type });
      }
      if (previousKey && previousKey !== key) {
        const previous = entries.get(previousKey);
        if (previous) releaseEntryOwner(previous, serverName);
      }
      leased.set(serverName, key);
      if (toolCatalogCache) entry.catalogPublishers.add(publishCatalogSnapshot);
      queueMicrotask(notifySnapshot);
      if (ownerAdded) {
        options.telemetry?.acquireOwner({ connectionId: entry.connectionContext.mcpConnectionId, ownerId: leaseId, ...(sessionId ? { sessionId } : {}) });
      }
      if (previousKey !== key) {
        logger?.info("MCP connection lease acquired", { ...entry.connectionContext, event: "mcp.pool.lease.acquired", mcpLeaseId: leaseId, mcpServerName: serverName, refCount: entry.refs.size, ...(sessionId ? { sessionId } : {}) });
      }
      const status = await awaitWithAbortSignal(entry.connecting, signal);
      publishCatalogSnapshot();
      return status;
    };

    const snapshot = async (): Promise<McpConnectionSnapshot> => {
      const statuses: Record<string, McpServerStatus> = {};
      const tools: McpToolDescriptor[] = [];
      for (const [serverName, key] of leased) {
        const entry = entries.get(key);
        if (!entry) continue;
        const status = (await entry.adapter.status())[serverName];
        if (status) statuses[serverName] = status;
        tools.push(...(await entry.adapter.listTools()));
      }
      return { statuses, tools };
    };

    const listLeasedResourceServers = async (): Promise<string[]> => {
      const names: string[] = [];
      for (const [serverName, key] of leased) {
        const entry = entries.get(key);
        if (entry?.adapter.listResourceServers && (await entry.adapter.listResourceServers()).includes(serverName)) {
          names.push(serverName);
        }
      }
      return names;
    };

    return {
      onSnapshotChanged(listener: () => void): () => void {
        snapshotListeners.add(listener);
        leaseListeners.add(listener);
        return () => { snapshotListeners.delete(listener); leaseListeners.delete(listener); };
      },
      getToolSnapshot(): Record<string, McpServerToolSnapshot> {
        return readCatalog(readRawToolSnapshot(), catalogPublication);
      },
      async waitForServer(serverName, waitOptions) {
        const signal = callerSignal(waitOptions.signal);
        signal.throwIfAborted();
        const key = leased.get(serverName);
        const entry = key ? entries.get(key) : undefined;
        if (!entry) return { timedOut: false };
        const extended = entry.adapter as PooledMcpPort;
        if (extended.waitForServer) {
          return await extended.waitForServer(serverName, { timeoutMs: waitOptions.timeoutMs, signal });
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const race = Promise.race([
            entry.connecting.then(() => ({ timedOut: false }), () => ({ timedOut: false })),
            new Promise<{ timedOut: boolean }>((res) => {
              timer = setTimeout(() => res({ timedOut: true }), Math.max(0, waitOptions.timeoutMs));
              timer.unref?.();
            }),
          ]);
          return await awaitWithAbortSignal(race, signal);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      },
      async callTool(request: McpCallToolRequest, callOptions?: McpCallToolOptions): Promise<McpToolCallResult> {
        const entry = requireEntry(request.serverName);
        const refusal = appleDataOfflineRefusal(
          { serverName: request.serverName, command: entry.config.type === "stdio" ? entry.config.command : undefined },
          request.toolName,
          isOffline(),
        );
        if (refusal) throw new Error(refusal);
        const internalOptions: InternalMcpCallToolOptions = {
          ...callOptions,
          signal: callerSignal(callOptions?.signal),
          retryAllowed: () => !leaseClosed && leased.get(request.serverName) === entry.key && entries.get(entry.key) === entry,
        };
        return await entry.adapter.callTool(request, internalOptions);
      },
      listResourceServers: listLeasedResourceServers,
      async listResources(request = {}, listOptions) {
        const names = request.serverName ? [request.serverName] : await listLeasedResourceServers();
        const listing: McpResourceListing = { resources: [], templates: [], errors: [] };
        for (const serverName of names) {
          const key = leased.get(serverName);
          const adapter = key ? entries.get(key)?.adapter : undefined;
          if (!adapter?.listResources) { listing.errors.push({ serverName, error: "The server is not connected" }); continue; }
          const result = await adapter.listResources({ serverName }, listOptions);
          listing.resources.push(...result.resources);
          listing.templates.push(...result.templates);
          listing.errors.push(...result.errors);
        }
        return listing;
      },
      async listPrompts(request, listOptions) {
        const adapter = requireEntry(request.serverName).adapter;
        return adapter.listPrompts ? await adapter.listPrompts(request, listOptions) : { supported: false, prompts: [] };
      },
      ...createPooledMcp2xPortMethods({ entries, leased, requireEntry }),
      async approveToolDefinition(serverName, toolName, definitionHash) {
        const adapter = requireEntry(serverName).adapter;
        return adapter.approveToolDefinition ? await adapter.approveToolDefinition(serverName, toolName, definitionHash) : false;
      },
      async readResource(request, readOptions) {
        const adapter = requireEntry(request.serverName).adapter;
        if (!adapter.readResource) throw new Error("MCP resources are not supported");
        return await adapter.readResource(request, readOptions);
      },
      async close(): Promise<void> {
        if (leaseClosed) return;
        leaseClosed = true;
        leaseShutdown.abort(new Error("MCP session lease closed"));
        for (const listener of leaseListeners) snapshotListeners.delete(listener);
        leaseListeners.clear();
        for (const serverName of leased.keys()) release(serverName);
      },
      async connectConfiguredServers(servers, connectOptions = {}): Promise<McpConnectionSnapshot> {
        // Release revoked definitions before any async fingerprint read. A newer reload or
        // explicit disconnect supersedes a pending read, even when the server name is reused.
        const pending = new Set(Object.keys(servers));
        preparing = pending;
        catalogPublication = undefined;
        for (const [serverName, key] of leased) {
          const config = servers[serverName];
          if (!pending.has(serverName) || !config || key !== connectionKey({ config, connectOptions, leaseId, serverName })) {
            release(serverName);
          }
        }
        if (toolCatalogCache) {
          const prepared = await toolCatalogCache.prepareAsync({
            servers,
            workingDirectory: connectOptions.workingDirectory,
            workspaceIdentity: connectOptions.workspaceIdentity,
          }).catch(() => {
            logger?.warn("MCP tool catalog lookup failed", { event: "mcp.catalog.lookup_failed" });
            return undefined;
          });
          if (leaseClosed || closed || preparing !== pending) return { statuses: {}, tools: [] };
          if (pending.size === Object.keys(servers).length) catalogPublication = prepared;
        }
        preparing = undefined;
        await Promise.all([...pending].map((name) => acquire(name, servers[name]!, connectOptions)));
        return await snapshot();
      },
      connectServer(serverName, config, connectOptions = {}) {
        preparing?.delete(serverName);
        catalogPublication?.invalidate([serverName]);
        return acquire(serverName, config, connectOptions);
      },
      async disconnectServer(serverName: string): Promise<McpServerStatus | undefined> {
        preparing?.delete(serverName);
        const key = leased.get(serverName);
        const entry = key ? entries.get(key) : undefined;
        const priorStatus = entry?.adapter.status();
        release(serverName);
        const status = (await priorStatus)?.[serverName];
        return status ? { ...status, status: "disconnected", toolCount: 0, updatedAt: new Date().toISOString() } : undefined;
      },
      listTools: async () => (await snapshot()).tools,
      async pingServer(serverName, pingOptions): Promise<boolean> {
        const key = leased.get(serverName);
        const adapter = key ? entries.get(key)?.adapter : undefined;
        return adapter ? ((await adapter.pingServer?.(serverName, pingOptions)) ?? true) : false;
      },
      status: async () => (await snapshot()).statuses,
      async liveConfigs(): Promise<Record<string, McpServerConfig>> {
        const configs: Record<string, McpServerConfig> = {};
        for (const [serverName, key] of leased) {
          const entry = entries.get(key);
          if (entry) configs[serverName] = entry.config;
        }
        return configs;
      },
    };
  };

  return {
    acquireLease,
    async close(): Promise<void> {
      closed = true;
      snapshotListeners.clear();
      const pending = [...entries.values()];
      entries.clear();
      await Promise.all(pending.map(closeEntry));
    },
    stats: () => ({
      activeConnections: entries.size,
      pendingCloseConnections: [...entries.values()].filter((entry) => entry.refs.size === 0).length,
    }),
  };
}
