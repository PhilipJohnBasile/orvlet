import type { McpPort } from "@orvlet/contracts";
import {
  createMcpConnectionPool,
  type McpConnectionPool,
  type McpConnectionPoolOptionsWithCatalog,
} from "./pool.js";
import type { CreateMcpAdapterOptions } from "./adapter-types.js";
import { NodeMcpAdapter } from "./adapter-connections.js";

export function createMcpAdapter(options: CreateMcpAdapterOptions = {}): McpPort {
  return new NodeMcpAdapter(options);
}

export function createMcpAdapterConnectionPool(
  options: CreateMcpAdapterOptions & Pick<McpConnectionPoolOptionsWithCatalog, "toolCatalogCache"> = {},
): McpConnectionPool {
  return createMcpConnectionPool({
    logger: options.logger,
    telemetry: options.telemetry,
    toolCatalogCache: options.toolCatalogCache,
    createAdapter: ({ connectionContext, workingDirectory }) =>
      createMcpAdapter({
        ...options,
        connectionContext,
        workingDirectory: workingDirectory ?? options.workingDirectory,
      }),
  });
}

export {
  createMcpConnectionPool,
  type McpConnectionPool,
  type McpConnectionPoolOptions,
  type McpConnectionPoolOptionsWithCatalog,
  type McpLivePortExtensions,
  type PooledMcpPort,
} from "./pool.js";
export {
  createMcpTelemetryTracker,
  resolvePluginName,
  type McpTelemetryTracker,
  type McpTrackedProcess,
} from "./telemetry.js";
export { signOutMcpServer } from "./oauth-sign-out.js";
export {
  forgetMcpClientSecret,
  mcpClientSecretKey,
  storeMcpClientSecret,
  withStoredMcpClientSecret,
} from "./oauth-client-secret.js";
export { mcpWorkspaceRoot } from "./adapter-values.js";
export {
  createHostMcpOAuthCredentialStore,
  createKeychainMcpOAuthCredentialStore,
  setMcpOAuthHostRequester,
  type McpOAuthHostRequester,
} from "./oauth-host-store.js";

export type { CreateMcpAdapterOptions } from "./adapter-types.js";
export { sameMcpServerConfig } from "./pool-key.js";
export {
  MCP_BUILTIN_RESTART_LIMIT,
  MCP_BUILTIN_RESTART_WINDOW_MS,
  MCP_RECONNECT_WAIT_MS,
  MCP_RECOVERY_BACKOFF_MS,
  MCP_RECOVERY_MAX_ATTEMPTS,
  MCP_TERMINAL_NETWORK_FAILURE_LIMIT,
  classifyTransportError,
  countNetworkFailures,
  isBuiltinStdioServer,
  isRetryableCallError,
  isSseStreamError,
  shouldRetainCatalogOnFailure,
  type McpTransportErrorKind,
} from "./transport-errors.js";
export {
  MCP_TOOL_CATALOG_DEFAULT_CAPACITY,
  MCP_TOOL_CATALOG_DEFAULT_MAX_ENTRY_BYTES,
  MCP_TOOL_CATALOG_DEFAULT_MAX_TOTAL_BYTES,
  MCP_TOOL_CATALOG_DEFAULT_TTL_MS,
  computeStdioToolCatalogKey,
  computeStdioToolCatalogKeyAsync,
  createInMemoryMcpToolCatalog,
  resolveBinaryFingerprint,
  type BinaryFileStat,
  type InMemoryMcpToolCatalogOptions,
  type McpCatalogToolDescriptor,
  type McpServerToolSnapshot,
  type McpToolCatalogCache,
  type McpToolCatalogLookupResult,
  type McpToolCatalogPublication,
  type McpToolCatalogScope,
  type McpToolCatalogStats,
  type ResolvedBinaryEntryFingerprint,
  type StdioBinaryFingerprint,
} from "./tool-catalog-cache.js";

// Row #3322 shared watch & live-catalog primitives re-exported here so @orvlet/bootstrap can
// import them cleanly without modifying package.json export maps outside our exclusive file scope.
export {
  DEFAULT_MAX_WATCHERS,
  WATCH_BIND_TIMEOUT_MS,
  WATCHED_SOURCE_DEBOUNCE_MS,
  createRefcountedRegistry,
  createWatchedEntry,
  type AnchorStats,
  type AnchorWatchFactory,
  type AnchorWatcherHandle,
  type RefcountedRegistry,
  type WatchedEntry,
  type WatchedEntryOptions,
  type WatchedLoad,
  type WatchedSourceHealth,
} from "../watch/index.js";
export {
  SkillNotFoundError,
  createLiveCatalogSkillPort,
  createLiveSkillCatalogRegistry,
  createLiveSkillCatalogSource,
  type LiveCatalogSkillPort,
  type LiveSkillCatalogRegistry,
  type LiveSkillCatalogSource,
  type LiveSkillCatalogSourceOptions,
} from "../skills/live-catalog.js";
