# Scripting Orvlet over JSON-RPC (`orvlet rpc`)

External scripts, other agents' subprocesses and sidecars (`specs/sidecars.md`) drive the running
Orvlet app with structured JSON-RPC 2.0 messages. The transport to the app is the existing local
bridge: a Unix domain socket in a private folder (`0700`), the socket itself `0600`, and a per-start
token (`specs/mcp-server-mode.md`, "Transport and authentication"). `orvlet rpc` adds no listener,
no network port and no new authority: every method is a bridge method with the bridge's rules, so a
script can do exactly what an MCP client can do, never more.

## Commands

```text
orvlet rpc stdio [--bridge-file <path>]
orvlet rpc call <method> [<params-json> | -] [--bridge-file <path>] [--timeout <seconds>]
orvlet rpc watch <task-id> [--interval <seconds>] [--timeout <seconds>] [--bridge-file <path>]
orvlet rpc methods [--json]
```

- **`stdio`** is a JSON-RPC 2.0 endpoint on standard input and output: one request object per line
  in, one response (or notification) object per line out. Diagnostics go to standard error only.
  It ends with exit code 0 when standard input closes and every request has been answered.
- **`call`** sends one request and prints its `result` as JSON on standard output (exit 0), or the
  error message on standard error (exit 1). `-` reads the params from standard input.
- **`watch`** prints one JSON line per status change of a task (`{ "type": "status", ... }`) and a
  final `{ "type": "settled", ... }` line when the task is done, failed or stopped (exit 0). It exits
  with 1 when the task cannot be read and with 2 when `--timeout` passes first.
- **`methods`** lists the methods with their params and result JSON Schemas (`--json`), generated
  from the same zod schemas the bridge validates with.
- `--bridge-file` defaults to `ORVLET_MCP_BRIDGE_FILE`, then `ORVLET_DESKTOP_USER_DATA_DIR`, then
  the app's user data folder, exactly like `orvlet mcp serve`.

## Methods

| Method | Params | Notes |
| --- | --- | --- |
| `capabilities` | `{}` | `{ knowledgeSearch }` |
| `workspaces.list` | `{}` | projects open in Orvlet windows |
| `tasks.list` | `{ workspace? }` | at most 200 tasks |
| `tasks.read` | `{ taskId }` | the bounded remote-control projection (no tool output, file contents or reasoning) |
| `tasks.start` | `{ workspace, prompt, mode: "ask" \| "plan" }` | the user confirms it in Orvlet first; never Full access |
| `tasks.send` | `{ taskId, text }` | the user confirms the message in Orvlet first |
| `tasks.open` | `{ taskId }` | shows the task in its window |
| `tasks.readReceipt` | `{ taskId }` | `{ receipt: { taskId, state: "read" \| "unread", firstUnreadAt?, revision } }` (`specs/task-quick-actions.md`, "Read-state receipts") |
| `tasks.setReadReceipt` | `{ taskId, read, revision }` | `{ status: "ok" \| "conflict", receipt }`: changes the read state only with the revision the script read; a stale revision is a `conflict` that returns the current receipt |
| `models.list` | `{}` | no endpoint, header or credential |
| `knowledge.search` | `{ query, limit }` | passages are data from the user's files |
| `tasks.watch` | `{ taskId, intervalMs?, timeoutMs? }` | `stdio` only; see below |
| `rpc.discover` | `{}` | the method list with JSON Schemas |

The IDE methods (`context.publish`, `context.clear`) are not offered: they belong to the IDE
companion (`specs/ide-companion.md`).

- Params are validated locally with `mcpBridgeParamsSchemas` before anything is sent, and results
  are validated with `mcpBridgeResultSchemas` before they are printed; Main validates again.
- `tasks.watch` reads the task with `tasks.read` every `intervalMs` (default 2,000, at least 1,000)
  and sends a notification `{ "jsonrpc": "2.0", "method": "tasks.status", "params": { requestId,
  taskId, title, status, pending, result? } }` whenever the status or what the task waits for
  changes (`result` is the last assistant message once settled). The request's response is the final
  view when the task settles, or error `-32008` ("The task did not settle in time.") after
  `timeoutMs` (default 600,000, at most 3,600,000). Polling is the only mechanism: the app pushes
  nothing to scripts.

## JSON-RPC rules

- Requests must be `{ "jsonrpc": "2.0", "id": string | number, "method", "params"? }`; a line is at
  most 1 MiB. A request without `id` (a notification) is not answered. Batches (arrays) are refused
  with `-32600` "Batches are not supported.".
- Error codes: `-32700` parse error, `-32600` invalid request, `-32601` method not found, `-32602`
  invalid params, `-32603` internal. Bridge errors keep their code in `error.data.code`:
  `unauthorized -32001`, `refused -32003`, `not_found -32004`, `unavailable -32005`, `busy -32006`,
  `invalid_request -32600`, `invalid_params -32602`, `internal -32603`, and the client's own
  `not_running -32010` ("Orvlet is not running, or “Use Orvlet from other apps” is off…") and
  `unsafe -32011` (bridge file or socket permissions). `-32008` is a watch timeout.
- **Ordering and limits.** At most 4 requests run at once (the bridge's per-connection limit); later
  ones wait in arrival order. `tasks.watch` does not hold one of those slots while it waits between
  polls: watches have their own budget (at most 4 at once; a fifth is refused with `-32006`
  "Too many watches."), and each poll is one short bridge request. Responses may arrive in a different order than requests; the `id`
  matches them. Each request uses its own bridge connection with its own hello; nothing is retried.
- The token is never printed, logged or returned. Errors never include the bridge file contents.

## Ownership and safety

- The CLI process owns only the stdio framing and the local validation; Main owns the listener, the
  token check and the confirmation sheets; windows answer from what they hold. Owner/lease routing,
  CommandInbox admission order and tool approvals are unchanged because no new command is added.
- The bridge must be switched on by the user (Settings → MCP → Use Orvlet from other apps). Starting
  a task or sending a message still shows Orvlet's confirmation sheet; approvals are answered only
  in Orvlet.

## Verification

- `tests/script-rpc.test.ts`: `orvlet rpc` against Main's real bridge listener
  (`McpBridgeController` on a real Unix socket, a relay answering as two windows): `rpc.discover`,
  `workspaces.list`, `tasks.read`, a confirmed and a declined `tasks.start`, local params validation
  (`-32602` with nothing sent), an unknown method, a batch, a parse error, a notification, `tasks.watch`
  notifications through to settled, the watch timeout, `call` and `watch` exit codes, the "not
  running" error when the switch is off, and that the token never appears in any output.
