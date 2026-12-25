# Client protocol extensions (v537 comparator refresh, batch H2-protocol)

Ledger rows 1793, 1801, 1816, 1832, 1847, 1863, 1886, 1925, 1926, 1930, 1932 and 1939. They extend
the client protocol other programs drive (`orvlet acp`, `specs/acp.md`; ledger row 989), the Node SDK
(`specs/sdk-embedding.md`) and headless `orvlet exec` (`specs/headless-cli.md`; row 81). Nothing here
adds a hosted service, a login, telemetry or a network listener that is on by default. Every
method is an `_orvlet/...` extension of the ACP JSON-RPC protocol: a client that only speaks plain
ACP is unaffected.

Owners: the ACP server (`apps/orvlet-cli/packages/bootstrap/src/acp/`, extensions in
`acp/client-protocol/`) owns connections and wire shapes; the session runtime still owns turns,
tools, approvals, persistence and the command sandbox. No method here starts a second agent loop or
a second state store. Every method works on local folder sessions only (workspace identity is the
absolute `cwd` of the session, `specs/acp.md`): a stored session of a remote workspace is never
matched by path.

New JSON-RPC error codes (in addition to `specs/acp.md`, "JSON-RPC errors"):

| Code | Meaning |
| --- | --- |
| `-32000` | Unauthenticated (socket transport) |
| `-32001` | Busy; `data: { retryable: true, retryAfterMs }` |
| `-32003` | Refused by workspace, secret-file, protected-path or approval rules; `data.reason` names the rule |
| `-32004` | `_orvlet/ready` before the server finished starting |

## Capability negotiation (row 1932)

`initialize` accepts `_meta.orvlet`:

```json
{ "experimentalApi": true, "optOutNotifications": ["_orvlet/fs/changed"], "requireMethods": ["_orvlet/fs/read_file"] }
```

- Unknown keys under `_meta.orvlet` are refused with `-32602` and `data.unsupportedOptions`; an option
  is never silently ignored.
- `experimentalApi: true` enables the experimental methods for this connection. Without it, calling an
  experimental method answers `-32601` with `data: { reason: "experimental_opt_in_required", method }`.
  Experimental methods: `_orvlet/command/*`, `_orvlet/fs/watch`, `_orvlet/fs/unwatch`,
  `_orvlet/plugins/*`.
- `optOutNotifications` lists notification methods this connection does not want. Only optional
  Orvlet notifications can be opted out of (`_orvlet/fs/changed`, `_orvlet/command/output`,
  `_orvlet/session/resources_changed`, `_orvlet/config/changed`); anything else (including
  `session/update`, which a prompt needs) is refused with `-32602` and `data.unsupportedNotifications`.
  An opted-out notification is never written to that connection.
- `requireMethods` lists methods the client needs. If the server lacks any, `initialize` fails with
  `-32602` and `data.unsupportedMethods`, so a client built for a newer server learns it at connect
  time.
- The response carries `_meta.orvlet = { serverVersion, extensionVersion, experimentalApi, methods,
  experimentalMethods, notifications, optedOutNotifications }`. `methods` are callable now;
  `experimentalMethods` need the opt-in.
- An unknown method answers `-32601` with `data: { reason: "unsupported_method", method }` (the
  message is still `Method not found: <method>`). The Node SDK turns that, and the absence of
  `_meta.orvlet` in an older server's `initialize` answer, into `OrvletUnsupportedMethodError`
  (`reason`: `unsupported_method`, `experimental_opt_in_required` or `server_too_old`) instead of a
  generic failure, and does not send a request the server has not offered
  (`OrvletAcpClient.serverCapabilities`, `OrvletAcpClient.supports(method)`; `start` options
  `experimentalApi`, `optOutNotifications`, `requireMethods`).

## Filesystem API (row 1793; extends 989)

Methods take `sessionId` (the workspace is that session's folder) and an absolute `path`:

| Method | Params (besides `sessionId`) | Result |
| --- | --- | --- |
| `_orvlet/fs/read_file` | `path`, `encoding` (`utf8` default, `base64`) | `{ content, encoding, size }` |
| `_orvlet/fs/write_file` | `path`, `content`, `encoding` | `{ size }` |
| `_orvlet/fs/create_directory` | `path`, `recursive` (default true) | `{}` |
| `_orvlet/fs/read_directory` | `path` | `{ entries: [{ name, type }] }` (`file`, `directory`, `symlink`, `other`) |
| `_orvlet/fs/get_metadata` | `path` | `{ type, isSymlink, size, modifiedAt, createdAt, readonly }` |
| `_orvlet/fs/copy` | `from`, `to`, `recursive` | `{}` (never overwrites) |
| `_orvlet/fs/remove` | `path`, `recursive`, `force` | `{}` |
| `_orvlet/fs/watch` (experimental) | `path`, `watchId`, `debounceMs` (20 to 5000, default 100) | `{ watchId }` |
| `_orvlet/fs/unwatch` (experimental) | `watchId` | `{}` |

Rules (checked before any I/O; the same containment, secret-file and protected-folder rules the
agent's own file tools are held to):

- A path must be absolute and resolve, through symbolic links (the nearest existing ancestor for a
  path that does not exist yet), inside the session's workspace folder. A link out of the workspace
  is not followed. Refusals answer `-32003` with `data.reason`: `not_absolute`, `outside_workspace`,
  `secret_file` (files that may hold secrets, `isSecretFilePath`, are never read, copied or reported
  by a watch), `protected_path` (`.git` and `.orvlet` internals cannot be written, copied over or
  removed, nor can the workspace folder itself), `approval_required` (writes need the session to be
  in Edit automatically or Full access; in Ask before changes and Plan the answer names the mode in
  `data.mode`, and nothing is written), `too_large` (reads and writes are limited to 16 MiB).
- **Project rules.** The folder's saved permission rules (`specs/tool-approvals.md`) decide a request as
  they decide the agent's own calls: `Read(path)` rules for reads and `Write(path)`/`Edit(path)` rules for
  changes, in the order deny, ask, allow. A deny rule refuses (`reason: "permission_rule"`, `data.rule`); an
  ask rule needs the user in the app and is refused here (`approval_required`, `data.rule`). Rules that
  cannot be read refuse the request.
- **Sandbox rules.** The workspace's command sandbox policy applies to files as to commands: a Read only
  policy refuses every change (`sandbox_read_only`), a deny-read entry refuses reading, listing, stat,
  copying from and watching what it names (`sandbox_deny_read`, `data.rule`), and an unreadable sandbox
  settings file refuses file access (`sandbox_unavailable`).
- Other failures: a missing path answers `-32002` (`reason: "not_found"`); copying onto an existing
  path or watching with a used id answers `-32602` (`already_exists`, `watch_exists`); a folder
  without `recursive` answers `-32602` (`wrong_type`, `not_empty`). At most 32 watches per session.
- `write_file` writes through a temporary file and a rename, so a reader never sees a half-written
  file, and keeps an existing file's permissions.
- A watch reports `_orvlet/fs/changed { sessionId, watchId, paths }`; `paths` are the absolute paths
  that changed since the last notification, coalesced over `debounceMs`. Closing the session or the
  connection removes its watches.

## Sandboxed command sessions (row 1801; extends 996)

Experimental methods that run one argv command in the session's folder without starting a task:

- `_orvlet/command/exec { sessionId, processId, argv, cwd?, tty?: { rows, cols }, timeoutMs? }`
  runs `argv[0]` with the remaining arguments (no shell). The request resolves when the process ends
  with `{ exitCode, signal, truncated }`. Streamed output arrives as `_orvlet/command/output
  { sessionId, processId, stream, seq, text }` (`stream` is `stdout` or `stderr`; a terminal merges
  both into `stdout`). Output beyond 4 MiB is dropped and `truncated` is true. `timeoutMs` (up to one
  hour) terminates the command.
- `_orvlet/command/write { sessionId, processId, text, closeStdin? }`, `_orvlet/command/resize
  { sessionId, processId, rows, cols }` (terminal only) and `_orvlet/command/terminate
  { sessionId, processId }` act on a running process of this connection. Terminate sends SIGTERM to
  the process group and SIGKILL after 3 seconds. At most 8 live processes per connection; ids are
  unique per session and connection.
- **Same rules as the agent's `Bash` tool.** The workspace's effective command sandbox policy decides
  (`CommandSandboxSettingsStore.resolve`, managed requirements included) and the command is wrapped
  by the same `wrapSpawnCommandWithSandbox`: Read only or Workspace write confine it with the
  policy's writable roots, deny-read rules, private-state guard and network setting (an allowlist
  policy runs without network here); `ORVLET_COMMAND_SANDBOX` is set. A workspace whose policy is
  Full access (the product default) runs the command unconfined, as the agent would. A sandbox mode
  this system cannot enforce, an unreadable sandbox settings file and a VM-isolated project refuse
  the command (`-32603`, `data.reason: "sandbox_unavailable"`, "Nothing was run."): there is no
  silent unsandboxed fallback.
- **Approvals.** Plan mode refuses (`-32003`, mode named). Ask before changes and Edit automatically
  ask the client through `session/request_permission` (tool `Bash`, the shell-quoted command and
  folder as `rawInput`) and refuse on any answer but Allow once; Full access runs without asking. The
  prompt's tool call is closed with `completed` (exit 0) or `failed` when the command ends.
- The folder's saved `Bash(...)` permission rules apply as for the agent: a deny rule refuses
  (`reason: "permission_rule"`, no prompt), an allow rule runs without the prompt, and an ask rule prompts
  even in Full access.
- The environment is the filtered execution environment of the agent process, never the client's.
  `cwd` must be inside the workspace.
- `tty` runs the command in a pseudo-terminal. The terminal is created outside the sandbox by a small
  Python 3 standard-library helper (the sandbox profile lets a confined command use a terminal it
  inherits, not create one) and the already sandboxed command runs as its child; without `python3`
  on `PATH` the request fails with `-32603`, `data.reason: "pty_unavailable"` and nothing runs.

## Authenticated local socket transport (row 1816; extends 989)

`orvlet acp --listen unix:<absolute path>` or `--listen ws://127.0.0.1:<port>` (port 0 picks one;
`localhost` is accepted and bound to 127.0.0.1) serves the same protocol on a Unix socket or a
loopback WebSocket instead of stdio. Without `--listen` nothing listens (default stdio, unchanged).
Any other address (a non-loopback host, `wss`, `tcp`) is refused before listening. The chosen
address is written to standard error (`orvlet acp: listening on <address> ...`). Standard input
closing does not stop a listening server; SIGINT/SIGTERM do, and the socket file is removed.

- A random 32-byte secret is created on first use in `~/.orvlet/cli/acp-listen.secret` (mode 0600,
  created atomically; a file other users can read is refused; the secret is never printed). A client
  authenticates with either the **capability token** (the secret, hex) or a **signed bearer token**
  `orvlet-acp.v1.<base64url payload>.<base64url HMAC-SHA256>` whose payload `{ exp, jti }` is signed
  with the secret and expires (`orvlet acp --print-token` prints a 5-minute token to standard output
  and exits). Comparisons are constant time.
- Before `initialize` the connection must send `_orvlet/authenticate { token }` (WebSocket: or an
  `Authorization: Bearer` header on the upgrade request). Any other request answers `-32000`
  ("Unauthenticated"); notifications are ignored; the third failure closes the connection.
- A WebSocket upgrade that carries an `Origin` header is rejected with HTTP 403 (browsers always send
  one, so a web page cannot drive the agent), and so is a `Host` header that is not a loopback name
  (DNS rebinding). The listener binds 127.0.0.1 only. Only text frames are accepted (binary closes
  with 1003, unmasked frames with 1002, messages over 8 MiB with 1009).
- Probes: WebSocket listeners answer `GET /healthz` (200 `{"status":"ok"}`) and `GET /readyz` (200
  `{"status":"ready"}`, 503 while starting); both transports answer `_orvlet/health` and
  `_orvlet/ready` before authentication, with no data.
- Overload: at most 4 live connections and 64 in-flight requests per connection. A request over the
  limit answers `-32001` with `data: { retryable: true, retryAfterMs }`; a Unix connection over the
  limit receives one such error (`id: null`) and is closed; a WebSocket upgrade over the limit gets
  HTTP 503 with `Retry-After: 1` and the same error as its body. Messages are never silently dropped.
- Each connection has its own protocol state over the shared session store; closing it closes its
  sessions. The Unix socket path uses the safe-claim rules of `orvlet serve` (private folder, a stale
  socket of this user is replaced, a live one is never touched, mode 0600).

## Durable resource attachments (row 1832; extends 797)

A task carries up to 100 durable resource references, stored in the task's own session store as
`runtime/resource_attachment` entries (`packages/shared/src/session-resource-attachments.ts`).
A reference is `{ kind: "pull_request" | "issue", host, owner, repo, number }`, `{ kind: "url", url }`
or `{ kind: "file", path }`; its key is stable (`pull_request:github.com/owner/repo#12`, host, owner
and repository compare without case, a url loses its fragment). Attaching never changes history or the
resource.

- `_orvlet/session/resources/add { cwd, sessionId, resource }`, `.../remove { cwd, sessionId, key }`,
  `.../list { cwd, sessionId }` work on a stored session without loading the agent (`cwd` must be the
  session's local folder, as for `session/load`; otherwise `-32002`). Adding an existing key is
  idempotent; the 101st reference answers `-32602` with `data.reason: "too_many_resources"`;
  removing an unknown key answers `unknown_resource`. A removed reference can be added again.
- `_orvlet/session/resources/find { cwd, resource }` returns `{ key, sessions }`, the root sessions of
  that folder (newest first) that reference the resource. Another folder never matches, and a remote
  task never matches by path.
- A change sends `_orvlet/session/resources_changed { sessionId, count }` to every connection of the
  agent process (the socket transport serves several clients) unless that connection opted out, so a
  client sees another client's change; a change made by another process shows at the next list.
- Stable forks (the app's and `_orvlet/session/fork`) copy the active references into the new session
  in the same atomic fork commit; the two sessions' references are independent afterwards.

## Page a stored task's turns and items (row 1847; extends 842)

`_orvlet/session/page_turns { cwd, sessionId, view, limit, cursor?, direction }` reads the stored
session without loading the agent (no model request). A *turn* is a real, visible user message and the
messages after it (the turns `_orvlet/session/list_turns` returns); an *item* is one message; private
composer rows (`!!command`) are left out.

- `view: "unloaded"` pages whole turns (`{ turnId, preview, itemCount }`); `"summary"` and `"full"`
  page items grouped under their turns (`summary`: `itemId`, `role`, `kinds`, `preview`, `createdAt`;
  `full`: also the message `parts` with text, reasoning, and tool name, status, input and output,
  clipped). `limit` is 1 to 100 turns (unloaded) or items (summary, full); default view `summary`,
  default limit 20.
- The result is `{ view, totals: { turns, items }, turns, nextCursor, previousCursor }`. A cursor is
  an anchor from an earlier page, `turn:<turnId>` or `item:<messageId>`. `direction: "forward"`
  continues after the anchor (after the last item of an anchor turn), `"backward"` before it (before
  the first item of an anchor turn), returned in transcript order; without a cursor, forward starts at
  the beginning and backward at the end.
- An anchor that is unknown, malformed or belongs to another task answers `-32602` with
  `data.reason: "unknown_anchor"`; a task of another folder answers `-32002`.

## Effective config and atomic writes (row 1925; extends 915)

- `_orvlet/config/read { cwd, keyPrefix? }` returns `{ version, userConfigPath, entries, files,
  diagnostics, truncated, requirements }`: the redacted effective layered configuration of that
  folder with each value's origin (the `/debug-config` provenance report, `specs/config-provenance.md`:
  `entries[].sources` name the layer, label and file) and the active managed requirements
  (`specs/managed-policy.md`: allowed permission modes, sandbox modes and networks, MCP allowlist, and
  whether plugin policy, a restricted profile or managed hooks are set). `version` identifies the user
  file's content.
- `_orvlet/config/write { cwd, edits: [{ keyPath, value, mergeStrategy? }], expectedVersion? }`
  applies one or several edits atomically to the user's config file. `keyPath` is a dotted path
  (`features.compact`); `value` replaces the key (`mergeStrategy: "replace"`, default), is merged
  into an existing object (`"upsert"`), or removes the key when `null`. Every edit is validated alone
  and all together against the strict configuration schema first; one invalid edit, an unknown key or an
  edit that managed requirements forbid (a permission mode the administrator disallows) rejects the
  whole batch with `-32602` (`data.reason`: `invalid_edit` with `editIndex` and `keyPath`,
  `invalid_result`, `managed_requirement`) and nothing is written. A stale `expectedVersion` answers
  `version_conflict`. The file is replaced through a temporary file and a rename; keys the call did not
  touch, including unknown ones already in the file, are preserved.
- Running tasks pick up changes without restart for the keys the runtime reads while it runs
  (`features.compact`, `features.rewind` and the `modelAnomalyGuard` settings): after a write, the effective value for the folder (after
  project, environment and CLI layers) is applied to every open session of that folder through the
  runtime's own setter. The result lists `{ version, userConfigPath, written, appliedLive,
  appliesToNewSessions }`; other keys apply to sessions opened later. `_orvlet/config/changed { keys }`
  is sent to the connection.

## Verbatim prompts (row 1863)

A prompt can be marked verbatim so its text reaches the model exactly as written:

- ACP: `session/prompt` with `_meta.orvlet.verbatim: true`. Only `text` blocks (concatenated with no
  separator) and explicit `image` blocks are accepted; `resource_link`, `resource` and `audio` blocks
  answer `-32602`; a non-boolean flag answers `-32602`.
- Headless: `orvlet exec --verbatim <prompt>` and `orvlet -p <prompt> --verbatim`. `--attach` and
  (for exec) `--output-schema` / `-o`, which add to or replace the prompt, are refused; a leading `/`
  is text, not a command. `--verbatim` elsewhere is a usage error.
- Effect in the runtime (`verbatim` on `submitPrompt` and the turn): no slash-command or custom-command
  dispatch (including skill and `!` expansion inside command templates), no `!command`, `@url`,
  `@diff`, `@git:`, `@diff:`, `@symbols:`, `@diagnostics`, `@rule:` or MCP-resource expansion
  (`specs/composer-context-references.md`), no referenced-task reminder derived from the text and no
  plugin-reference reminder. The text is stored, shown and sent unchanged.
- Node SDK: `client.prompt(sessionId, text, onUpdate, { verbatim: true })`.

## Caller trace context (row 1886; extends 848)

`session/prompt` accepts `_meta.traceparent` (and optional `_meta.tracestate`) in W3C Trace Context
form (version `00`, lower-case hex, non-zero ids; `tracestate` at most 512 characters without control
characters). A valid value becomes the turn's trace context: the run's trace id is the caller's trace
id, the caller's span id is the parent span of the turn, and the flags and `tracestate` are carried as
context attributes (`trace.caller`, `trace.flags`, `trace.state`). A malformed value, or `tracestate`
without `traceparent`, is refused with `-32602`; a bad header never silently starts a new trace.

The runtime's local records for that turn carry it: session events, the model-request, tool and turn
phase log lines (`traceId`, `spanId`, `parentSpanId` and the `context` attributes), and hook payloads
(`traceId`). Command hook stdin and extension hook payloads also carry `prompt_id`, the id of the
prompt's turn (the same value as `turnId` and the headless `turnId`), for correlation with the
caller's own records. Everything stays in the local logs and session store: no exporter, collector or
network request exists unless the user adds one. The task export to an OTLP file
(`specs/task-run-trace-export.md`) is unchanged and still makes its own ids.

Node SDK: when the embedding program has an active OpenTelemetry span (read from the global
OpenTelemetry API object `Symbol.for("opentelemetry.js.api.1")`, with no dependency on the
OpenTelemetry packages), `OrvletAcpClient.prompt` sends its `traceparent`/`tracestate`; the
`traceContext` prompt option overrides it and `traceContext: false` sends nothing.

## Headless fork, stdin and reasoning tokens (rows 1926 and 1930; extend 81)

- `orvlet exec --fork <session id> [prompt]` runs the prompt in a new session that starts as a copy
  of the stored session (its whole conversation, model choice and resource references), made by the
  runtime's guarded fork (the one `_orvlet/session/fork` uses); the source session is unchanged and
  can still be resumed. The new session id is the JSON result's `sessionId`. `--fork` conflicts with
  `--resume`, `--continue`, `--model` and `--agent-profile` and is exec-only; an unknown session fails
  with an error.
- `orvlet exec "<prompt>" -` appends standard input to the prompt argument, and so does
  `producer | orvlet exec "<prompt>"` when standard input is a pipe or a file (never a terminal, a
  socket or an unrelated stream, so an inherited-open standard input cannot hang a run). The input
  (UTF-8, at most 1 MiB) follows the prompt as `<stdin>` ... `</stdin>`; empty input adds nothing.
  `orvlet exec -` and `-p -` are unchanged.
- The final headless JSON (`--json`, `--output-format json|stream-json`) reports `usage` with
  `inputTokens`, `outputTokens`, `reasoningTokens`, `totalTokens`, cache tokens and the request count;
  the number fields are always present (0 when the provider reported none). With `stream-json` each
  turn's `turn.completed` event also carries its usage, `reasoningTokens` included.

## Plugins in a running session (row 1939; extends 22)

`_orvlet/plugins/reload { sessionId, extraPluginDirs?, holdIfCacheWarm? }` (experimental) rebuilds
the session's plugin-derived resources between prompts: the session's app is closed and reopened on
the same stored session (history, mode and the client's MCP servers are kept) so plugin commands,
agents, skills, hooks and MCP servers are rediscovered. `extraPluginDirs` (absolute existing folders,
each a plugin root; at most 16) are added for this session only and kept by later reloads; they are
never written to configuration and a new session never inherits them. The result is `{ status:
"reloaded", plugins, extraPluginDirs: [{ path, loaded }], commands, agents, skills, mcpServers,
diagnostics }`: the refreshed lists of the enabled plugins' components and the MCP servers' status.

A reload changes the system prompt and tool list, which invalidates the model's prompt cache. With
`holdIfCacheWarm: true` and a session that already ran a turn, nothing is reloaded: the result is
`{ status: "held", reloadId, reason: "prompt_cache", message }` (one held reload per session; a newer
hold replaces it) and the user decides: `_orvlet/plugins/reload_confirm { sessionId, reloadId, apply }`
applies it (`apply: true`, the result of a reload) or discards it (`{ status: "discarded" }`). A running
prompt answers `-32600`; a missing folder answers `-32602` (`bad_plugin_folder`); a stale `reloadId`
answers `unknown_reload`.

## Verification

Tests and the exact commands with results are listed in
`docs/parity-workstreams/receipts/rf-proto-20261024/README.md`.
