# Durable server workflows

Each Local Host owns one workflow store and serializes commands for its workspaces. The authenticated caller supplies workspaceIdentity?.trim() || workspacePath as the workspace key. CLI and MCP adapters receive an owner-bound engine and workspace. Remote identities sharing a path remain isolated.

Definitions are immutable per version. A start key identifies a single run across versions of the same workflow. Schedule ticks use UTC time slots, and external events require stable delivery IDs. Webhook activation requires owner approval and enforces a persisted per-minute admission limit. Workflow registration and trigger admission never authorize tool actions. Every external side effect requires its ordinary per-action approval. The engine performs no network retries or telemetry.

Atomic owner-only snapshots contain definitions, runs, signal receipts and namespace-scoped KV entries. A failed write rejects the command. Reload validates the snapshot before admitting work. An explicit owner tick resumes due sleepers. Channel delivery is FIFO, bounded, deduplicated and expires after seven days. A pending question identifies the exact answerable wait. Resume cannot bypass a pending wait. The first snapshot format is version 1 and unknown versions fail closed.

## Workflow workbench

The workbench receives a current Local Host projection scoped to `workspaceIdentity?.trim() || workspacePath`. It shows immutable definition versions and their interval, daily UTC, webhook, issue and pull request trigger configuration. The highest version admits new deliveries. Webhook activation belongs to the exact version and is displayed from the owner's activation receipts. Schedule and event labels describe admission rules rather than scheduler or delivery health.

Selecting a run keeps its live state and step timeline alongside its subagent transcript and linked pull requests on wide layouts. Narrow layouts stack the same panes. The owner supplies step, transcript and pull request detail associated with the exact workspace and run. When detail is absent, the durable run state still shows the current state, UTC sleep deadline, signal channel or pending question. The workspace KV inspector groups entries by namespace across runs. The workbench filters every projection by the exact workspace key and disregards detail for unrelated runs.

The owner projection also shows pending signal receipts with their expiration times. Signal submission carries the workspace key, channel, deduplication key and JSON payload. Answer submission carries the workspace key, run ID, exact pending question ID and JSON answer. The host binds these callbacks to ordinary owner commands and supplies the next snapshot after admission. The UI holds selection and form input, and leaves accepted state, delivery order and stale question rejection to the Local Host. Tool approvals remain with the action that requests them.

## Authoring evaluations

Static checks report missing start keys, nondeterministic trigger rules, unbounded webhook fanout, unsafe replay and missing per-action approvals. CPU evaluations exercise the real engine with a caller-controlled clock and isolated temporary snapshot files. Replay compares observations from uninterrupted and reloaded instances using the same command sequence and logical time. Generated IDs are treated as opaque and are checked for stability across replay of the same persisted operation.

Fixtures cover manual and delivery idempotency across definition versions, persisted webhook admission limits, seven-day FIFO signal buffering and expiry, replay of durable waits, exact workspace isolation and preservation of owner activation and per-action approval requirements. An activated webhook counts unique deliveries in the current UTC minute. Retries of admitted deliveries return the original run, and a clock rollback cannot reopen a previous minute for new deliveries. These evaluations require no external provider or tool execution.

## MCP catalog

An MCP server exposes the nine `workflow_*` tools only when supplied an authenticated, workspace-bound workflow engine by its host. The generic bridge-only connection has no workflow owner binding. Tool arguments cannot choose a store or workspace. The normal catalog allowlist applies to listing, discovery and invocation. Progressive listing starts with the compact core catalog and discovers workflow tools under the `workflows` category. The existing CLI command schemas validate the arguments and the bound engine performs the same durable transitions. Workflow commands and MCP discovery confer no tool approval.

## Saved Workflows mount and host clock

Saved Workflows mounts the workbench in a collapsible **Live runs** panel when its caller
supplies a current owner projection and command callbacks. The section's active workspace
path and trimmed identity are authoritative; the projection cannot override them. A workspace
change remounts the panel and clears selection/form state. Saved workflow authoring and detail
navigation remain available independently. The UI imports no engine or repository and never
creates accepted workflow state or polls the store itself. Absence of an owner binding does
not fabricate an empty live projection.

`ServerWorkflowTriggerHost` is a standalone Local Host adapter bound to one existing engine
and the exact `workspaceIdentity?.trim() || workspacePath`. A mismatched engine is refused.
`start()` is idempotent and requests an immediate tick, followed by one disposable timeout
(default 1 second, configurable from 10 ms to 60 seconds). `tickNow()` coalesces overlapping
requests. Each tick wakes expired durable sleepers and dispatches interval and daily UTC
routes from the latest definition version in this workspace. The engine owns clock slots,
idempotency, persistence and admission; the adapter owns only its timer and in-flight tick.
Ticks admit the current slot, without replaying missed schedule slots or delivering external
events. Scheduled failures are reported locally and leave the durable engine authoritative.
`dispose()` cancels the timer, prevents subsequent admissions, waits for an in-flight command,
and cannot be restarted. Construction alone creates no timers. Host composition starts and
disposes this adapter with its workspace lease; this module does not change Main ownership.

`runWorkflowCliCommand` accepts light-command argument/output fields plus an explicitly bound
engine. Its argv begins with the workflow subcommand, matching `runWorkflowCommand`. It writes
one JSON result (null for commands without a value), returns 0 on success and returns 1 with
an error on invalid input or failed owner admission. It neither chooses storage nor infers
remote identity from cwd. Top-level dispatch must supply the same owner-bound engine; this
adapter alone does not qualify CLI dispatch or desktop startup wiring.

## Local Host service and desktop commands

The window's Local Host binds an engine to each online controller source after its first
successful task-index projection. Only the interactive desktop attachment to the Local Host
receives the server workflow channel. A request carries an explicit source `kind` (`"local"`
or `"remote"`) and exact workspace path: a `"local"` scope may include an optional trimmed
non-remote `workspaceIdentity` (rejecting remote workspace identities and `remoteSessionId`),
while a `"remote"` scope requires both the trimmed `workspaceIdentity` and current
`remoteSessionId`. An identity is never inferred from a path, and local and remote leases
cannot cross or evict each other. An offline, replaced or removed source loses its clock and
command authority. Reopening the same identity recovers its durable state. The workflow
setting gates reads, command admission, trigger clock creation and scheduled work: when
disabled, source reconciliation stops any active clock without creating a timer or reading
the store; changes to `dynamicWorkflowsEnabled` (and successful reads whose clock state
diverges) reconcile active leases, and a running clock stops itself if the setting disables.
Startup reads existing state only when enabled, without creating a snapshot, running tools
or opening a listener.

The owner serializes typed commands and stores the version 1 snapshot under the private
Orvlet data root. Window Hosts share the file lock across read, validation, transition
and atomic replacement. Unchanged commands skip the replacement. A successful mutation
invalidates the workspace projection. Reload and explicit refresh read the latest owner
snapshot. Changing workspace, remote session or selected run discards pending UI inspection
results and forms; a superseded or mismatched `inspectSubagent` resolution cannot overwrite
or blank another run's detail pane. A failed command, stale answer or rejected projection
cannot become accepted UI state.

The workbench registers immutable trigger definitions and supports keyed starts, timed
sleeps, waits, questions, answers, cancellation, completion and namespace-scoped values.
A desktop delivery names an exact definition version, event kind and stable delivery ID.
Only an explicit owner action can activate a webhook on that version. Managed webhook
policy, including an active restricted profile, applies both to activation and delivery.
Issue and pull request event names must
match the registered route. The command admits an event supplied by the owner and makes
no claim about an outside sender. It never borrows another automation's credentials.
The existing scheduler owns HTTP intake. Registering or starting a run grants no permission
to launch an agent, execute a script or approve a tool.

For example, reading a local projection uses `read({kind: "local", workspacePath: "/project"})`.
A manual start uses `execute({scope: {kind: "local", workspacePath: "/project"}, command:
{kind: "start", workflow: "checks", startKey: "review-17"}})`. The same key on the next
definition version still resolves to the original run. The workbench displays the owner's
run IDs and state. A user can request a related subagent by its exact task ID for the
selected run. The Host checks the workspace, run and non-self child task metadata before
reading a bounded task snapshot on demand, re-validates `snapshot.meta`, and projects visible
assistant text and matching canonical pull request links from the re-validated
`snapshot.meta` rather than pre-snapshot metadata. It does not persist task text in the
workflow store or guess associations from titles, names or shared filesystem paths.

## External HTTP, CLI, and MCP control transports

External callers control one owner-bound `ServerWorkflowEngine` through three authenticated
transports without ever choosing a store path or overriding the workspace key:

1. **Loopback HTTP (`orvlet serve`, `/v1/workflows/*`):** When `orvlet serve` is given (or
   instantiates for its primary workspace) an owner-bound `ServerWorkflowEngine`, `ServeApi`
   and `createServeHttpServer` expose the nine durable workflow control operations behind the
   existing loopback-only `Host`/`Origin` check, `Authorization: Bearer <token>` authentication,
   and linked-user workspace/feature policy:
   - Reads (`view` role, `runs.view`): `GET /v1/workflows/runs` (`workflows.list`),
     `GET /v1/workflows/runs/{id}` (`workflows.show`), `GET /v1/workflows/questions`
     (`workflows.questions`), `GET /v1/workflows/hooks` (`workflows.hooks`),
     `GET /v1/workflows/kv/{namespace}` (`workflows.kv.list`), and
     `GET /v1/workflows/kv/{namespace}/{name}` (`workflows.kv.get`).
   - Mutations (`start` role, `runs.start` for start / `runs.control` for state mutations):
     `POST /v1/workflows/runs` (`workflows.start`), `POST /v1/workflows/runs/{id}/resume`
     (`workflows.resume`), `POST /v1/workflows/runs/{id}/cancel` (`workflows.cancel`),
     `POST /v1/workflows/signals` (`workflows.signal`),
     `POST /v1/workflows/runs/{id}/questions/{questionId}/answer` (`workflows.questions.answer`),
     `PUT /v1/workflows/kv/{namespace}/{name}` (`workflows.kv.set`), and
     `DELETE /v1/workflows/kv/{namespace}/{name}` (`workflows.kv.delete`).
   - Missing runs return `404` (`not_found`), invalid arguments return `400` (`invalid_params`),
     invalid workflow state transitions or stale questions return `409` (`conflict`), and
     unauthenticated or insufficient-role calls return `401` / `403`.
2. **CLI (`orvlet workflow <command> [JSON]`):** Dispatched as a light command
   (`isLightCommandInvocation` + `runLightCommand`). When invoked with an explicitly injected
   owner-bound engine (`runWorkflowCliCommand`), it executes directly against that owner. When
   invoked from the top-level CLI (`orvlet workflow <command> [JSON] [--url <loopback-url>]
   [--token-file <path>]`), it authenticates against the running loopback `orvlet serve` HTTP
   workflow endpoints (refusing non-loopback URLs) using `ORVLET_SERVE_TOKEN`, `--token-file`,
   or `owner.token`, printing one JSON line on success (exit `0`) and an error on failure (exit
   `1` or `2` for usage). It never opens a local workflow store directly or infers a remote
   workspace identity from `cwd`.
3. **MCP (`orvlet mcp serve`):** `runMcpServeCommand` forwards an host-supplied authenticated
   `workflowEngine` into `createOrvletMcpServer`, serving the nine `workflow_*` tools over
   MCP JSON-RPC (`StdioServerTransport` or in-memory transport) under the normal allowlist and
   progressive `tool_search` category `workflows`. A generic bridge-only `orvlet mcp serve`
   invocation receives no `workflowEngine` and exposes zero `workflow_*` tools.
