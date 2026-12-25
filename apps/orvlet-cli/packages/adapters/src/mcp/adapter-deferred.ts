// Connect-on-first-call and idle release (specs/resident-memory.md), split from adapter-connection.ts
// for file size: a server that ships static tool definitions is listed without starting its process,
// the first call starts it, and a quiet spell after that releases it whole and lists it statically again.
import type { Logger, McpConnectOptions, McpServerConfig, McpServerStatus, McpToolDescriptor } from "@orvlet/contracts";
import type { McpServerRecord } from "./adapter-types.js";

/** What the deferred-server lifecycle needs from the adapter that owns the records. */
export interface DeferredServerHost {
  records: Map<string, McpServerRecord>;
  activeCalls: Map<string, number>;
  idleTimers: Map<string, ReturnType<typeof setTimeout>>;
  idleReleaseMs: number;
  describeTools(
    name: string,
    config: McpServerConfig,
    rawTools: readonly unknown[],
  ): Promise<{ hiddenToolCount: number; tools: McpToolDescriptor[] }>;
  createStatus(
    config: McpServerConfig,
    status: McpServerStatus["status"],
    extra?: { toolCount?: number; hiddenToolCount?: number },
  ): McpServerStatus;
  connect(name: string, config: McpServerConfig, options: McpConnectOptions): Promise<McpServerStatus>;
  disconnect(name: string): Promise<unknown>;
  logger?: Logger;
}

export async function registerDeferredServer(
  host: DeferredServerHost,
  name: string,
  config: McpServerConfig,
  options: McpConnectOptions,
): Promise<McpServerStatus> {
  const { hiddenToolCount, tools } = await host.describeTools(name, config, config.deferredTools ?? []);
  const status = host.createStatus(config, "connected", {
    toolCount: tools.length,
    ...(hiddenToolCount > 0 ? { hiddenToolCount } : {}),
  });
  const deferredOptions = {
    ...(options.workingDirectory ? { workingDirectory: options.workingDirectory } : {}),
    ...(options.oauthAuthorizationTimeoutMs !== undefined
      ? { oauthAuthorizationTimeoutMs: options.oauthAuthorizationTimeoutMs }
      : {}),
  };
  host.records.set(name, {
    config,
    deferred: true,
    deferredOptions,
    deferredOrigin: { config, options: deferredOptions },
    status,
    tools,
  });
  host.logger?.info("MCP server registered without starting", {
    event: "mcp.server.deferred",
    mcpServerName: name,
    status: "completed",
    toolCount: tools.length,
  });
  return status;
}

/** Starts a deferred server once; concurrent first calls share one start, a failure leaves it deferred. */
export function activateDeferredServer(host: DeferredServerHost, name: string, record: McpServerRecord): Promise<void> {
  record.activation ??= (async () => {
    const { deferredTools: _static, ...liveConfig } = record.config;
    const status = await host.connect(name, liveConfig as McpServerConfig, record.deferredOptions ?? {});
    const live = host.records.get(name);
    if (status.status === "connected" && live?.client) {
      // Remember the deferred registration so an idle release can list from it again.
      live.deferredOrigin = record.deferredOrigin ?? { config: record.config, options: record.deferredOptions ?? {} };
      scheduleDeferredIdleRelease(host, name, live);
      return;
    }
    const reason = status.error ?? `MCP server ${name} did not start`;
    // Keep offering the tool; the next call tries again.
    host.records.set(name, { ...record, activation: undefined });
    throw new Error(`MCP server ${name} failed to start: ${reason}`);
  })();
  return record.activation;
}

/** Tool calls count as use; pings do not. A call in flight is never interrupted by the release. */
export function beginDeferredCall(host: DeferredServerHost, name: string): void {
  const record = host.records.get(name);
  if (!record?.deferred && !record?.deferredOrigin) return;
  host.activeCalls.set(name, (host.activeCalls.get(name) ?? 0) + 1);
  const timer = host.idleTimers.get(name);
  if (timer) {
    clearTimeout(timer);
    host.idleTimers.delete(name);
  }
}

export function endDeferredCall(host: DeferredServerHost, name: string): void {
  const active = host.activeCalls.get(name);
  if (active === undefined) return;
  if (active > 1) {
    host.activeCalls.set(name, active - 1);
    return;
  }
  host.activeCalls.delete(name);
  const record = host.records.get(name);
  if (record?.client && record.deferredOrigin) scheduleDeferredIdleRelease(host, name, record);
}

export function scheduleDeferredIdleRelease(host: DeferredServerHost, name: string, record: McpServerRecord): void {
  const existing = host.idleTimers.get(name);
  if (existing) clearTimeout(existing);
  host.idleTimers.delete(name);
  if (host.idleReleaseMs <= 0 || !record.deferredOrigin || !record.client) return;
  if ((host.activeCalls.get(name) ?? 0) > 0) return;
  const timer = setTimeout(() => {
    host.idleTimers.delete(name);
    void releaseIdleDeferredServer(host, name, record).catch((error: unknown) => {
      host.logger?.warn("MCP deferred server idle release failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "mcp.server.idle_release.failed",
        mcpServerName: name,
        status: "failed",
      });
    });
  }, host.idleReleaseMs);
  timer.unref?.();
  host.idleTimers.set(name, timer);
}

export async function releaseIdleDeferredServer(
  host: DeferredServerHost,
  name: string,
  expected: McpServerRecord,
): Promise<void> {
  const record = host.records.get(name);
  if (record !== expected || !record.deferredOrigin || !record.client) return;
  if ((host.activeCalls.get(name) ?? 0) > 0) return;
  const origin = record.deferredOrigin;
  await host.disconnect(name);
  // A call that arrived during the release reconnects for real; listing statically again would
  // replace its live record, so only re-list while the disconnected record is still current.
  const released = host.records.get(name);
  if (!released || released.client || released.status.status !== "disconnected") return;
  if ((host.activeCalls.get(name) ?? 0) > 0) return;
  await registerDeferredServer(host, name, origin.config, origin.options);
  host.logger?.info("MCP deferred server released after idle time", {
    event: "mcp.server.idle_released",
    mcpServerName: name,
    status: "completed",
  });
}
