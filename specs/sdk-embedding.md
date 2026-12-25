# SDK embedding

Programs embed the Orvlet agent through two SDKs that talk to the real agent runtime; neither loads
the runtime into the host process:

- Node.js / TypeScript: `sdk/node` (`@orvlet/sdk`), specified in
  [headless-server.md](headless-server.md) ("Node SDK"). `OrvletAcpClient` starts `orvlet acp` and
  exposes sessions, streamed turns, modes, profiles and an approval handler (deny by default);
  `OrvletServeClient` drives a running `orvlet serve` over its HTTP API.
- Python: `sdk/python`, specified in [python-sdk.md](python-sdk.md).

The Node SDK can keep an embedded agent's sessions in the program's own store or database
([sdk-session-storage.md](sdk-session-storage.md)) and pass in-code skills and subagents with
declared skill inheritance for a session ([sdk-inline-skills.md](sdk-inline-skills.md)).

Both keep workspace containment, tool approvals, the command sandbox and provider configuration in
the agent runtime. A user-owned web application can also embed the agent conversation UI with host
permissions (`OrvletEmbedHost` and the sandboxed chat frame), specified in
[embedded-chat-ui.md](embedded-chat-ui.md). The Node package's distributable tarball, its offline install check and the
owner-only registry publication are specified in headless-server.md ("Node SDK distribution"). The earlier in-process simulation described here before 2026-09-29 was removed.

Programs can also start turns with handles, set per-run caps, read typed results and tool display
metadata, register in-process hooks, defer tool decisions, follow the background-task tree, control
MCP servers of a running session, introspect and isolate a session, and use the session catalog
without an agent: [sdk-host-control.md](sdk-host-control.md).

## Prewarmed agent process

Starting `orvlet acp` and its `initialize` handshake is most of a first turn's wait. A program can
start that process before it knows the folder or the session, and bind it later (ledger row 1871):

```ts
const spare = await prewarmAgent({ command, env });           // process + handshake, no folder yet
// ... later, when the user picks a folder:
const { client, sessionId } = await spare.claim({ cwd, agentProfile, permissionProfile, mcpServers,
  skills, agents, approvalHandler });
```

- **At prewarm time** (process-level, cannot change afterwards): `command`, `env`, `cwd` of the
  process, `stderr`, `sessionDatabase`, `sessionStore`, `clientName`.
- **At claim time** (per session): the session's absolute folder, `agentProfile`, `permissionProfile`,
  `mcpServers`, in-code skills and agents (`specs/sdk-inline-skills.md`) and the `approvalHandler`.
  Until it is claimed, a spare answers no approval (deny by default). The folder-scoped runtime,
  tool approvals, sandbox and workspace containment start with the session, exactly as for
  `OrvletAcpClient.start()` followed by `newSession()`; a claim never widens anything.
- A spare is claimed once (a second claim is refused). `spare.close()` ends an unclaimed spare;
  `closeUnclaimedSpares()` ends all of them; `unclaimedSpareCount()` counts them.
- **Exit:** a spare does not keep the host program alive (its process and pipes are unreferenced
  until claimed), and every unclaimed spare's process group is ended by a synchronous `exit` hook.
  The parent-death watchdog still ends the agent if the host is killed without running handlers.
- A failed claim closes the spare's process and rejects; the caller prewarms another.

Tests: `sdk/node/test/prewarm-row1871.test.ts` (real child processes speaking ACP on stdio through a
fixture agent with a slow `initialize`: claim is much faster than a cold start, the session carries
the folder and per-session options, the approval handler is bound at claim and denies by default,
single claim, close, close-all, and an unclaimed spare gone after the host exited by itself) and
`sdk/node/test/prewarm-real-agent-row1871.test.ts` (the real `orvlet acp` bundle with a scripted model
on 127.0.0.1 and an isolated HOME: a spare is claimed for a folder, answers a prompt through the model,
and opens its session faster than a cold start).

## Client protocol methods, negotiation, verbatim prompts and trace context

`OrvletAcpClient` exposes the `_orvlet/...` client-protocol methods of
[client-protocol-extensions.md](client-protocol-extensions.md) as typed groups (`client.protocol.fs`,
`.commands`, `.resources`, `.config`, `.plugins`, `.pageTurns`) and `client.onNotification(method,
listener)`. `start` takes `experimentalApi`, `optOutNotifications` and `requireMethods`;
`client.serverCapabilities` and `client.supports(method)` report what the server offered, and a method it
did not offer raises `OrvletUnsupportedMethodError` (`unsupported_method`, `experimental_opt_in_required`
or `server_too_old`) without being sent. `client.prompt(sessionId, input, onUpdate, { verbatim,
traceContext })` delivers the text exactly as written (no `@path`, `!command` or slash-command
expansion, no automatic attachments) and carries the caller's W3C trace context: the active
OpenTelemetry span of the host program (read from the global OpenTelemetry API object, no
dependency on it) unless `traceContext` overrides it or is `false`. Tests:
`sdk/node/test/client-protocol-rows1932-1863-1886.test.ts`.

## Permission callback

`OrvletAcpClient`'s `approvalHandler` receives every pending tool request of its sessions (ledger
row 1751). The agent sends the facts in `session/request_permission` under
`_meta["orvlet/permission"]` (`permissionRequestMeta`, `bootstrap/src/acp/permission-bridge.ts`), and
the SDK exposes them on `PermissionRequest`:

- `requestId` (the runtime's request id, stable for the request), `toolName`, `input` (also
  `rawInput`), `reason`, `toolCallId`, `title`, `kind`, `options`;
- `subagent` (`agentId`, `agentType`, `description`, `childSessionId`) when a subagent made the call,
  including one running in the background: its requests go through the parent session's broker;
- `mcpServer` for an MCP tool (`mcp__<server>__<tool>`);
- `suggestedRules`: the permission updates an "always" option would store;
- `hints`: `declineByDefault` (a secret file, leaving the sandbox, an account step, a plugin change
  or critical risk), `allowAlways` (false when the request can only be answered once) and
  `editableInput`.

The handler returns an option id, `null` (deny), a decision object or `DEFER_PERMISSION`:

- `{ behavior: "allow", optionId?, updatedInput? }`: without `optionId` the Allow once option. An
  `updatedInput` is sent as `_meta["orvlet/updatedInput"]` and accepted only with Allow once; the
  runtime validates it against the tool's schema and checks it again (deny rules, private state,
  deny-read rules, outside folders) before it runs, and a new ask about the edited input goes to the
  same handler.
- `{ behavior: "deny", message? }`: the Deny option; the message reaches the model with the denial.
- `DEFER_PERMISSION`: answer later, out of band, with `client.respondToPermission(requestId,
  answer)`, which returns false when nothing waits under that id (already answered, withdrawn or
  unknown).

With no handler every request is denied (`denyAll`). A deferred request nobody answers is withdrawn
when the agent's approval timeout ends (`$/cancel_request`), and the runtime denies the call; it
never waits forever. Closing the client denies every waiting request.

## Node ACP permission cancellation

`OrvletAcpClient` owns the correlation for each agent-to-client permission request. If the agent
sends `$/cancel_request` for a pending `session/request_permission`, or the agent process exits,
the SDK aborts the `PermissionRequest.signal`, stops waiting for the user-supplied approval handler,
and discards its eventual result. It sends no response for a withdrawn request, so a late UI
decision cannot approve a tool call after the agent has timed it out or cancelled its turn. A
handler may listen to the signal to dismiss its own UI; handlers that ignore it still cannot answer
the cancelled request.

## ACP protocol failure and startup cleanup

The Node SDK owns its pending request correlations and permission-handler signals. ACP stdout is
untrusted protocol data: malformed JSON or JSON-RPC envelopes, malformed session updates, and
malformed permission requests terminate that SDK connection with a generic `OrvletAcpError`
(code -32600). The error never contains the received line, prompt, credential or permission input.
All pending SDK requests reject, all pending permission signals abort, and late approval decisions
are discarded. The client closes its existing child process through its existing watchdog and
shutdown path; it never retries or replays requests. The embedding program remains alive.

If initialization rejects, `start()` closes the child before rethrowing the original error.
`close()` is idempotent while termination is pending, rejects outstanding calls immediately, and
prevents new requests or approval responses during shutdown. Existing valid protocol messages,
normal cancellation, deny-by-default approvals and process-group ownership remain unchanged.
