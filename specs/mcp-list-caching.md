# MCP list caching, routing headers, transport recovery, and async catalog (rows 1984, 3322)

Orvlet's MCP client (`@modelcontextprotocol/client`, owned by `apps/orvlet-cli/packages/adapters`,
`src/mcp/adapter-connection.ts`) honours the cache hints a server puts on its list results and sends
the standard routing headers on Streamable HTTP, so a server is not asked for the same list twice.

Row #3322 extends this boundary with:
1. A bounded depth-0 `WatchedSource` primitive (`adapters/src/watch/watched-source.ts`) shared by
   dynamic MCP configuration reload and the live skill catalog.
2. Streamable HTTP transport recovery, 3-strike network failure detection, bounded `builtin` stdio
   restarts, and tool-catalog retention on `oauth_authorization_failed` (`transport-errors.ts`,
   `adapter-connection.ts`, `adapter-tools.ts`, `pool.ts`).
3. A process-level cross-session stdio tool-catalog cache (`tool-catalog-cache.ts`) keyed by a
   SHA-256 fingerprint covering command, args, cwd, sanitized environment, per-server sandbox
   configuration, and executable/script `mtimeMs` + `size`.
4. Non-blocking background MCP startup, a 10-second shared per-reply late-binding wait, the
   `WaitForMcpServers` tool handler, and `WatchedSource`-driven dynamic MCP configuration reload
   preserving `project-mcp-gate.ts` folder trust and per-declaration approval.

## Product rules (row 1984: per-connection list cache and routing headers)

- **Hints.** `tools/list`, `prompts/list`, `resources/list`, `resources/templates/list` and
  `resources/read` results may carry `ttlMs` (integer milliseconds) and `cacheScope`
  (`"public"` or `"private"`). While an entry is fresh (`now < stored time + ttlMs`) a repeat call
  is answered from the connection's cache with no request to the server.
- **No hint, no caching.** A missing, non-numeric or negative `ttlMs`, or `ttlMs: 0`, means the
  entry is immediately stale: every call asks the server, exactly as before this row. The default
  TTL is fixed at 0 (`MCP_DEFAULT_CACHE_TTL_MS`). An unknown or missing `cacheScope` is treated as
  `"private"`. A server cannot pin an entry for more than 24 hours.
- **Scope.** The cache belongs to one connection (one server of one workspace pool lease). It is
  never shared between servers, workspaces or sessions, so `"public"` gives no wider reuse than
  `"private"` inside Orvlet. Nothing is written to disk.
- **Bound.** The store holds at most `MCP_RESPONSE_CACHE_MAX_ENTRIES` (128) `resources/read`
  bodies; the oldest is dropped first. The four list entries are one per kind.
- **Invalidation.** `notifications/tools/list_changed`, `prompts/list_changed` and
  `resources/list_changed` drop the matching entry, so the next call refetches even if the TTL has
  not elapsed. A reconnect (new transport, restart, reload) builds a new client with an empty
  cache, so nothing survives it. Disconnect discards the cache with the client.
- **Headers.** On Streamable HTTP, requests made under the modern protocol revision carry
  `Mcp-Method` (the JSON-RPC method) and, for `tools/call`, `prompts/get` and `resources/read`,
  `Mcp-Name` (tool, prompt or URI). Legacy-era and SSE connections send neither. User-configured
  headers cannot replace them.

State ownership: the response cache lives inside each connection's `Client`; the adapter only
configures its bound and default TTL. The adapter's tool snapshot (`McpAdapterRecord.tools`) is
filled at connect time and refreshed single-flight on `notifications/tools/list_changed`.

## Bounded depth-0 `WatchedSource` primitive (row 3322)

- **Ownership.** `apps/orvlet-cli/packages/adapters/src/watch/watched-source.ts` owns all depth-0
  directory watching, trailing debounce coalescing (`WATCHED_SOURCE_DEBOUNCE_MS = 300`), serial
  drain execution, refcounted entry sharing (`createRefcountedRegistry`), and deterministic
  teardown (`close()`). Callers supply only a full-read `load()` function whose `commit()` is
  invoked only when that load becomes the adopted snapshot.
- **Depth-0 & O(1) commit points.** Anchors are the nearest existing directory within declared
  `bounds` (never climbing above bounds to watch `$HOME` or `/`). Watchers are depth-0 (`recursive:
  false`). Cached and official plugin directories are never watched; only commit points
  (`installed_plugins.json`, `bundled-marketplace.json`, user/project config files, folder trust
  and project MCP approval files, and inline plugin manifests) enter the watch set, keeping OS
  watcher count O(1) independent of installed plugin count.
- **1-second bind-timeout circuit breaker.** Every `bind()` pass shares a single deadline
  (`WATCH_BIND_TIMEOUT_MS = 1000`). Each anchor is `stat`-ed at most once per pass. An anchor whose
  `stat` or watcher readiness exceeds the deadline is tripped into `abandoned` and logs one warning
  without stalling session startup. Already-watched anchors reached after deadline expiry stay
  active and are not tripped. `flush()` always performs a full disk read regardless of tripped
  watchers.
- **2-error per-inode cutoff.** A watcher that errors twice for the same `(anchor, dev:ino +
  covered targets)` identity is moved to `abandoned` without busy-looping. Error history clears
  only when a relevant file event arrives after the watcher has survived a committed drain
  (`stable === true`). Directory recreation (new inode), target list changes, or entry rebuild
  resets the circuit and retries cleanly.
- **Bounded watcher ceiling and local health snapshot.** Each entry enforces an explicit
  `maxWatchers` ceiling (default 64) so pathological configurations degrade gracefully without
  exhausting file descriptors, and exposes `health()` (`active`, `degraded`, `circuitOpen`,
  `watchedCount`, `abandonedCount`, `maxWatchers`, `maxWatchersReached`, `errorCount`,
  `bindTimeoutCount`) for local diagnostics.

## Streamable HTTP recovery, network failure tracking, and tool retention (row 3322)

- **GET stream open errors ignored.** On POST-only stateful Streamable HTTP servers, `SdkHttpError`
  with `SdkErrorCode.ClientHttpFailedToOpenStream` (such as GET 404 or 405) is classified as
  `"stream_open_failed"`, logged at debug level, and never invalidates the live connection.
- **Session expiry and single transparent call retry.** On Streamable HTTP only, a `POST 404` when
  the transport held a `sessionId` at call start, a `POST 400` whose response text matches
  `Server not initialized`, `No valid session ID`, or `Mcp-Session-Id header is required`
  (case-insensitive), `SdkErrorCode.ConnectionClosed`, or JSON-RPC `-32000` with `Connection
  closed` triggers connection invalidation and at most one transparent reconnect + retry within
  `min(MCP_RECONNECT_WAIT_MS, remainingCallBudget)`. Server JSON-RPC errors (such as `-32000 Not
  connected`), HTTP 500, 404 without a `sessionId`, timeouts, SSE, and non-recoverable failures
  are never retried. A released pool lease rejects retries via its lease guard.
  The stdio fallback for a bare local `Error("Not connected")` is limited to stdio. A remote
  JSON-RPC error with that text must leave both the call count and the session unchanged.
- **3-strike consecutive network failure tracker.** `countNetworkFailures` wraps HTTP and SSE
  `fetch` calls and `text/event-stream` response bodies. Three consecutive transport-layer network
  failures (`MCP_TERMINAL_NETWORK_FAILURE_LIMIT = 3`; caller aborts excluded) trigger connection
  invalidation; any HTTP response resets the counter to zero.
- **Bounded background recovery and `builtin` stdio restarts.** Unexpected disconnects on HTTP/SSE
  run up to 5 background recovery attempts (`1s, 2s, 4s, 8s` backoff) while retaining last known
  tools; recovery is strictly non-interactive and stops immediately on an auth trigger with
  `failureKind: "oauth_authorization_failed"`. Unexpected exits on `builtin` stdio servers (such as
  `node_repl` or `source.kind === "builtin"`) automatically restart up to 5 times per 10-minute
  sliding window while retaining tools; after hitting the limit, the server enters `failed`
  (`unexpected_disconnect`) while keeping its tool catalog so the next tool call performs an
  on-demand reconnect.
- **Retained catalog on auth failure.** `oauth_authorization_failed` (including when an interactive
  auth transaction times out, never overwritten by `connection_timeout`) retains the last known
  tool descriptors instead of wiping them, so tool definitions stay intact until the user completes
  authorization in Orvlet MCP settings.
- **Standalone boundaries preserved.** `appleDataOfflineRefusal`, `restrictedProfileMcpRefusal`,
  `project-mcp-gate.ts` folder trust and per-server approval, per-server stdio sandboxing, MCP
  Apps, Elicitation, Tasks extension, Channels, and the tool-definition ledger all remain enforced.
  No vendor/hosted official-auth paths exist.

## Cross-session stdio tool-catalog cache (row 3322)

The desktop protocol process supplies one catalog to its shared connection pool. Session leases
can reuse a matching descriptor while connecting. Only a live connection can admit a tool into
the registry, satisfy a waiter or authorize dispatch.

- **Scope & authority.** `apps/orvlet-cli/packages/adapters/src/mcp/tool-catalog-cache.ts` provides
  an in-memory process-level cache for stdio MCP servers only (never HTTP/SSE, never persisted to
  disk). Cached descriptors are display-only (`cached: true`), non-authoritative for permissions or
  execution, and serve only while a server is `connecting` without a live tool list. Failed,
  disabled, disconnected, untrusted, or connected-empty servers never fall back to the cache.
- **Fingerprint.** Entries are keyed by a SHA-256 digest covering `(serverName, workspaceIdentity
  || workingDirectory, normalized command, args, resolved cwd, sanitized stdio env keys/values,
  per-server sandbox config, tool filters/limits, and async stat mtimeMs + size of the executable
  binary and local script entry when present)`. Updating a local MCP binary/script or changing a
  sandbox rule invalidates the cache immediately without waiting for TTL expiry.
- **Bounds.** Default limits: 32 entries LRU, 30-minute TTL (reads refresh LRU recency without
  extending `publishedAt`), 2 MiB max per entry, 16 MiB max total.
- **Shared connections.** For workspace isolation, a live catalog change updates each active
  lease's matching catalog publication. Releasing the first lease removes its subscription
  without leaving the remaining session with stale tools. Idle connections retain no listeners
  that reference closed sessions.
- **What the user sees.** If a requested stdio server is still connecting after
  `WaitForMcpServers`, show the number of tools in its previous matching catalog beside its
  name, explicitly marked unavailable. Omit this advisory on a cold or invalidated lookup, a
  changed definition, a retained live list, authorization requests and task-disabled servers.
  Only the count comes from the cache. No tool names, schemas or descriptions enter the answer.
  Keep `ready` false until the live connection succeeds. Test the named server's actual wait
  result in cold, warm and script-edited sessions independently of other local diagnostics.
- **Local diagnostics.** When an interactive session first reads a connecting stdio server's
  snapshot with no live tools, the pool records the count of descriptors it actually supplied
  from the cache. Zero records a cold read. Report each server at most once per prepared
  catalog. The local diagnostic carries no server, tool or task identifiers, paths, fingerprints,
  arguments, schema text or credentials. It must never trigger a lookup or grant permission.
  Verify with two separate session leases and delayed handshakes. The second can see the
  descriptor count while the live list remains empty. Changing the script invalidates the
  next lookup, and each new peer must complete its own handshake before its tools are offered.

## Async startup, 10-second shared late-binding wait, `WaitForMcpServers`, and dynamic config reload (row 3322)

- **Non-blocking startup.** For an interactive task on the desktop protocol surface, bootstrap
  sets the internal runtime option `mcp.asyncStartup` on creation and resume. This also applies
  when the session uses file-configured or inherited servers and supplies no explicit servers.
  The option must survive server selection, trust checks and the final runtime config merge.
  Terminal, headless, automation and child runs retain the required/optional startup policy in
  [MCP optional servers](mcp-optional-servers-and-output-limits.md). The surface grants no
  additional permission and cannot enable MCP in a restricted or disabled session.
- Settings uses the Local Host's separate `mcp-status` agent process for `mcp/list`. A slow
  Settings handshake must not hold up chat creation or the first answer in the same workspace.
  Ordinary requests on one stdio transport retain their existing order. Test the two processes
  through the Local Host service and the task's own startup through its protocol connection.
- The task runtime starts connections once. It offers already connected tools immediately, then
  refreshes the tool list as individual servers connect, even while another handshake is pending.
  Neither the first model request nor a plugin mention waits for the whole pool. A pending or
  failed cold server contributes no callable tool. An in-flight request keeps its original tool
  list. Late tools pass the same definition, task, profile and permission checks as initial
  tools. The task connector switch hides an admitted tool from the model, ToolSearch and plugin
  reminders at each step. A server that finishes connecting while switched off for this task
  becomes usable on the next step after re-enabling it, without another handshake. Globally
  disabled and policy-denied tools stay out of the registry. A child borrowing the parent
  task's MCP connections cannot inherit a server the task has switched off. A borrowed port
  checks the current switch again before dispatch, including after a definition refresh.
  A newly connected server triggers resource discovery even when a peer is still starting.
  A resource-only server counts too. Duplicate snapshots do not trigger new scans. Resource
  tools still apply task switches when listing and reading. Startup subscriptions end when the
  runtime shuts down or startup settles. A stale or closing runtime cannot publish late tools.
  If the port or configuration changes, or MCP is switched off while resource discovery is
  pending, the obsolete result cannot register resource tools.
- **10-second shared late-binding wait.** Within one assistant reply, calls targeting a still-
  connecting `mcp__<server>__<tool>` share a single 10-second (`MCP_LATE_BIND_WAIT_MS`) budget
  when the server is in its initial connection (no retained tools, not waiting on interactive
  OAuth). Exhausting the 10-second wait records that connection generation so further calls do not
  stall again. Recovering servers with retained tools skip this initial-connect wait.
- **`WaitForMcpServers` tool.** Read-only, non-concurrent, no-approval tool (`wait-for-mcp-servers.ts`)
  that waits up to 5 seconds for pending servers (by exact configured or sanitized model-visible
  name, or all pending when omitted) and reports grouped status lines (`Connected`, `Failed to
  connect`, `Still connecting`, `Needs authentication`, `Disabled`, `Unknown`) with `ready:
  true|false`.
- **Dynamic MCP configuration reload.** `apps/orvlet-cli/packages/bootstrap/src/app/dynamic-mcp-config.ts`
  watches config, plugin commit points, folder trust, and project MCP approval files via
  `WatchedSource`, re-evaluates `evaluateProjectMcpGate` and retired-CUA omission on every reload,
  and publishes only when the effective MCP snapshot changes.
  Each interactive desktop app owns its subscription and closes it on shutdown or failed setup.
  Reload applies the same effective server selection, managed policy and extension restrictions
  as startup. A removed, disabled or replaced definition loses its registration before the next
  connection can publish. Stale startup and wait results cannot restore that definition.
- Tool search and `WaitForMcpServers` can coexist when policy admits both. Calls in the same
  assistant reply share a single deadline. Late discovery keeps the current request's offered
  tool names and approval checks intact. A previously unoffered tool can only execute on a
  subsequent request that offers it.

## Acceptance scenarios

1. A fixture server answers `prompts/list` with `ttlMs: 60000`. Two `listPrompts` calls reach the
   server once.
2. The same fixture answers `resources/list` without `ttlMs`. Two `listResources` calls reach the
   server twice.
3. After the fixture sends `notifications/prompts/list_changed`, the next `listPrompts` reaches the
   server again.
4. After disconnect and reconnect, the first `listPrompts` reaches the server again.
5. A modern-revision HTTP fixture records `Mcp-Method: tools/list` on the list request and
   `Mcp-Name` on `tools/call`; a legacy fixture records neither.
6. A stateful Streamable HTTP fixture that returns 405 on GET connects without invalidation, and
   transparently reconnects and retries once on a session-expired POST 404 or POST 400 `No valid
   session ID`.
7. Three consecutive fetch/SSE network errors trigger invalidation while an intervening HTTP
   response resets the strike counter.
8. A `builtin` stdio server automatically restarts up to 5 times in 10 minutes while retaining
   tools, then transitions to `failed` (`unexpected_disconnect`) with its tool catalog retained.
9. A connection failing with `oauth_authorization_failed` retains its last known tool catalog.
10. Modifying a local stdio MCP binary's mtime/size or its `sandbox` config immediately invalidates
    the cross-session stdio tool-catalog cache; LRU and TTL bounds evict old entries.
11. `WatchedSource` trips wedged `stat`/watchers within the bind timeout while keeping healthy
    watchers active, cuts off after 2 errors per inode, enforces `maxWatchers`, and reports accurate
    `health()`.
12. `WaitForMcpServers` reports grouped classifications and `ready: true|false`, and the 10-second
    shared late-binding wait unblocks as soon as a connecting server finishes startup.
13. Hold a desktop stdio server's initialization open. The model answers a first prompt without
    that server's tool. Release one server, keep a peer pending, and exercise the first server's
    tool on a later request. A failed peer does not interrupt the conversation. In the same
    configuration a headless task still waits for a required server.
14. Closing the runtime during startup stops observation. A disabled server, a server removed
    from the session or a definition denied by policy cannot reappear through a late snapshot.
