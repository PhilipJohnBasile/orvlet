# Orvlet Engine: MCP tools through the API (ledger rows 650 and 670; row 2571 maps to the opt-in below)

Other programs that call the Orvlet Engine with a named API key (`specs/orvlet-engine-api-keys.md`)
can ask for **MCP servers the user configured in Orvlet** to be used within one API call, as
OpenAI's Responses API (`tools: [{type: "mcp", …}]`) and LM Studio's `/api/v1/chat`
(`integrations`) allow. The engine never runs a tool itself: every call goes Engine → Main → the
window's Local Host, through the same rules and approvals as a tool the user runs by hand in the MCP
tool inspector (`specs/mcp-server-mode.md`, "Part 2"), and asks the user unless a rule says
otherwise.

## Who may ask

- Only a **named API key** with the **`mcp`** scope. Agent keys, the LAN key (devices on the
  network) and requests without a key (Orvlet's own loopback token) are refused (403 "MCP tools
  through the API need a named API key with the mcp scope."). The scope is off by default.
- The key must be **bound to a local project** when it is created (Settings → API keys → Use MCP
  servers from …). Its servers are the ones that project uses in Orvlet (Settings → MCP), local
  projects only; a remote project cannot be bound (a path alone is not a remote identity).
- The key gateway tells the loopback API which key forwarded a request with `X-Orvlet-Api-Key-Id`
  and `X-Orvlet-Gateway-Secret`: a 256-bit secret the engine makes at start and keeps in its own
  memory (never logged, never sent to Main or shown anywhere). The internal token is not enough: it
  can be copied from Settings (Engine API → Copy key), so a program holding it could otherwise name
  any key. The loopback API removes both headers from every request whose secret does not match,
  before any route sees them; the LAN gateway never sends them.
- **Project allow rules** apply to an API key only when the key opts in ("Let this project's allow
  rules run tools without asking", off by default). Otherwise every call asks (deny rules still
  refuse).

## Request shapes

- Responses (`POST /v1/responses`): a `tools` entry `{type: "mcp", server_label, allowed_tools?,
  require_approval?}`. `server_label` names a server configured for the bound project. Refused
  (400): `server_url`, `connector_id`, `headers` or `authorization` (the engine never reaches a
  server a caller names), and `require_approval` other than `"always"` (approvals are decided in
  Orvlet, never by the caller). `allowed_tools` (at most 64 names) narrows the server's tools.
  Function tools may be mixed in; a call of a function tool ends the response as usual.
- LM Studio (`POST /api/v1/chat`): `integrations: ["mcp/<server>", …]` or
  `[{type: "plugin", id: "mcp/<server>", allowed_tools?: [...]}]`. The field shapes follow LM
  Studio's documentation as understood here; they have not been checked against LM Studio itself.
- At most 4 servers per request.

## The loop

1. For each server the engine asks Main for its tools (`apiTools` `list`), which asks the Host
   (`mcp/inspect` on the project's MCP status process: only a connected server; listing runs no
   tool). The tools are offered to the model as functions named `mcp__<server>__<tool>`
   (characters outside `[A-Za-z0-9_-]` become `_`) with their input schemas. Responses output gets
   one `mcp_list_tools` item per server `{id: "mcpl_…", type, server_label, tools: [{name,
   description?, input_schema}]}`.
2. The model answers. When it calls MCP tools, the engine asks Main to run each (`apiTools` `call`),
   waits for the result, adds the call and its result to the conversation, and asks the model again
   — at most 8 rounds; a 9th round's calls are not run and the response ends `incomplete`.
3. Responses output gets one `mcp_call` item per call `{id: "mcp_…", type, server_label, name,
   arguments, output?, error?}`; LM Studio output gets `{type: "tool_call", tool, arguments,
   output, provider_info: {type: "plugin", plugin_id: "mcp/<server>"}}`. A refused or failed call
   is an `error` (`"Refused: …"`) the model sees as the tool's result, and the loop goes on.
4. With `stream: true` the tool rounds run first; the events (`response.created`, the output items,
   the text as one delta, `response.completed`) are sent when the final answer is known.

## Approvals (Host and renderer)

- Main relays each call to a main window whose `ApiToolHost` is ready: the focused window first,
  then the most recently focused, then the rest; a window that does not have the bound project open
  says so and the next is asked. No window: the call is
  refused ("Open <project> in Orvlet to use its MCP servers from the API.").
- The window never runs anything without a **claim** from Main (below), rules or not:
  - with the key's opt-in to project rules, it claims the call and runs `mcp/inspectCallTool`
    unconfirmed: a **deny** rule refuses, an **allow** rule runs it; when the rules ask, it gives the
    claim back and asks the user;
  - without the opt-in, it asks the user first; an approved call is claimed and run confirmed (a deny
    rule still refuses it: the agent checks deny rules on every call);
  - a **per-key rule** "Allow for this key" (`{server, tool, fingerprint}`, kept by Main in the key's
    record) runs it without asking, but only while the server still offers the same thing: the
    fingerprint is a SHA-256 of the server's tool names and that tool's input schema, and a rule
    whose fingerprint no longer matches is dropped and the user is asked. The fingerprint does
    **not** cover the server's command, URL or environment: a server replaced under the same name
    by one offering the same tools with the same schemas keeps the rule. Revoke the key's rules
    (Reset tool permissions) after changing a server;
  - otherwise the window shows an **approval**: a sidebar entry "API requests waiting" and a
    dialog naming the key, the server, the tool and its arguments (pretty JSON, cut at 4,000
    characters), with **Allow once**, **Allow for this key**, **Deny** and **Block this key's
    tools**; Main posts a notification ("“<key name>” wants to use a tool") that opens the window.
- **Timeouts and stale runs.** An approval unanswered for 120 s is refused ("Nobody approved it in
  time."). Before running a call the window asks Main to **claim** it; Main grants the claim only
  while the call is still pending (not timed out, not cancelled, the engine request alive, the same
  engine generation), so an approval that arrives late never runs anything. A claimed call gets 120
  s to finish; after that Main answers that **the outcome is unknown** (the tool may have run), and
  the model is told so. A cancelled API request (the client hung up or cancelled), a closed or
  reloaded window and an engine restart refuse its pending calls. Results that arrive after that are
  dropped. The engine waits at most 270 s for any answer; when it gives up it tells Main (`cancel`)
  and tells the model the outcome is unknown.
- The approval dialog ignores clicks for 0.6 s whenever it shows a new request, so a double click
  cannot approve the next one.
- **Limits.** Per key: at most 2 calls waiting for approval and 30 list or call requests a minute;
  more are refused at once ("Too many tool calls from this key."). On the key gateway, requests that
  ask for MCP tools may hold at most 8 of its 32 connections, so waiting approvals never take the
  whole budget.
- **Control line size.** A control message is at most 64 KiB. Main keeps every `apiToolsResult`
  under 56 KiB: a tool's output is cut (and marked "… (cut: the tool's output was longer)"), a tool
  list keeps its tools in order while they fit, with descriptions of at most 1,000 characters; a
  tool too large to fit is left out (and logged) and the tools after it are still offered. The engine refuses a longer control line on its own (a protocol error for that line)
  and keeps running; it never exits because of one. **Block this key's tools** refuses every later
  call of that key until the user unblocks it in Settings; the key keeps working for inference.
- Tool results reach the model as Main cut them (under 56 KiB). The Host logs server, tool, outcome
  and duration like the inspector; arguments and results are never logged. Main logs `apiTools`
  outcomes with the key id only.

## Protocol

| Direction | Message | Fields |
| --- | --- | --- |
| engine → Main | `event` `apiTools` | `{id, op: "list" \\| "call" \\| "cancel", keyId, requestId, server, tool?, arguments?}` |
| Main → engine | `apiToolsResult` | `{id, tools?: [{name, description?, inputSchema}], output?: string, refused?: string}` |
| Main → window | `ApiToolRequest` | `{requestId, keyId, keyName, workspace, server, tool?, arguments?, op, allowForKey}` |
| window → Main | `ApiToolClaim` (invoke) | `{requestId}` → `true` only while still pending |
| window → Main | `ApiToolResponse` | `{requestId, outcome: "done" \\| "refused" \\| "not-here", output?, tools?, message?, remember?: "allow" \\| "block"}` |

## Verification

- Engine (`ApiMcpToolsTests.swift`): request validation (server_url, require_approval, key scope,
  LAN), tool naming, the loop with a scripted responder and a fake broker (list, call, refusal,
  8-round cap, cancel sends `cancel`), Responses `mcp_list_tools`/`mcp_call` items and the
  synthesized stream, LM Studio `integrations` output.
- Main (`tests/engine-api-mcp-tools.test.ts`): routing (not-here, no window), claim after timeout
  or cancel is refused, per-key rule and block persisted, limits.
- Not verified: a real MCP server through the whole path in the running desktop app (Electron is
  not run here), and LM Studio's exact field shapes.
