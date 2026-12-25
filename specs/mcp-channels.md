# MCP channels (row 1740)

An MCP server may push events into a running task: a CI result, a chat message, a monitoring alert.
Orvlet reads the server's channel capability, registers a notification handler, delivers allowlisted
events to the task as new input, and can relay the task's approval prompts to the server's chat so a
person away from the desktop can answer them. Nothing here opens a listener or a network path of its
own; events arrive on the MCP connection the user already configured.

## Protocol (compatible with Claude Code channels)

- The server declares `capabilities.experimental["claude/channel"]` in its initialize result. A server
  without it never delivers events, whatever its settings.
- An event is the notification `notifications/claude/channel` with params
  `{ content: string, meta?: Record<string, string> }`. `content` is the event text. `meta` carries
  routing attributes; `meta.sender` identifies who sent it (`meta.user` and `meta.sender_id` are read
  when `sender` is absent).
- Approval relay: a server that also declares `experimental["claude/channel/permission"]` receives
  `notifications/claude/channel/permission_request` with
  `{ request_id, tool_name, description, input_preview }` and may answer with
  `notifications/claude/channel/permission` `{ request_id, behavior: "allow" | "deny" }`.

## Settings (per MCP server)

| Field | Meaning |
| --- | --- |
| `channelEnabled` | Off by default. Turns on event delivery from this server. |
| `channelAllowedSenders` | Senders whose events are delivered. Empty or absent delivers nothing (fail closed); `"*"` explicitly allows every sender, including events without one. At most 50 entries of at most 200 characters. |
| `channelRelayApprovals` | Off by default. Relays this server's task approval prompts to the server (requires `channelEnabled` and the permission capability). |

The fields live with the other per-server fields (`packages/shared/src/mcp-server-limits.ts`), in
Settings > MCP, the Orvlet Protocol server entry and the CLI config.

## Delivery

- The adapter handles `notifications/claude/channel` only for a server with `channelEnabled` that
  declared the capability. An event is dropped (and logged without its content) when the sender is
  not allowlisted, when `content` is empty or not text, or when it is larger than 20,000 characters.
- A delivered event is passed to subscribed runtimes (`McpPort.subscribeChannelEvents`). A runtime
  subscribes for the servers of its own configuration that have `channelEnabled`, so a connection
  shared with another workspace never delivers to a task that did not enable the server.
- The runtime turns the event into a task notification
  (`<channel source="server" sender="...">content</channel>`, attributes and content escaped) and
  enqueues it with `enqueueBackgroundTaskNotification`, the queue the Monitor tool and background
  commands use: an idle task starts a turn, a running turn receives it between steps. Stale-branch and
  shutdown fences of that queue apply. The text is data from an outside sender, never an instruction
  from the user, and it carries no approval.
- Events are bounded: at most 20 per minute per server; the rest are dropped and counted in the log.

## Approval relay

- A decorator around the runtime's permission broker (`createChannelRelayPermissionBroker`) forwards
  an ordinary tool approval (no special options policy) to every connected server with
  `channelEnabled`, `channelRelayApprovals` and the permission capability, then waits for the first
  answer: the desktop prompt, or a server reply carrying the same random `request_id`.
- A server reply is honored only for a request that is still pending, from a server the request was
  sent to. `allow` is a single allow; `deny` is a denial. A reply never creates a rule, never grants
  Full access and never answers sandbox escalations, external-directory asks, secret reads or other
  special approvals, which are not relayed.
- When the server answers first, the desktop prompt is withdrawn; when the desktop answers first, the
  server's later reply is ignored.

## Verification

- `tests/mcp-channels-row1740.test.ts`: a real MCP server (stdio, the bundled SDK) that declares the
  capability pushes events; allowlist, `*`, missing capability, disabled server, oversize and rate
  limit; the runtime notification format and escaping; relay first-answer-wins in both orders, and
  unrelayed special approvals.
