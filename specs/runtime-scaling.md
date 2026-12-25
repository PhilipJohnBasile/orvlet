# Local Host and Transport Runtime Scaling (row 3302)

Local Host and HTTP/WebSocket transport scaling improvements that keep long-running workbenches
responsive under concurrent tasks, reverse proxies, and late-arriving CLI environments without
adding hidden retries, background telemetry, or secondary state owners.

## 1. WebSocket reverse-proxy heartbeats (`nodeWebSocketUpgrade.ts`)

- Accepted WebSocket connections on the Node HTTP/WebSocket upgrade bridge install a 20-second
  heartbeat (`DEFAULT_WS_HEARTBEAT_INTERVAL_MS = 20_000`) sending protocol `ping` frames whenever
  `ws.readyState === ws.OPEN`, preventing 60-second reverse-proxy idle timeouts (`nginx`, AWS ALB,
  Cloudflare) from closing quiet connections.
- The interval timer is `.unref()`'d so it never prevents clean process exit and is cleared
  immediately on socket `close` or `error`. Callers may pass `heartbeatIntervalMs: 0` to disable
  in specific tests or a custom interval for deterministic verification.

## 2. Asynchronous post-turn checkpoint capture (`asyncTurnCheckpoint.ts`)

- A completed turn settles its canonical durable state before asynchronous post-turn checkpoint
  or shell-change capture runs on a per-task serialized lane keyed by
  `workspaceIdentity?.trim() || workspacePath` and `sessionId`.
- Each queued capture carries a monotonic task generation and an `AbortSignal`. Starting a new
  turn or disposing the lane aborts stale pending captures and prevents late completions from
  overwriting newer turn receipts.
- The Core runtime in the owning agent process schedules its shell receipt after the successful
  `TurnComplete` append. It uses the same pure checkpoint coordinator as the Local Host. The initial
  model event carries the file-tool totals. A later `TurnFileChangesCaptured` fact supplies the
  shell-inclusive totals to that turn's header, file query and cold history. It must never replay
  model usage, cost, acknowledgements or terminal events.
- Freeze the worktree port, start tree, recorded paths and task scope for the completed turn.
  Supersede pending work before starting another turn (including an external-agent turn) or
  rewinding the workspace or conversation. A stale Git read cannot publish a result
  after a newer turn or rewind, and a closed runtime cannot rebind its work to a new owner. A persistence
  write already submitted at shutdown is scoped to the original session, turn and user message.
  It can complete for that turn only. On failure or supersession the recorded file-tool changes
  remain available. An unfinished shell-only diff may be absent. Do not use the next turn’s start
  tree as the prior turn’s end, as an intervening external edit could be wrongly attributed.
  Preserve the prior synchronous receipt format when reading existing history.
- A saved receipt and its live delivery have separate lifetimes. Recheck the capture's generation,
  session, branch, workspace and owner immediately before each event sink receives the receipt.
  If shutdown, a new turn or a rewind occurs during an event-store append or a preceding sink, stop delivery
  to the remaining sinks. Keep the original completed turn's durable receipt for a later valid replay.
  Other session events retain their existing delivery rules.
- Restore each deferred receipt only against its active session and the user message for its turn.
  The completed assistant's stable message segment identifies the current user input, including
  a drained guide or an inherited input recorded before this turn. When that segment is absent,
  require the completed assistant's parent message when a completed assistant identifies the turn,
  falling back to a matching user turn anchor only when no completed assistant identifies the turn's
  parent. Leave legacy shell summaries on `ModelComplete` readable.
- A restored tracked receipt's captured folder (`resolve(shell.root, shell.scope)`) must equal or
  stay lexically inside the re-opened working directory so receipts captured after `/cd` remain
  restorable after resume resets the working directory. A restored shell item's display path must
  match its Git tree path in that captured folder, accepting either the canonical spelling or the
  corresponding path through the opened working directory (including a symlinked workspace), checked
  lexically so deleted files still appear. Summary `additions` and `deletions` must equal the sums
  over `items`, and an `"unavailable"` shell summary must carry a string `reason`. Reject a
  mismatched receipt without discarding other valid turns.
- When a file-changes query specifies message IDs, a `TurnFileChangesCaptured` receipt carrying a
  string `messageId` matches only when that `messageId` is among the queried message IDs, keeping
  drained-steering turn attribution consistent between live queries and cold hydration.

## 3. Idle provider session eviction (`providerSessionEviction.ts`)

- External and native provider sessions track last activity time, active-turn leases, monotonic
  generation counters, and whether the provider supports native session resume.
- Sessions with native resume become eligible for idle eviction after 2 minutes (`120_000 ms`);
  sessions without native resume remain warm for 30 minutes (`1_800_000 ms`).
- Eviction never stops a session holding an active turn lease, checks generation identity before
  teardown, and runs idempotently.

## 4. Live provider `PATH` watcher (`providerHostPathWatcher.ts`)

- Watches normalized `PATH` directories (bounded directory count, debounced filesystem events)
  and explicit host `PATH` updates (`updatePath(nextPath)`) so late-arriving shell `PATH`
  environments or newly installed external-agent binaries trigger a bounded missing-provider
  refresh callback without requiring an app restart.
- Performs no network calls and releases all `fs.watch` handles on `dispose()`.

## 5. Out-of-process Linux `ProcessLauncher` (`linuxProcessLauncher.ts`)

- On Linux (or when `forceWorker: true` is requested for cross-platform CPU tests), commands can
  be spawned through a small long-lived Node helper process over IPC so short-lived subprocesses
  do not `fork()` a large Local Host heap and block the event loop during page-table copy.
- Enforces spawn-reply timeouts, cleans up helper state on crash/exit, falls back transparently
  to direct `child_process.spawn` on macOS or if the helper cannot start, and uses array args
  exclusively (no shell).

## 6. Scoped read-only Git subprocess cache (`gitSubprocessCache.ts`, `gitService.ts`)

- Bounded LRU+TTL cache (`defaultTtlMs = 5_000`, `maxEntries = 256`) for repeated read-only Git
  base-branch and status probes, keyed strictly by `workspaceIdentity?.trim() || workspacePath`,
  repository root, and operation key.
- `createGitService` wires `GitSubprocessCache` (accepting an optional shared `subprocessCache`
  from `LocalHostRuntimeScalingController` or creating a dedicated bounded instance) across
  read-only status (`getRepositorySummary`, `getChanges`) and base-branch (`getBranchComparison`,
  `getBaseSyncState`) queries, while `refresh` invalidates stale entries for the target scope and
  populates the fresh status and optional branch-comparison snapshots.
- Entries expire after their bounded TTL, invalidate immediately when `.git` metadata stamps
  (`HEAD`, `index`, `logs/HEAD`, `packed-refs`, or active operation markers) change or disappear,
  and invalidate immediately in `finally` across all mutating `IGitService` operations (branch
  checkout/switch/create, stage/unstage/discard/clean, hunk apply/undo, conflict resolution,
  commit/split/cherry-pick/undo, merge/rebase/restack/base-sync, stash mutations, tag and reflog
  mutations, submodule/LFS actions, fetch/pull/push, repository initialization/publish, and all
  worktree lifecycle operations).
- Two remote identities sharing an identical filesystem path string never share cache entries or
  cross-invalidate each other; `disposeAll()` clears the cache.

## 7. Unified Local Host runtime scaling controller & boot/shutdown wiring (`runtimeScalingController.ts`, `hostRuntimeScaling.ts`, `node.ts`, `host/index.ts`)

- `LocalHostRuntimeScalingController` (exported with `createLocalHostRuntimeScalingController` and
  `AsyncTurnCheckpointCoordinator` from `@orvlet/services/runtime-scaling` and `@orvlet/services/node`)
  is the single lifecycle owner coordinating `AsyncTurnCheckpointCoordinator`,
  `ProviderSessionEvictionManager`, `ProviderHostPathWatcher`, `GitSubprocessCache`, and optional
  `LinuxProcessLauncher`.
- `LocalHostRuntimeScalingController` owns only runtime-scaling timers, watchers, caches, and
  capture lanes; task, session, and Git truth remain with their canonical owners.
- Constructing the controller opens zero OS handles or timers. `start()` is idempotent and arms
  live `PATH` directory watchers and any configured idle-session sweeps. Desktop and
  standalone Hosts leave the empty sweep off because active adapters and sessions own
  their deadlines. Explicit controller sweeps remain available to embedders. `dispose()` is
  idempotent, aborts in-flight post-turn checkpoint `AbortSignal`s, stops periodic eviction sweeps,
  closes all `FSWatcher` handles and debounce timers, clears `GitSubprocessCache`, and tears down
  any helper process with zero leaked timers or handles.
- `packages/desktop/src/host/hostRuntimeScaling.ts` (`createHostRuntimeScalingAdapter` /
  `HostRuntimeScalingAdapter`) owns the Local Host boot and shutdown lifecycle for
  `LocalHostRuntimeScalingController`:
  - The adapter looks up the current catalog through the `@orvlet/services/external-agents` service
    descriptor on each PATH refresh, so replacing the service collection also replaces its target.
  - `boot()` idempotently starts the controller and synchronizes any host `runtimeProcessEnvPatch.PATH`
    or `process.env.PATH` into `controller.updateHostPath(...)`.
  - `packages/desktop/src/host/index.ts` boots `HostRuntimeScalingAdapter` during `init-local`
    service initialization (disposing any prior adapter instance first), passes its controller into
    `createLocalServices({ runtimeScalingController })`, and disposes the adapter during both async
    (`disposeHostResources`) and best-effort (`disposeHostResourcesBestEffort`) Host shutdown phases.
- `createLocalServices` (`packages/services/src/node.ts`) accepts an optional
  `runtimeScalingController` (or creates and starts a `ServiceCollection`-scoped
  `LocalHostRuntimeScalingController` when not supplied), passes `controller.gitCache`
  (`subprocessCache`) into `createGitService`, exposes `getLocalHostRuntimeScalingController(services)`,
  and disposes the controller plus all service-owned background sweep timers in both
  `disposeServiceResources` and `disposeServiceResourcesAndWait` so zero timers or filesystem
  watchers can leak across service start/stop cycles.

## 8. Cancelled-run and large-history task FTS search latency (`tasksDatabase/`)

- Interrupted and cancelled turns (`status: "stopped"`) flush immediately through `TaskIndexRepo`'s
  `SqliteWriteBatcher` (`shouldFlushMetaImmediately`), preserving partial user/assistant transcript
  text and completed tool output in `searchable_text` (capped at `200,000` characters) and updating
  `tasks_search_fts` atomically in the same transaction while retaining terminal `"stopped"` status
  against late snapshots.
- Keyword `SearchSessions` and command-palette `#` (`queryTaskList`) queries execute through the
  `tasks_search_fts` FTS5 inverted index joined to `tasks` by `INTEGER PRIMARY KEY (rowid)`, plus
  branch-name union matching over `json_extract(meta_json, '$.gitBranch')`.
- Migration `0029_task_search_cancelled_fts_latency` adds partial expression indexes
  (`idx_tasks_provider_branch_search` and `idx_tasks_palette_branch_search`) covering workspace,
  filter columns, sort order, and normalized `$.gitBranch` so branch-union queries never scan main
  `tasks` B-tree overflow pages across large 200 KB transcripts, and configures `tasks_search_fts`
  with incremental segment merging (`automerge = 8`, `crisismerge = 64`) so burst streaming and
  immediate cancelled-run flushes keep search latency low without blocking crisis-merge stalls.

## Verification boundary (CPU-only)

- `packages/services/test/runtimeScaling.row3302.test.ts` and
  `packages/server/test/nodeWebSocketHeartbeat.row3302.test.ts` exercise live loopback WebSocket
  heartbeats, serialized async post-turn checkpoint settlement & stale-generation cancellation,
  2-minute vs 30-minute idle eviction with active-turn protection, live `PATH` change & binary
  creation refresh, out-of-process worker spawning + timeout/fallback, and scoped Git subprocess
  cache hit/TTL/invalidation/identity isolation.
- `packages/services/test/runtimeScalingIntegration.row3302.test.ts` verifies `createGitService`
  cached status/base-branch hits and immediate invalidation across real temporary Git repository
  mutations, `LocalHostRuntimeScalingController` start/eviction/checkpoint/PATH-refresh/dispose
  lifecycle with zero leaked handles, and cancelled-run FTS5 query plans (`EXPLAIN QUERY PLAN`
  without full table scans) and deterministic search latency across hundreds of multi-turn tasks.
- `packages/desktop/test/hostRuntimeScalingBoot.row3302.test.ts` verifies `HostRuntimeScalingAdapter`
  boot/start/PATH-sync/idempotent-dispose semantics, `gitCache` wiring into `createGitService`, and
  full `createLocalServices` + `disposeServiceResourcesAndWait` lifecycle teardown with zero leaked
  timers, `FSWatcher` handles, or helper child processes.
- Production Linux heap-fork latency benchmarks under multi-gigabyte RSS and real reverse-proxy
  network hops remain separate runtime qualification gates.
