# SDK host control, results and introspection

Ledger rows 1758, 1763, 1768, 1774, 1778, 1785, 1810, 1824, 1828, 1894, 1902, 1910, 1916 (v537
comparator refresh). They extend the Agent Client Protocol server ([acp.md](acp.md)), `orvlet serve`
([headless-server.md](headless-server.md)), the headless CLI ([headless-cli.md](headless-cli.md)) and
the Node SDK ([sdk-embedding.md](sdk-embedding.md)). Nothing here adds a second agent loop, a hosted
service or a network call: every feature is a request or a field of the local `orvlet acp` /
`orvlet serve` process, and the runtime keeps owning tools, approvals, the command sandbox,
CommandInbox admission and persistence.

All new ACP requests are Orvlet extensions named `_orvlet/...`; new fields of standard messages live
under `_meta.orvlet`. A client that does not know them ignores them: a `session/prompt` without
`_meta.orvlet` gets exactly the result it got before.

## Row 1916: display metadata and outcome classification for tool calls

Every `tool_call` and `tool_call_update` carries `_meta.orvlet.tool`:

- `displayName`: a readable name (`Read file`, `Run command`, `Search files`; an MCP tool
  `mcp__<server>__<tool>` is `<tool> (<server>)`; a subagent tool `Run subagent`; any other tool its
  own name), so a host never parses the wire name.
- `icon`: one of a closed set (`file`, `edit`, `terminal`, `search`, `globe`, `plug`, `agent`,
  `checklist`, `mode`, `tool`), chosen from the tool.
- `outcome` (only on the update that ends the call without a normal result): `denied` (the
  permission was refused by a person, a rule, a hook or the mode), `user_feedback` (a person refused
  and wrote a message for the model), `interrupted` (the host interrupted the turn while the call was
  in flight), `cancelled` (the call was cancelled without an interrupt, for example a timeout or a
  stopped background task). A tool that failed for its own reasons has no outcome; its status is
  `failed`.
- `files`: the files a result returned by reference, `[{ path, role }]` with `role` `changed` (the
  file diffs the tool applied, the files a command changed, and the target of a successful `Write`,
  `Edit`, `MultiEdit` or `NotebookEdit`) or `output` (the saved full output of a long result). Paths
  are absolute. The result text is not parsed.

Every `session/update` of a running turn also carries `_meta.orvlet.turnId`, so a host routes the
events of concurrent turns by id.

The Node SDK exposes `toolDisplayOf(update)`, which returns the validated object (or `undefined`).

## Row 1785: typed terminal and startup failure reasons

A run ends for exactly one reason of a closed set (`TERMINAL_REASONS`, exported by the SDK and by
`@orvlet/core`): `completed`, `interrupted`, `max_turns`, `budget_exhausted`, `api_error`,
`malformed_tool_use`, `structured_output_retries_exhausted`, `setup_failure`.

- A `session/prompt` that sends `_meta.orvlet` (an empty object is enough) gets `_meta.orvlet` in
  its result: `terminalReason`, `turnId`, `usage` (`inputTokens`, `outputTokens`, `totalTokens`,
  `modelRequests`, `toolCalls`, `costUsd` when a model had a price), `timings` (`startedAt`,
  `endedAt`, `durationMs`), `partial`, `costCap`, `structuredOutput`, `messageId` and `text` (the
  final assistant text). A turn that ends in a JSON-RPC error carries `error.data.terminalReason`.
- Mapping of runtime outcomes: normal end `completed`; interrupted by the host `interrupted`; the
  per-run turn cap (row 1894) `max_turns`; the cost or token cap `budget_exhausted`; a model call
  that failed after the adapter's own retries (every model-path error type) `api_error`; a model
  reply with an invalid tool call (empty tool name) `malformed_tool_use`; unreadable configuration,
  session store or missing session `setup_failure`; a final answer that does not match
  `outputSchema` after `outputRetries` repairs `structured_output_retries_exhausted`. The closed
  set has no other failure value, so any other runtime failure is reported as `api_error`.
- **Structured output.** `_meta.orvlet.outputSchema` (a JSON Schema) and `_meta.orvlet.outputRetries`
  (0-5, default 2) on `session/prompt`. When the turn ends normally the final text (a single
  `json` code fence is removed) must be JSON that validates against the schema; otherwise the model
  is asked again in the same conversation, with the validation errors, up to `outputRetries` times.
  The parsed value is returned as `structuredOutput`. `orvlet exec --output-schema` checks the final
  message once (zero repairs), and a mismatch reports `structured_output_retries_exhausted`.
- **Startup failure.** Before `orvlet acp` exits on a known startup failure it writes one JSON line to
  standard error: `{"orvlet":"startup_failure","terminalReason":"setup_failure","code":"<code>",
  "message":"<message>"}`. Codes: `provider_registry`, `invalid_option`, `model_not_configured`,
  `session_store`. The line carries no secret. Standard output stays protocol-only.
- **Shutting down.** After a shutdown request `orvlet acp` finishes the turns it runs (their
  responses are still written), refuses every new request with `-32603` and `data.reason:
  "shutting_down"`, and only then closes the connection. `orvlet serve` does the same: it refuses
  new runs and messages with HTTP 503 and `error.code: "shutting_down"` while the live runs end, and
  only then closes its listeners. This is a rejection, not a terminal reason of any run.
- `orvlet serve` adds `terminalReason` to `turn_end` events and `lastTerminalReason` to run
  summaries. The headless CLI (`orvlet -p`, `orvlet exec`) adds `terminalReason` to its `json` and
  `stream-json` result objects; the exit code is unchanged.

## Row 1894: per-run caps

`session/prompt` accepts `_meta.orvlet.maxTurns` (model requests of the run, 1-10,000),
`maxCostUsd` (a positive number) and `tokenBudget` (input plus output tokens, 1-100,000,000). An
invalid value answers `-32602`.

- `maxTurns`: when the run has made that many model requests and would go on, no further request
  starts; the turn is stopped, the stop reason is `max_turn_requests` and `terminalReason` is
  `max_turns`.
- `maxCostUsd`: counts the priced cost of the run's main-session model requests
  ([model-cost-and-budgets.md](model-cost-and-budgets.md)). It applies only where the serving model
  has a price the user entered; for an unpriced model the cap is not applied and the result says
  `costCap: "unpriced"`. At the cap the turn is stopped with stop reason `max_tokens` and
  `terminalReason` `budget_exhausted`.
- `tokenBudget`: the model is told once, before the first request, how many tokens it may use and to
  pace itself (a system reminder on the prompt), and the turn is stopped with `budget_exhausted` when
  input plus output tokens reach the budget.
- A stopped run keeps everything it did: the transcript, tool results and the files it changed stay;
  the result has `partial: true`. The caps are for one `session/prompt`, are not stored, and a final
  answer is never cut off by a cap (a cap only stops a run that would go on).
- The Node SDK sends them with `prompt(sessionId, input, onUpdate, { caps })`.

## Row 1763: turn handles with stream, steer and interrupt

- `_orvlet/turn/started {sessionId, turnId}` (notification) tells the client the id of the turn the
  agent started; every update of the turn carries it (row 1916).
- `_orvlet/session/steer {sessionId, text, expectedTurnId?}` joins more user input to the running
  turn (the CommandInbox guide path used by external content, but the text is the program's own input
  and is trusted like a prompt). Answer `{delivery: "joined", turnId}`. No running turn answers
  `-32600`; an `expectedTurnId` that is no longer the running turn answers `-32600` with
  `data.reason: "stale_turn"`.
- The Node SDK: `client.startTurn(sessionId, input, options)` returns an `OrvletTurnHandle` at once:
  `turnId` / `started()`, `events()` (only this turn's updates, earlier ones first), `steer(text)`,
  `interrupt()` and `result()` (`text`, `items`, `status` = terminal reason, `stopReason`, `usage`,
  `timings`). One client runs the turns of several sessions at once; updates are routed by session
  and by turn id (a late update of an earlier turn is left out). `client.joinTurn(sessionId)` makes a
  second handle on the turn the session runs now: it receives the items produced so far, then the live
  ones, and the same result. One session runs one turn at a time (`prompt` is `startTurn(...).result()`).

## Row 1768: message lifecycle and reply correlation (`orvlet serve`)

Every message sent to a run reports its state through `message_state` events
(`{messageId, state, turnId?, reason?}`), and each state is one of `queued`, `started`, `completed`,
`cancelled`, `discarded`, `refused`:

- `POST /v1/runs/{id}/messages {text, messageId?, mode?, merge?}` (JSON-RPC `runs.send`). The host's
  `messageId` (1-128 characters of letters, digits, `.`, `:`, `-`, `_`) is unique in the run; a
  duplicate answers 409; a unique id is made when absent. The answer is `{accepted, messageId, state,
  run}`.
- A message is `queued` while another turn runs, `started` when its turn begins, and `completed`
  when the turn ends (or `cancelled` when the turn was interrupted or failed). `refused` is a message
  the run did not take (closed or failed run, queue full, server shutting down; the request answers
  the error and the event carries `reason`). `discarded` is a queued message dropped without being
  run because the run closed or failed. `cancelled` is also a queued message the host cancelled.
- `mode: "steer"` joins the running turn (`_orvlet/session/steer`) and is `started` at once; when no
  turn runs it is queued like any message. `merge: true` lets consecutive queued messages that all
  allow it be answered by one turn (their texts are joined by a blank line); otherwise each message
  has a turn of its own, in order.
- `turn_started {turnId, messageIds}` names the messages a turn answers. The first
  `agent_message_chunk` of a turn carries `answers: [ids]`. `turn_end` carries `answeredMessageIds`,
  `queuedRemaining` (how many messages still wait), `terminalReason`, `usage` and `timings`.
- `DELETE /v1/runs/{id}/messages/{messageId}` (`runs.cancelMessage`) cancels a message that is still
  queued; a started or finished message answers 409, an unknown id 404.
- `POST /v1/runs/{id}/cancel {cancelQueued?}` interrupts the running turn. Queued messages stay
  queued and run next; with `cancelQueued: true` they are cancelled as well.
- Run summaries list `queuedMessageIds`. The SDK: `OrvletServeClient.send(runId, text, grant, {
  messageId, mode, merge })`, `cancelMessage` and `cancel(runId, grant, { cancelQueued })`.

## Row 1824: resumable event stream with approval redelivery (`orvlet serve`)

A client of a running task can drop its connection, or suspend on purpose, and resume later without
ending the task:

- `GET /v1/runs/{id}/events?after=<seq>` (or SSE with `Accept: text/event-stream`) replays every
  event after `seq` and then follows live. The log keeps the newest 5,000 events. When the client
  asks for events that were dropped (`after + 1` is older than the oldest kept), the stream starts
  with a `history_truncated` event `{requestedAfter, firstAvailableSeq, missedEvents}`.
- `reinit=1` re-initializes the stream: after the replay it sends `run_state` (`status`, `sessionId`,
  `queuedMessageIds`, `runningMessageIds`) and every approval that is still pending again as
  `approval_requested` with `redelivered: true`, so an approval that was shown before the connection
  dropped is not lost. These notices carry the newest sequence number, are shown to that reader only
  and are not added to the log. Orvlet's ACP server answers `AskUserQuestion` itself (specs/acp.md,
  "Approvals"), so a run never has a pending question to redeliver.
- The JSON form (`runs.events`) returns `{events, notices}` with the same notices.
- The Node SDK: `OrvletServeClient.stream(runId, {after})` returns an `OrvletServeStream`: iterate it
  with `for await`; `suspend()` closes the connection and keeps the position, `resume()` continues
  after the last sequence number seen with `reinit`, and a connection that drops reconnects the same
  way. The browser dashboard resumes the same way (`after=<last seq>&reinit=1`) and shows a notice
  for `history_truncated`.

## Row 1774: session catalog (no agent process)

`orvlet sessions <list|get|subagents|rename|tag|fork|delete>` reads one JSON request object from
standard input and writes one JSON result to standard output. It opens the user's session database
(the same file the agent uses) and nothing else: no agent runtime, model, provider or ACP connection
starts. A refusal is `{"error":{"code","message"}}` with exit code 2 (`not_found`, `invalid`, `busy`,
`unsupported`). The Node SDK wraps it as `OrvletSessionCatalog`.

- `list {directory?, source?, tag?, includeArchived?, limit?, cursor?}`: a page of stored sessions,
  newest first (`limit` 1-500, default 50, `nextCursor` for the next page). `directory` filters by
  folder; `source` filters by session kind (`interactive`, `fork`, `selection_side_chat`,
  `workflow_parent`, `workflow_child`, `subagent_child`, `nested_workflow_child`; default is the root
  kinds `interactive` and `fork`); `tag` filters by tag. Each item has `sessionId`, `title`,
  `directory`, `source`, `parentSessionId?`, `createdAt`, `updatedAt`, `archived`, `tags`.
- `get {sessionId, includeSystemMessages?}`: the session's metadata and messages (`id`, `role`,
  `createdAt`, `text`, `parts`). Model-only and synthetic messages (reminders, queue notices, subagent
  notices) are left out unless `includeSystemMessages` is true.
- `subagents {sessionId}`: the subagent sessions of a session at any depth, each with its metadata,
  `parentSessionId` and full transcript.
- `rename {sessionId, title}` sets a custom title. `tag {sessionId, tags, mode?}` sets (default), adds
  or removes tags (1-64 characters, at most 32 per session); tags are a session entry of type
  `sdk/session_tags`.
- `fork {sessionId, atMessageId?, title?}` copies the session (through the named message) into a new
  `fork` session of the same folder with new message ids and the source's model choice; the original
  is not touched. Open it with `session/resume`.
- `delete {sessionId}` deletes a session and its subagent transcripts in one transaction. It is
  refused (`busy`) while an agent process has the session open or has opened it and still runs
  (closing the session does not release the process's claim; ending the agent does); nothing is
  removed then. The session's own files (snapshots, caches, model records) go with it. A subagent
  session cannot be deleted on its own.

## Row 1910: introspection

- `initialize` returns `agentInfo.version`; the SDK exposes it as `client.agentVersion` /
  `client.agentInfo`.
- `_orvlet/session/context_usage {sessionId, mode}`: rows with stable ids `messages`,
  `system_prompt`, `system_tools`, `mcp_tools`, `skills`, `memory_files`, `autocompact_buffer`,
  `free` (the same categories and split as the session info pane,
  [session-info-panel.md](session-info-panel.md)), each `{id, label, tokens, percentOfWindow}`, plus
  `usedTokens`, `windowTokens`, `autoCompactThresholdTokens`, `tokensUntilAutoCompact` and `measured`
  (false before the first model request of a session that has no stored report). `summary` (default)
  is the rows only, taken from the last model request's report without counting anything again;
  `full` adds `detail` with the items behind the MCP-tool, deferred-tool and memory-file rows.
- `_orvlet/settings/effective {cwd}`: the settings that are set for that folder after merging the
  system defaults, user and project files, environment and defaults, each with the layers it comes
  from (`system`, `user`, `project`, `env`, `cli`), plus the files read and the diagnostics. It is
  read from the startup configuration owner's redacted provenance report, so secrets are not in it,
  and it starts no session, model or agent runtime beyond the answering `orvlet acp`.
- `_orvlet/session/capabilities {sessionId}`: `commands` (built-in and custom slash commands),
  `subagents` (built-in, user and project agents), `models` (the configured models with the current
  one) and `plugins` with `pluginLoadErrors`.

## Row 1902: isolated SDK configuration

`session/new` accepts `_meta.orvlet.isolation`. Isolation only removes capability; it never grants a
permission, trust or tool.

- `settingSources`: `"user"` and/or `"project"`; an empty list loads neither layer (system defaults,
  environment and explicit options still apply, as in
  [restricted-headless-mode-v153-row1384.md](restricted-headless-mode-v153-row1384.md)). Absent keeps
  today's behavior.
- `tools`: the exact tool names the session offers; every other built-in, MCP and extension tool is
  not offered, except that `Read` brings its companion `ReadToolOutput` (it only returns the saved
  original of a reduced result). `[]` offers none. It narrows the session's main-agent profile as a visibility filter,
  never as an approval list.
- `skills`: `"none"` or a list of skill names for the main session; it narrows folder skills and
  the session's in-code skills alike.
- `mcp: "only-passed"`: only the MCP servers given in `session/new.mcpServers` and Orvlet's own
  built-in servers; configured, plugin and inherited servers are not used.
- A subagent defined in code (`agents[]`, [sdk-inline-skills.md](sdk-inline-skills.md)) keeps its own
  `skills` and may set `skipInstructions: true`, which leaves out the instruction files (`AGENTS.md`
  and the like) for that subagent.
- `_orvlet/session/effective_configuration {sessionId}` reads back what the session has: `isolated`,
  `settingSources`, the registered `tools`, the `skills`, the MCP servers with their status, whether
  only the passed servers are used, and each in-code subagent's `skills` and `skipInstructions`.

## Row 1758: hook callbacks in the embedding program

`session/new`, `session/load` and `session/resume` accept `_meta.orvlet.hooks`, a list of at most
64 declarations `{id, event, matcher?, timeoutMs?, failClosed?}` (`event` is one of `SessionStart`,
`UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PostToolUseFailure`, `Stop`,
`SubagentStop`, `PreCompact`, `SessionEnd`, `Notification`; ids are unique; `timeoutMs` 100 to
600,000), and `_meta.orvlet.hookEvents`.

- The functions stay in the program. For each declaration the agent registers one runtime hook
  (source `sdk.<id>`); when the event happens the agent sends the client the request
  `_orvlet/hook/invoke {sessionId, hookId, event, input}` (`input` is the runtime's hook input: tool
  name, tool input, tool response, and so on) and the client answers `{output}` with ordinary hook
  output, or an error. The answer is validated; an invalid one is a hook failure. A cancelled wait
  (timeout, interrupt, closed session) sends `$/cancel_request` and the SDK aborts the callback's
  signal.
- **What an answer can do.** PreToolUse: `permissionDecision` `allow`, `deny`, `ask` or `defer`, and
  `updatedInput` replaces the execution input. Before asking for permission or running the tool,
  the core executor normalizes the replacement and checks its schema and the tool's input rules,
  including tools with a resolver. An invalid change fails the call and keeps the hook's context.
  A hook's `allow` cannot bypass these checks.
- **Resolved inputs.** The executor keeps the original resolution separate from the hook's copy.
  Read, app controls and account tools recompute paths, project or account details and operation
  permissions from a validated replacement before policy evaluation. If resolving a file URL
  decodes its name, Read also checks the final path, including PDF limits. A hook cannot supply stale
  approval details. For other resolved calls the snapshot stays fixed unless the tool explicitly
  permits edits. CreateWorkflow and AmendWorkflow allow a display name, SaveWorkflow allows
  description and usage guidance, and EvalWorkflowSnippet allows the timeout. Check those fields on
  the original model input so a resolved path plus its script remains legal. The replacement must
  retain nonblank script or code, its exact bytes, source, arguments, target and all other resolved
  facts. Never reload a workflow or repeat its preparation in response to a hook. This changes no
  stored data, SDK wire format or approval ordering.
- **Other events.** A PostToolUse hook can return
  `updatedToolOutput`, which replaces the result of any tool before the model sees it (a string, or JSON
  shown as text; the model is told the result was replaced). UserPromptSubmit, SessionStart,
  PostToolUse, PostToolUseFailure, Stop: `additionalContext`. `decision: "block"` stops a prompt or
  call. Only a hook registered through the SDK can use `updatedToolOutput`; the same field from a
  user, project, plugin or managed hook is dropped and logged.
- **Same trust rules.** SDK hooks are registered after the configured hooks of each event. User,
  project (trusted) and managed hooks run as before, and the merge keeps deny stronger than defer,
  ask and allow, so an SDK `allow` never overrides a user rule's deny. The SDK is the embedding
  program's own code, so it is trusted like its approval handler; it adds hooks, it does not remove or
  reorder the user's.
- A callback that throws, times out or answers invalidly fails open (the action goes on) unless the
  declaration says `failClosed`, which blocks the action like a fail-closed configured hook.
- `hookEvents: true` streams the lifecycle of every hook run of the session, not only the SDK's, as
  `_orvlet/hook/event {sessionId, state, hookEvent, hookRunId, hookSource, toolName?, toolCallId?,
  outcome?, durationMs?, blockReason?, errorMessage?}` with `state` `started`, `progress`, `completed`,
  `failed` or `blocked`.
- The Node SDK: `newSession({ hooks, onHookEvent })` with
  `hooks: { PreToolUse: [{ matcher, timeoutMs, failClosed, callback }], ... }`; callbacks may return
  `hookAnswer.allow/deny/ask/defer/rewriteInput/replaceToolOutput/addContext/block(...)` or a raw hook
  output.

## Row 1828: deferred tool decisions

A PreToolUse hook (SDK, user, project or managed; command hooks answer it in their JSON output) may
answer `permissionDecision: "defer"`.

- Where a person can decide later (`session/new` `_meta.orvlet.deferToolDecisions: true`, set by the
  SDK option of the same name) the run stops cleanly at that call: the call does not run, its tool
  result says it was deferred, and the turn ends. The prompt result is `stopReason: "end_turn"`,
  `terminalReason: "interrupted"`, `partial: true` and `deferredToolCalls: [{toolCallId, toolName,
  input, deferredAt, status: "pending", source?, reason?}]`. Without the option `defer` is the same
  as `ask`.
- The pending call is stored with the session (session entry `runtime/deferred_tool_calls`), so it is
  still shown after the session is closed and opened again, also by another process.
  `_orvlet/session/deferred {sessionId}` lists the calls (pending and decided).
- `_orvlet/session/decide_deferred {sessionId, toolCallId, decision: "allow" | "deny", message?}`
  records the person's decision for a pending call (unknown id `-32002`, not pending `-32600`).
- A prompt with `_meta.orvlet.resumeDeferred: true` resumes from there: the model is told, in a
  system reminder before the prompt, which deferred calls were allowed (to repeat exactly the same
  call) or denied (not to repeat it), with the person's message. A decision applies once, to the same
  tool with exactly the same input: an allowed call skips the hook's `defer` and still goes through
  every other hook, rule and approval; a denied call is refused with the person's message. The same
  call made again after that is deferred again.
- The Node SDK: `prompt(..., { resumeDeferred: true })`, `deferredToolCalls(sessionId)` and
  `decideDeferredToolCall(sessionId, toolCallId, { decision, message })`.

## Row 1778: background task tree events

`session/new`, `session/load` and `session/resume` accept `_meta.orvlet.taskEvents` (`true`, or
`{progressIntervalMs?, subagentText?}`; the interval is 1,000 to 600,000 ms). Without it nothing is
sent.

- `_orvlet/tasks/snapshot {sessionId, revision, tasks}` is a notification with every live and
  finished task whenever the tree changes (the revision grows). A task is `{taskId, parentTaskId?,
  depth, kind, subagentType?, runId?, background, housekeeping, status, title, childSessionId?,
  startedAt?, endedAt?}`: `kind` is `subagent`, `bash`, `workflow` or `monitor`; `taskId` is the
  agent id (subagent) or background task id; `parentTaskId` and `depth` place it in the tree (depth 1
  is the session's own agent, 2 what its subagents started, to depth 8); `runId` is the turn that
  started it (its user message id, as in `_orvlet/session/list_turns`); `background` is whether it was
  started to run in the background; `housekeeping` is true for watchers the runtime keeps (`monitor`);
  `status` is `running`, `waiting`, `blocked`, `completed`, `failed`, `cancelled` or `lost`.
- `_orvlet/tasks/event {sessionId, event, task, summary?}` with `event` `started` (a resumed
  subagent starts again under its id), `progress` (only with `progressIntervalMs`; `summary` is one line
  such as `Using Read` or the text being written) and `finished`.
- `_orvlet/tasks/text {sessionId, taskId, childSessionId, text}` streams the text running subagents
  produce (only with `subagentText`).
- `_orvlet/session/tasks {sessionId}` returns the tree now.
- The tree is rebuilt from the stored transcripts (the Agent tool calls of each session, level by
  level) and the live projection, so it is the same after a subagent was resumed or the agent
  process restarted. Changes inside a nested subagent are noticed within about 0.4 s while any task
  runs.
- The Node SDK: `newSession({ taskEvents: { progressIntervalMs, subagentText, onSnapshot, onEvent,
  onText } })`, `client.taskTree(sessionId)` and `taskForest(tasks)` for the nested view.

## Row 1810: runtime MCP server control

The control surface of one running session; every change registers or removes the server's tools at
once, so the next turn sees it. Nothing here approves a tool: tools still go through the permission
service, and a policy only narrows what the model may do.

- `_orvlet/mcp/status {sessionId}` returns `servers: [{name, source, status, transport?, enabled,
  timeoutMs?, capabilities: {tools, resources, prompts}, tools: [{toolName, name, title?,
  description?, annotations?, policy, offered}], error?, failureKind?}]`. `source` is `builtin`,
  `plugin`, `configured` or `sdk` (added through this surface); `status` is the MCP adapter's
  (`connected`, `failed`, `disabled`, ...); `enabled` is false when the server is turned off for this
  session.
- `_orvlet/mcp/add {sessionId, server}` (the ACP server shape: `stdio`, `http` or `sse`) connects and
  adds a server. A name that belongs to configuration, a plugin or Orvlet itself (including the
  reserved built-in names) is refused (`-32600`, `data.reason: "refused"`); a server added through
  this surface may be replaced by adding it again. MCP turned off in the configuration refuses all
  additions. A server that cannot start answers its error (`reason: "failed"`).
- `_orvlet/mcp/remove {sessionId, name}` disconnects and removes a server of the session (Orvlet's
  own built-ins cannot be removed); `reconnect {name}` disconnects and connects again;
  `set_enabled {name, enabled}` turns a server off or on for this session (the task's own connector
  switch); `set_timeout {name, timeoutMs}` (1,000 to 3,600,000) sets the request timeout of the server
  and reconnects it.
- `set_tool_policy {server, tool, policy}`: `ask` makes the tool always ask and offer no "always
  allow", `deny` removes it from the session and refuses direct calls, `default` clears the policy.
  Policies last for the session and survive a reconnect.
- `_orvlet/mcp/call_tool {server, tool, arguments}` calls a connected server's tool directly. It
  follows the rules of a model's call, as the settings inspector does: a flagged definition is
  refused, a project deny rule refuses it, an allow rule runs it, and otherwise the client is asked
  with `session/request_permission` (Run once or Cancel; the SDK's approval handler answers).
  `read_resource {server, uri}` reads a resource of a connected, enabled server. Both answer the
  server's result unchanged; a disabled, disconnected or unknown server is refused.
- The Node SDK: `mcpStatus`, `mcpAddServer`, `mcpRemoveServer`, `mcpReconnectServer`,
  `mcpSetServerEnabled`, `mcpSetServerTimeout`, `mcpSetToolPolicy`, `mcpCallTool`, `mcpReadResource`.

## Verification

See `docs/parity-workstreams/receipts/rf-sdk-20261024/README.md` for the exact commands and results.
