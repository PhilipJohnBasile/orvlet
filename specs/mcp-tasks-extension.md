# MCP Tasks extension polling (row 1973)

Orvlet runs a long MCP tool call as a task when the server directs it
(`io.modelcontextprotocol/tasks`, revision 2026-07-28). Owned by `apps/orvlet-cli/packages/adapters`
(`src/mcp/task-transport.ts`, `task-poller.ts`, `task-session.ts`); it extends
[mcp-stateless-profile.md](mcp-stateless-profile.md) and applies only to the stateless era.

## Product rules

- **Opt-in.** On stateless-era connections the client declares `extensions["io.modelcontextprotocol/tasks"]`
  in its per-request client capabilities. Legacy-era and SSE connections declare nothing and never poll.
- **Task handle.** A `tools/call` answered with `resultType: "task"` (taskId, status, ttlMs,
  pollIntervalMs) is not an error. The tool call keeps running inside `McpAdapter.callTool`: its
  approvals, enabled/disabled-tool filters, owner/lease routing and elicitation routing are those of the
  ordinary call, and the caller sees one result.
- **Polling.** The client sends `tasks/get` at the server's `pollIntervalMs`, clamped to
  [`MCP_TASK_MIN_POLL_MS` 250 ms, `MCP_TASK_MAX_POLL_MS` 30 s]; 1 s when the server gave none. The
  interval may change from one response to the next. Exactly one `tasks/get` is in flight per task.
- **Bounds.** Polling ends at the call's deadline (the tool timeout, `toolTimeoutMs`) and when the
  task's `ttlMs` has elapsed on the client's clock. A deadline or expiry sends one `tasks/cancel`.
- **No hidden retries.** A failed `tasks/get`, `tasks/update` or `tasks/cancel` is not retried: the error
  ends the call and names the task id. The poll cadence is the only repetition. Cancellation is sent
  once, with a short timeout (`MCP_TASK_CANCEL_TIMEOUT_MS` 5 s); its failure is logged, not hidden.
- **Cancellation.** Aborting the call (user stop, turn abort, background-task stop) stops the loop at
  once and sends one `tasks/cancel`. Cancellation is cooperative: the server may still finish, and the
  call reports the abort.
- **Input.** On `input_required` the `inputRequests` are answered through the existing elicitation
  router (`elicitation/create` only) and sent with `tasks/update`. Any other request kind, or no
  elicitation handler, cancels the task and fails the call with an actionable message.
- **Outcomes.** `completed` returns the task's `result` as the tool result. `failed` throws an error
  carrying the JSON-RPC code and message. `cancelled` throws a cancelled error.
- **Notifications.** After a task is created, one `subscriptions/listen` stream filtered to that
  task id is opened. A `notifications/tasks` message wakes the poller early, never faster than the
  minimum interval; `tasks/get` stays the source of truth. A server that rejects the stream only loses
  the early wake-up (logged at debug).
- **Background list.** The call is an ordinary in-flight MCP call, so the existing automatic move and
  Send now (specs/queued-prompts.md; `DEFAULT_MCP_AUTO_BACKGROUND_MS`) adopt it as an `mcp_…`
  background task. Stopping that background task aborts the call, which cancels the server task.

State ownership: the adapter owns the per-connection task session (a `WeakMap` keyed by `Client`);
nothing is persisted, so a task does not survive an app restart.

## Acceptance scenario

A loopback HTTP fixture advertises the tasks extension.

1. `tools/call` returns a task (`pollIntervalMs` 1); two `tasks/get` answers say `working`, the third
   `completed` with a result. The tool returns that result; the fixture saw three `tasks/get`.
2. A poll interval of 0 or 10 minutes is clamped to the minimum and maximum.
3. `input_required` with an `elicitation/create` request reaches the elicitation handler and its answer
   arrives in `tasks/update`; the task then completes.
4. Aborting the signal mid-poll ends the call and the fixture saw exactly one `tasks/cancel`.
5. A `tasks/get` HTTP failure fails the call with the task id, and the fixture saw one `tasks/get`.
6. The tool timeout ends polling and sends one `tasks/cancel`.
7. `failed` and `cancelled` tasks fail the call.
8. `mcpTasksEnabled` is false for legacy-pinned and SSE configs and true otherwise (unit check).
9. The fixture's `notifications/tasks` on the listen stream wakes the poller before a long interval.
