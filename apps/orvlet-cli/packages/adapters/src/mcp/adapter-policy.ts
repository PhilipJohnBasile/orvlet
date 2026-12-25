

export const DEFAULT_MCP_TIMEOUT_MS = 30_000;
/** specs/resident-memory.md: a deferred server started by a first call is released after this idle time. */
export const MCP_DEFERRED_IDLE_RELEASE_MS = 5 * 60_000;
// Liveness detection only allows a short time: it blocks the setup page upgrade synchronization path; a timeout is fatal and triggers reconnection.
export const MCP_PING_TIMEOUT_MS = 5_000;
export const MAX_MCP_VERSION_PROBE_TIMEOUT_MS = 5_000;
export const MCP_STDIO_STDERR_LOG_MAX_CHARS = 4_000;
/**
 * Maximum number of remaining span → request id entries. Normally, each entry is removed at the end of its tool call;
 * only unrecognized ones remain (such as requests during the connection period). A few dozen is sufficient, purely to prevent unbounded growth in long sessions.
 */
export const MAX_TRACKED_SERVER_REQUEST_IDS = 64;
/** specs/mcp-list-caching.md: without a server `ttlMs` hint nothing is served from cache. */
export const MCP_DEFAULT_CACHE_TTL_MS = 0;
/** specs/mcp-list-caching.md: most `resources/read` bodies one connection keeps. */
export const MCP_RESPONSE_CACHE_MAX_ENTRIES = 128;
/** specs/mcp-tasks-extension.md: bounds of the `tasks/get` poll interval and of a cancel request. */
export const MCP_TASK_MIN_POLL_MS = 250;
export const MCP_TASK_MAX_POLL_MS = 30_000;
export const MCP_TASK_DEFAULT_POLL_MS = 1_000;
export const MCP_TASK_CANCEL_TIMEOUT_MS = 5_000;
export const MCP_TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const MCP_TASK_RESULT_META_KEY = "com.orvlet/mcp-task";
/** specs/mcp-multi-round-trip.md: most input_required rounds one tool call may take. */
export const MCP_MRTR_MAX_ROUNDS = 5;
