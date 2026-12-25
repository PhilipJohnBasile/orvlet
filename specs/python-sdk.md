# Python SDK

## Goal

A Python program can drive the Orvlet agent the same way an editor does: start the agent CLI, open
a session in a folder, send prompts, receive the streamed events, answer tool approvals, and list
the folder's sessions. It can also talk to a running Orvlet app through the MCP bridge (start a task
that the user confirms in Orvlet, list and read tasks). The SDK is an optional add-on: nothing in
the app, the CLI or the build depends on it, and it is not bundled with the app.

## Location, license and requirements

- `sdk/python/` in this repository: the package `orvlet` (`sdk/python/orvlet/`), `pyproject.toml`,
  examples (`sdk/python/examples/`) and tests (`sdk/python/tests/`).
- Apache License 2.0, the same license and copyright as Orvlet (`LICENSE`, `NOTICE.md`). The SDK is
  written from Orvlet's own protocol code and the public Agent Client Protocol specification; no
  third-party code is copied, so it adds no third-party notice.
- Python 3.10 or later, standard library only. There are no runtime dependencies; `pytest` is only
  needed to run the tests. Nothing is downloaded when the SDK is imported or used.

## Transport: the agent CLI over ACP

The SDK speaks the Agent Client Protocol v1 that `orvlet acp` serves (`specs/acp.md`): JSON-RPC 2.0,
newline-delimited UTF-8 JSON on the CLI's stdin and stdout. It never uses the desktop's private
Host protocol (`app-server --stdio`), which is not a public interface.

- `OrvletClient(command=None, *, env=None, cwd=None, approval_handler=None, model=None)` starts the
  CLI as a child process. `command` is the argument list that starts the CLI without the `acp`
  subcommand, for example `["node", "/path/to/orvlet.cjs"]`; without it the SDK uses
  `ORVLET_CLI` (a path to `orvlet.cjs` run with `node`, or to an executable) and otherwise `orvlet`
  on `PATH`. `model="provider/model"` adds `--model`. The child's stderr is kept in a bounded
  buffer (last 64 KiB) for error messages and never parsed.
- The client is a context manager. `close()` closes the child's stdin (the CLI closes every session
  and exits, `specs/acp.md`), waits up to 10 seconds, then terminates the child. Nothing outlives
  the client.
- `initialize()` is sent by `start()` with `protocolVersion: 1` and `clientInfo`
  `{ name: "orvlet-python", version }`. It advertises no file-system or terminal capability, so the
  agent keeps using its own tools and sandbox. A different `protocolVersion` in the answer raises
  `ProtocolError`.
- One reader thread parses stdout. Responses are matched by numeric id; notifications and
  agent-to-client requests are dispatched in order of arrival. A line that is not JSON is ignored
  and counted (`client.ignored_lines`); the SDK never writes to stdout of its own process.

## Sessions and prompts

| Method                                                            | ACP request                     | Returns                                                          |
| ----------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------------------- |
| `new_session(cwd, mcp_servers=())`                                | `session/new`                   | `Session` (`session_id`, `modes`)                                |
| `load_session(session_id, cwd)`                                   | `session/load`                  | `Session`; replayed history arrives as events                    |
| `resume_session(session_id, cwd)`                                 | `session/resume`                | `Session`                                                        |
| `list_sessions(cwd)`                                              | `session/list`                  | `list[SessionInfo]` (`session_id`, `cwd`, `title`, `updated_at`) |
| `set_mode(session_id, mode_id)`                                   | `session/set_mode`              | `None`                                                           |
| `cancel(session_id)`                                              | `session/cancel` (notification) | `None`                                                           |
| `close_session(session_id)`                                       | `session/close`                 | `None`                                                           |
| `prompt(session_id, text_or_blocks, on_event=None, timeout=None)` | `session/prompt`                | `PromptResult`                                                   |
| `stream(session_id, text_or_blocks)`                              | `session/prompt`                | iterator of events, then `PromptResult` via `.result`            |

| `add_external_content(session_id, content, *, source, on_event=None, timeout=None)` | `_orvlet/session/external_content` | `ExternalContentResult` (`delivery`, `stop_reason`, events received before the response) |

- `cwd` must be an absolute path to an existing folder (the agent enforces it too).
- `add_external_content` adds untrusted content that did not come from the user (a webhook, an
  e-mail, an alert) to a session: it joins the running prompt as a guide message, or starts a turn
  when none is running (`specs/acp.md`, "External content"). The agent wraps it as untrusted data;
  it never counts as a user instruction, it is refused unless the session is in Ask before changes
  or Plan, and approvals of its turn offer no "always" option. `source` is a short label (1–80
  characters) and `content` at most 32,000 characters; the SDK checks both before sending. It is
  deliberately a different method from `prompt`: a program must not send outside content as if the
  user typed it.
- `prompt` accepts a string (one text block) or a list of content blocks (`TextBlock`,
  `ImageBlock`, `ResourceLinkBlock`, `EmbeddedTextResource`). It returns when the agent answers the
  request, after all updates of the turn were delivered (`specs/acp.md`, "All updates of the turn
  are written before the `session/prompt` response"). `PromptResult` has `stop_reason` and the
  events of the turn.
- `on_event` is called on the reader thread for every `session/update` of that session, in order.
  An exception in `on_event` is recorded (`client.callback_errors`) and does not stop the turn.
- A JSON-RPC error answer raises `OrvletRpcError(code, message, data)`.

## Events

Every `session/update` becomes a frozen dataclass (`orvlet.types`):

`UserMessageChunk`, `AgentMessageChunk`, `AgentThoughtChunk` (`text`, `message_id`), `ToolCall` and
`ToolCallUpdate` (`tool_call_id`, `title`, `kind`, `status`, `content`, `locations`, `raw_input`,
`raw_output`), `Plan` (`entries`), `CurrentModeUpdate` (`current_mode_id`), `SessionInfoUpdate`
(`title`, `updated_at`), `UsageUpdate` (`used`, `size`). An update kind the SDK does not know is
delivered as `UnknownUpdate(kind, raw)` so a newer agent never breaks an older SDK. Unknown fields
of known kinds are ignored and kept in `raw`.

## Approvals

- A `session/request_permission` request from the agent is passed to `approval_handler(request)`
  with a `PermissionRequest` (`session_id`, `tool_call` (title, kind, raw input), `options`: list
  of `PermissionOption(option_id, name, kind)`), which returns an `ApprovalDecision`:
  `ApprovalDecision.select(option_id)` or `ApprovalDecision.cancel()`.
- **Never auto-approve by default.** Without a handler every request is answered `cancelled`, which
  the agent treats as a deny. There is no built-in "approve everything" handler. The helper
  `allow_once_if(predicate)` builds a handler that selects the `allow_once` option only when the
  caller's predicate returns true for that request and denies otherwise; it never chooses an
  `allow_always` option. A handler that returns an option id the request did not offer, returns
  something else, raises, or takes longer than the agent's permission timeout is a deny (the SDK
  answers `cancelled`).
- `PermissionRequest.external_content_sources` lists the external-content sources of the turn
  (empty for a turn the user started); such a request offers only allow once and deny. The
  `allow_once_if` helper passes the request to the predicate unchanged, so a program can decide to
  deny every request of an external-content turn.
- The handler runs on a worker thread so a slow handler does not block streamed events. The agent
  enforces everything else (Full access is never offered to ACP clients unless the user's own
  setting allows it, `specs/acp.md`).
- `$/cancel_request` from the agent marks the request as withdrawn; a later answer is not sent.

## Typed dataclasses and the protocol schema

- `orvlet/_schema/acp_v1.json` is generated from the agent's own protocol module
  (`apps/orvlet-cli/packages/bootstrap/src/acp/protocol.ts`) by
  `sdk/python/scripts/export-protocol-schema.ts` (run with `tsx`): the JSON Schemas of the zod
  request schemas the SDK sends (`initialize`, `session/new`, `session/load`, `session/resume`,
  `session/list`, `session/set_mode`, `session/prompt`, the permission answer) and the literal sets
  of the agent's outgoing types (`ACP_SESSION_UPDATE_KINDS`, `ACP_STOP_REASONS`, `ACP_TOOL_KINDS`,
  `ACP_TOOL_STATUSES`, `ACP_PERMISSION_OPTION_KINDS`, exported from `protocol.ts` and checked
  against its TypeScript unions at compile time).
- `--check` regenerates in memory and fails when the committed file differs.
- `tests/test_schema.py` checks the dataclasses against that file: every update kind has a
  dataclass, the stop reasons, tool kinds, statuses and option kinds match, and every request the
  SDK builds validates against the exported JSON Schema (a small stdlib validator for the subset
  used: `type`, `properties`, `required`, `enum`, `const`, `anyOf`, `items`, `minItems`,
  `maxItems`, `minimum`, `maximum`, `minLength`, `maxLength`). When Node and `tsx` are available
  the test also runs the exporter with `--check`.

## MCP bridge client

`orvlet.mcp_bridge.BridgeClient(bridge_file=None, client_name="orvlet-python")` connects to the
running app's bridge (`specs/mcp-server-mode.md`) the way `orvlet mcp serve` does:

- The bridge file is `bridge_file`, else `ORVLET_MCP_BRIDGE_FILE`, else
  `ORVLET_DESKTOP_USER_DATA_DIR/mcp-bridge/bridge.json`, else
  `~/Library/Application Support/Orvlet/mcp-bridge/bridge.json`.
- It refuses a bridge file that is not a regular file (a symbolic link included), is not owned by
  the current user, or is readable or writable by group or others, and a socket path that is not a
  socket owned by the current user. It never prints or logs the token.
- One connection per call: `hello` with the token, `welcome`, one `request`, one `response`, close.
  Lines are at most 64 KiB. No call is retried.
- Methods: `capabilities()`, `workspaces()`, `tasks(workspace=None)`, `read_task(task_id)`,
  `start_task(workspace, prompt, mode="ask" | "plan")`, `models()`,
  `search_knowledge(query, limit=5)`. `start_task` waits for the user's confirmation in Orvlet; the
  bridge never offers Full access, "Edit automatically" or answering approvals, and neither does
  the SDK. Errors raise `BridgeError(code, message)` with the bridge's codes.
- The bridge exists only while Settings → MCP → **Use Orvlet from other apps** is on; otherwise the
  client raises `BridgeError("not_running", …)`.

## Examples

`sdk/python/examples/`: `prompt.py` (one prompt, streamed text), `approvals.py` (an interactive
approval handler that asks on the terminal), `list_sessions.py`, `bridge_tasks.py` (list tasks and
start one through the running app).

## Tests

- `tests/test_client_fake_agent.py`: a scripted fake ACP agent written in Python (no Node) checks
  framing, request ids, update parsing, `UnknownUpdate`, callback errors, approvals (default deny,
  handler choice, invalid choice, handler exception, `$/cancel_request`), `session/list` and
  shutdown.
- `tests/test_real_cli.py`: runs the real CLI bundle (`apps/orvlet-cli/packages/cli/dist/orvlet.cjs`
  or `ORVLET_CLI`) in an isolated home against a scripted OpenAI-compatible model server written
  with `http.server`: initialize, a streamed answer, a Write that asks for approval and is denied
  by default and runs after `allow_once`, and `session/list`. Skipped with a reason when Node or
  the bundle is missing. It never contacts the network or the user's model servers and never uses
  the user's `~/.orvlet`.
- `tests/test_external_content_v153.py` and `tests/fake_external_content_agent_v153.py` check
  `add_external_content` request framing, JavaScript-compatible local bounds validation,
  `joined`/`started` results, update collection, generated schema bounds and
  `external_content_sources` on a permission request. The ACP runtime test
  (`apps/orvlet-cli/packages/bootstrap/test/acp-external-content-v153.test.ts`) verifies the real
  runtime receives the untrusted block and offers no "always" option for an external-content turn.
- `tests/test_real_cli_external_content_row1404.py`: `add_external_content` against the real CLI
  bundle and the scripted local model. Outside content starts a turn on an idle session and joins a
  user turn whose model request is held open; the model sees only the wrapped untrusted block (the
  forged closing tag and reminder are neutralized); approvals of both turns offer only allow once
  and deny with the source in `external_content_sources`; Edit automatically refuses it with
  `-32602` before any model request; an ordinary prompt keeps "always" options. After the agent
  process exits, the SQLite store holds the `external_content` and `external_content_steer` marks,
  and a new agent process replays both sources on `session/load` and sends the earlier wrapped
  input to the model, while a new user turn keeps its normal approvals. The fake model gives the
  post-turn memory extraction subagent a fixed answer so it never consumes the script.
  `ORVLET_ROW1404_EVIDENCE=<file>` keeps a JSON summary.
  `test_forged_user_origin_is_rejected_on_built_cli` sends the extension request over the client's
  own connection the way a misbehaving program could: top-level origin or authority fields
  (`origin`, `inputSource`, `promptOrigin`, `inputPresentation`, `allowAlways`, `modeId`) are
  refused with `-32602` on an idle session and while a user turn runs, and never reach hooks, the
  model, a `session/update` or the store; the same claims in transport `_meta` are ignored, so the
  started turn and the joined guide stay external (wrapped, `prompt_origin: "external_content"`
  for hooks, only allow once and deny, stored as `external_content` / `external_content_steer`); a
  user prompt that imitates the untrusted wrapper keeps its "always" option and no external mark.
  `ORVLET_ROW1404_FORGED_EVIDENCE=<file>` keeps its JSON summary.
- `tests/test_real_cli_external_content_row1404_gate05.py` (row 1404 gate 05, mode, stale and
  cancel refusals) on the same real CLI bundle: with Full access allowed in `acp.json`, outside
  content is refused with `-32602` in Full access on an idle session and when joining a running user
  turn in Full access or Edit automatically, while Plan accepts it; a held manual compaction (a turn
  that cannot take guidance) refuses a join with `-32600` (`turn_not_steerable`); `session/cancel`
  ends a turn that outside content started (`stopReason: "cancelled"`, no tool ran, no later model
  step) and a user turn that outside content joined (the guide reaches no model step); a session
  id from an earlier agent process is refused ("Session not found") until `session/load`, after which
  the earlier wrapped input is replayed. No refused content reaches the model or the store, and mode
  changes work again after each turn. `ORVLET_ROW1404_GATE05_EVIDENCE=<file>` keeps a JSON summary.
- `tests/test_mcp_bridge.py`: a fake bridge on a Unix socket in a private temporary folder checks
  the handshake, a wrong token, the file checks (mode, symbolic link) and error mapping.
- `tests/test_schema.py`: as described above.
- Run: `cd sdk/python && python3 -m pytest -q`.

## Source scans

`scripts/check-english-source.mjs` scans the SDK's Python, TOML and Markdown files like the rest of
the source. `scripts/licenses.mjs` is unaffected: the SDK has no dependencies.
