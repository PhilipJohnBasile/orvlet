import { Client, SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Logger, McpOAuthConfig, McpServerConfig, McpServerStatus, McpToolDescriptor } from "@orvlet/contracts";
import { type NetworkEgressEnvPolicy } from "./network.js";
import { type McpConnectionContext } from "./pool.js";
import { type McpOAuthRuntimeOptions } from "./oauth.js";
import type { McpTelemetryTracker } from "./telemetry.js";

export interface CreateMcpAdapterOptions {
  clientName?: string;
  clientVersion?: string;
  connectionContext?: McpConnectionContext;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  telemetry?: McpTelemetryTracker;
  mcpOAuth?: McpOAuthRuntimeOptions;
  network?: NetworkEgressEnvPolicy;
  workingDirectory?: string;
  /** File that keeps the per-server tool-definition record across sessions; memory only when absent. */
  definitionLedgerPath?: string;
  /** Idle time before a started deferred server is released (specs/resident-memory.md); `0` or less disables it. */
  deferredIdleReleaseMs?: number;
  /** Project identity of the workspace (specs/shell-environment-policy.md); a path alone otherwise. */
  workspaceIdentity?: string;
  /** Test seam: the command sandbox settings file that holds the shell environment policy. */
  commandSandboxSettingsPath?: string;
}

export type McpClient = Client;
export type McpTransport = StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;
export type AuthorizationCodeOAuthConfig = Extract<McpOAuthConfig, { type: "authorization_code" }>;

export interface McpServerRecord {
  /** The server advertised the `resources` capability (specs/mcp-resources.md). */
  resources?: boolean;
  client?: McpClient;
  abortController?: AbortController;
  connecting?: Promise<McpServerStatus>;
  /** Listed from static tool definitions; the process starts on the first call (specs/resident-memory.md). */
  deferred?: boolean;
  deferredOptions?: { workingDirectory?: string; oauthAuthorizationTimeoutMs?: number };
  /** The deferred registration this live connection came from; an idle release lists it again. */
  deferredOrigin?: {
    config: McpServerConfig;
    options: { workingDirectory?: string; oauthAuthorizationTimeoutMs?: number };
  };
  activation?: Promise<void>;
  config: McpServerConfig;
  status: McpServerStatus;
  tools: McpToolDescriptor[];
  transport?: McpTransport;
}
