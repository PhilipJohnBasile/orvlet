# AG-UI endpoint agents (loopback task sources)

## Goal

A user can register an AG-UI agent endpoint on this computer and carry out an Orvlet task against
it: Orvlet POSTs the run to the endpoint, consumes the AG-UI 1.0 Server-Sent Events stream, validates
every event at runtime against Orvlet's own schema, and renders text, tool calls, reasoning, state
snapshots/deltas and interrupts in the ordinary task timeline. No address other than a loopback one
is ever accepted, and malformed events are reported to the user instead of being rendered.

AG-UI (Agent–User Interaction protocol) agents are HTTP servers the user starts themselves; Orvlet
is the **consumer** (client) of the protocol, never a producer. The event schema in
`packages/shared/src/ag-ui/` is written clean-room from the published 1.0 specification
(`https://docs.ag-ui.com/spec/1.0/`): no third-party AG-UI implementation code is vendored,
copied or adapted, and no new dependency is introduced.

An AG-UI endpoint is the second kind of external agent (`specs/external-agents.md`): it shares the
catalog, the Settings page, the Agent menu, the agent binding, the task timeline and the approval-free
ownership rules of ACP agents, and differs only in transport (HTTP+SSE instead of stdio) and in what
can be answered (see "Interrupts" below).

## Terms

- **Endpoint**: an `http://` or `https://` URL on this computer that accepts `POST` requests with an
  AG-UI `RunAgentInput` body and answers with a `text/event-stream` of AG-UI 1.0 events.
- **Custom entry with `aguiUrl`**: one row of `~/.orvlet/cli/external-agents.json` that carries an
  endpoint instead of a `command`. Exactly one of `command` and `aguiUrl` must be present.
- **Thread**: the AG-UI `threadId` Orvlet mints for a task and keeps in the task's agent binding
  (the same slot the ACP session id occupies for ACP agents); it is how the endpoint keeps the
  conversation's continuity across turns.
- **Run**: one `RunAgentInput` POST and its SSE response; one Orvlet turn is one run.

## Ownership

- **Local Host** (`IExternalAgentService`): unchanged. It lists catalog entries (endpoint entries are
  always listed as available — listing **never** contacts the endpoint, so no network happens on
  Settings or menu open) and writes custom entries after schema validation.
- **Agent runtime of the workspace**: owns the HTTP request, the SSE consumption, the runtime
  validation and the mapping onto the existing `ExternalAgentPort` /
  `ExternalAgentTurnHandlers` / `ExternalAgentTimeline` chain. There is no second task store,
  timeline or event projection: AG-UI updates arrive as ordinary `ExternalAgentUpdate`s.
- **Renderer**: sends only the agent `id`, exactly as for ACP (`specs/external-agents.md`,
  "Ownership"). It never sees the endpoint URL travel over the task protocol; the endpoint is
  resolved on the machine that runs the agent runtime.
- The schema module (`packages/shared/src/ag-ui/`) is pure and side-effect free: URL validation,
  event validation, SSE framing and JSON Patch application perform no I/O.

## The loopback-only rule

An AG-UI endpoint must be on this computer. `validateAguiEndpoint` (`@orvlet/shared/ag-ui`) accepts a
URL only when all of the following hold; anything else is refused with a message that says so in
plain English and names a loopback example:

- it parses as a URL;
- its scheme is `http:` or `https:` (`file:`, `ws:`, and every other scheme are refused);
- its hostname is `localhost`, an IPv4 literal inside `127.0.0.0/8`, or the IPv6 loopback `::1`
  (with or without brackets). Hostnames that *resolve* to loopback (`localtest.me`,
  `127.0.0.1.nip.io`), link-local or private addresses (`192.168.1.5`, `10.0.0.1`), `0.0.0.0`
  (a bind address, not a loopback destination) and any public name are refused — the check is a
  literal one and performs no DNS lookups;
- it carries no user name or password.

The rule is enforced at every gate the URL passes through: when the user saves the entry in Settings
(`customExternalAgentSchema`), when the file is parsed on load (an invalid entry is skipped and
reported in Settings, never rewritten), and again when the task resolves its agent (the
`AguiExternalAgent` port refuses to be constructed with a non-loopback endpoint, so even a
hand-assembled binding cannot make a request). There is no per-workspace consent path and no
override: a non-loopback endpoint is refused, full stop.

## Catalog and Settings

A custom entry is either a command (ACP, `specs/external-agents.md`) or an endpoint:

```json
{ "version": 1, "agents": [
  { "id": "my-graph", "title": "My Graph Agent", "aguiUrl": "http://127.0.0.1:8123/agui" }
] }
```

- The entry schema requires exactly one of `command` / `aguiUrl` and validates the endpoint with the
  loopback rule; `args` and `env` do not apply to endpoints and are not sent to them.
- Settings → Coding agents shows **Add AG-UI endpoint** next to **Add agent**; the form then asks for
  the endpoint URL instead of command/arguments/environment. Nothing here starts, stops, installs or
  probes an agent.
- The Agent menu lists endpoint entries as available and shows the URL where ACP entries show a
  command line.
- The composer's **Use a separate worktree** option is not offered for an endpoint agent, and the
  binding created for an endpoint task always records `useWorktree: false`: Orvlet cannot choose the
  working directory of a process it does not start. The workspace path is instead sent as run
  context (below).

## Transport

One turn is one run, using the AG-UI 1.0 HTTP + SSE binding:

- Orvlet sends `POST` to the endpoint with `Content-Type: application/json`,
  `Accept: text/event-stream`, and a `RunAgentInput` body: `protocolVersion: "1.0"`, the task's
  `threadId` (kept in the agent binding across turns), a fresh `runId`, one `user` message carrying
  this turn's input (text and image parts, including the hand-over text when the task was switched
  to this agent), a `context` entry naming the workspace's working directory, and — when Orvlet
  holds the agent's state from earlier runs — the `state` mirror (below).
- The request carries no credentials and no identifying headers; only the two protocol headers are
  sent. Orvlet's proxy settings are not used: the connection is made directly.
- **Redirects are never followed**: a `3xx` answer from the endpoint is reported as a protocol error
  naming the status, so a loopback endpoint cannot bounce the prompt to another host.
- The response must be `200` with `Content-Type: text/event-stream`. Each SSE `data` frame carries
  exactly one JSON event; multi-line `data` fields join as the SSE grammar specifies, other fields
  (`event:`, `id:`, `retry:`) and comment lines (`: keep-alive`) are ignored, and both LF and CRLF
  framing are read. The stream ends the run with `RUN_FINISHED` or `RUN_ERROR`; a stream that ends
  without either is a truncated run and fails the turn with a protocol error.
- If the POST never gets response headers within the configured timeout (default 30 s), the turn
  fails with a timeout error. Stop (the turn's abort signal) cancels the request at any point and
  the turn ends as cancelled, as for ACP agents.

### Runs that are not this turn's

A producer MAY replay thread history ahead of the requested run. Orvlet renders events only between
its own `RUN_STARTED` (the one whose `runId` equals the `runId` Orvlet sent) and that run's terminal
event; `RUN_STARTED`/`RUN_FINISHED` of other runs and every event before the requested run starts are
validated and discarded without rendering. If the stream ends without the requested run ever
starting, the turn fails with a protocol error that names the missing run id.

## Runtime validation

Every `data` payload is parsed as JSON and then validated against Orvlet's clean-room schema for the
AG-UI 1.0 event union (`packages/shared/src/ag-ui/agui-events.ts`): the discriminator must be one of
the 1.0 event types, each event is a closed object carrying exactly its specified required fields
with their specified types, `timestamp` is an integer inside the JSON-safe range, and the nested
shapes (`Message`, `ContentPart`, `JsonPatch`, `TokenUsage`, run outcomes, `Interrupt`) are validated
where the event carries them.

A payload that is not JSON, is not a valid event, or breaks the event sequence (content for a
message that was never opened, a result for a tool call that never started) is **reported and
dropped**: the turn's timeline receives a notice naming the problem (the first five individually,
then one count), the event's content is never rendered, and the run continues so that later valid
events still show. Invalid events are counted; beyond twenty the run fails with a protocol error
rather than spinning on a broken stream. An oversized frame (over 8 MiB) is reported like any other
invalid event, and a run whose response exceeds the overall byte cap (64 MiB) stops with its own
protocol error.

Events that validate but have no timeline representation — `MESSAGES_SNAPSHOT`, `ACTIVITY_*`,
`SUBAGENT_*`, `STEP_*`, `RAW`, `CUSTOM`, `REASONING_ENCRYPTED_VALUE` — are consumed and skipped;
they are validated like every other event. Their handling is not "trust": none of their fields reach
the task state.

## Event → timeline mapping

Mapping happens in the agent runtime through the existing owners (`ExternalAgentUpdate` →
`ExternalAgentTimeline` → session events + persisted parts), in stream order:

| AG-UI event | Timeline |
| --- | --- |
| `TEXT_MESSAGE_START` / `_CONTENT` / `_END`, `TEXT_MESSAGE_CHUNK` | streamed answer text (text lane) |
| `REASONING_*` message events | streamed reasoning (reasoning lane) |
| `TOOL_CALL_START` / `_ARGS` / `_END` / `_RESULT`, `TOOL_CALL_CHUNK` | a tool row that opens with the parsed arguments when `TOOL_CALL_END` (or `TOOL_CALL_RESULT`) arrives and runs until `RESULT` completes it with the result content; the row's name is the tool name the endpoint reported |
| `STATE_SNAPSHOT` | a synthetic `AgentState` timeline row holding the snapshot (bounded for display) |
| `STATE_DELTA` | the same row kind holding the patch operations and the resulting state |
| `RUN_FINISHED` with an interrupt outcome | an attributed line per interrupt (see below) |
| `RUN_STARTED`, `STEP_*`, `RUN_FINISHED` (success) | nothing rendered; they close/bracket the run |

Tool calls map to the ordinary tool rows with kind `other`: the AG-UI protocol carries no kind, and
Orvlet does not guess one. The tool name shown is the name the endpoint reported.

## State

The port keeps a mirror of the agent's state for the current task:

- `STATE_SNAPSHOT` replaces it wholesale (no merging);
- `STATE_DELTA` applies the RFC 6902 operations to it. A patch that is structurally valid but does
  not apply (a path that does not exist) is reported as a notice, the mirror is dropped, and the next
  run sends no `state`, which lets the endpoint resynchronise with a fresh snapshot;
- the mirror is sent back as `RunAgentInput.state` on later turns so a stateful endpoint sees the
  state it handed over. The mirror lives in the port for the life of the task (it is not persisted;
  after a restart the next run starts without state, which is the same resynchronisation path), is
  bounded in size (a snapshot over the cap is not mirrored), and is displayed truncated.

## Interrupts

An AG-UI run pauses by **ending**: `RUN_FINISHED` with an interrupt outcome carries one or more
`Interrupt` objects (each with an `id`, a `reason`, and usually a human-readable `message`). Orvlet
renders each one in the timeline as an attributed line — `<title> is waiting for input: <reason>` —
and the turn completes normally (`end_turn`); the run itself is closed, as the protocol requires.

Orvlet does **not** answer interrupts: the protocol's answers travel in `RunAgentInput.resume` on a
continuing run, and Orvlet has no surface for collecting them yet. Orvlet never sends `resume`. The
user's next message is an ordinary new run on the same thread; per the protocol, a producer that
still holds the interrupt may reject that run or re-raise the interrupt, which Orvlet renders again.
Tool approvals are not bridged to Orvlet's approval panel: `requestPermission` is never invoked for
an AG-UI run, because Orvlet would have no conformant way to send the answer back. A
`RUN_FINISHED` success that names `pendingToolCallIds` gets a notice saying the endpoint left tool
calls for the application to answer and that Orvlet does not run them.

## Errors

All failures are `ExternalAgentError`s the turn shows as its error, mirroring ACP's taxonomy:

- non-loopback endpoint at resolution time → the endpoint message above (before any request);
- connection refused / DNS-free unreachable endpoint → "Could not reach the AG-UI agent at <url>…"
  (`agent_error`);
- `401`/`403` response or a `RUN_ERROR` whose code or message is auth-shaped → `auth_required`, with
  the same wording as ACP: Orvlet does not sign in for other agents;
- other non-200 responses → `agent_error` naming the HTTP status;
- wrong content type, redirect, invalid events past the cap, truncated stream, missing
  `RUN_STARTED` for the requested run → `protocol`, naming what was wrong;
- no response headers within the timeout → `timeout`.

`RUN_ERROR` ends the run with its message (as `agent_error`); events rendered before it stay in the
timeline.

## Privacy

The endpoint is loopback, so no task content leaves this computer through this feature. No request
carries credentials, device or user identifiers, or product headers; no telemetry, retry loop or
background probe exists (listing the catalog performs no network I/O). The endpoint URL is stored in
the user's own configuration file, written with the same 0600 atomic write as ACP entries.

## Verification

- `packages/shared/test/ag-ui.test.ts`: the loopback rule (accepted and refused addresses, schemes,
  credentials), SSE framing (multi-line `data`, comments, ignored fields, CRLF, chunk boundaries),
  one valid sample per event type plus refusals for unknown types, wrong field types, missing
  required fields and extra members, JSON Patch application and refusal.
- `apps/orvlet-cli/packages/adapters/test/external-agent-agui.test.ts`: a real loopback fixture
  server (`http://127.0.0.1:<ephemeral>`) streaming scripted runs — every event type rendered or
  deliberately skipped, invalid events reported and not rendered, the interrupt outcome, `RUN_ERROR`,
  truncated and wrong-content-type streams, Stop, state snapshot/delta/mirror echo, and the
  loopback rule refusing a non-loopback endpoint before any request is made.
- `packages/services/test/externalAgents.test.ts`: an `aguiUrl` entry saves, lists and edits through
  the loopback rule; a hand-edited remote entry is skipped and reported, and the file is never
  rewritten.
- `apps/orvlet-cli/packages/bootstrap/test/external-agent-agui-binding.test.ts`: resolving a task
  against an `aguiUrl` entry returns the AG-UI port with `useWorktree` forced off, and ACP entries
  are unaffected.
- `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check -- --changed`.
