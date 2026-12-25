import type { Logger, McpPort, McpServerConfig, McpServerStatus } from "@orvlet/contracts";
import type { McpTelemetryTracker } from "./telemetry.js";

interface CreateMcpAdapterForPoolInput {
  connectionContext: McpConnectionContext;
  config: McpServerConfig;
  serverName: string;
  workingDirectory?: string;
}

export interface McpConnectionContext {
  mcpConnectionId: string;
  mcpIsolation: "session" | "workspace";
  sessionId?: string;
  workspaceKey?: string;
}

export interface McpConnectionPoolOptions {
  createAdapter(input: CreateMcpAdapterForPoolInput): McpPort;
  /** Work offline (specs/offline-mode.md); default: this process's offline guard. */
  isOffline?: () => boolean;
  idleGraceMs?: number;
  logger?: Logger;
  telemetry?: McpTelemetryTracker;
}

export interface McpConnectionPool {
  acquireLease(options?: { leaseId?: string; sessionId?: string }): McpPort;
  close(): Promise<void>;
  stats(): { activeConnections: number; pendingCloseConnections: number };
}

export interface PoolEntry {
  adapter: McpPort;
  /** The configuration the connection was made with (its command identifies Orvlet's helpers). */
  config: McpServerConfig;
  closeTimer?: ReturnType<typeof setTimeout>;
  connectionContext: McpConnectionContext;
  connecting: Promise<McpServerStatus>;
  key: string;
  refs: Set<string>;
  catalogPublishers: Set<() => void>;
  stopObserving?: () => void;
  /** The same entry shares a single probe and avoids repeated pings / reconnections. */
  revalidating?: Promise<void>;
  serverName: string;
}
