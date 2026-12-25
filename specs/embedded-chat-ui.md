# Embeddable agent conversation UI with host permissions (row 1520)

## Goal

A user-owned application can put an Orvlet agent conversation inside its own web page: streamed
messages, tool displays, attachments, sessions that can be resumed, cancellation and explicit
approval handoff. The conversation is driven by the real agent runtime (`orvlet acp`) through the
public Node SDK (`@orvlet/sdk`, [sdk-embedding.md](sdk-embedding.md)). The embedded UI is treated
as untrusted: it cannot read the host's credentials and cannot grant itself any permission.

There is no hosted component. The SDK has no runtime dependencies, the UI is a plain browser module
shipped in the same package, and nothing contacts a service other than the host application's own
origin. No proprietary hosted chat kit is used or needed.

## Parts and ownership

| Part | Where it runs | Owns |
| --- | --- | --- |
| Agent runtime (`orvlet acp`) | Child process of the host backend | Turns, tools, tool permissions, command sandbox, session storage |
| `OrvletEmbedHost` (`@orvlet/sdk`) | Host backend (Node) | The capability policy, the current session, pending approvals, the stored session identities |
| Host page with `mountOrvletChatFrame` (`@orvlet/sdk/chat-frame`) | Host application's own page | The sandboxed frame, the message port, relaying to the backend, the host's own approval UI |
| Chat UI (`@orvlet/sdk/chat-ui`) | Sandboxed frame | Rendering only; it holds no credential and decides nothing on its own |

`OrvletEmbedHost` is the only authority for what the embed may do. It is built from an
`OrvletAcpClient` and a **policy** written by the host application, never by the embed:

```ts
interface OrvletEmbedPolicy {
  cwd: string;                      // absolute folder of the conversation
  workspaceIdentity?: string;       // stored identity; defaults to cwd
  agentProfile?: string;            // passed to session/new; the embed cannot change it
  permissionProfile?: string;       // passed to session/new; the embed cannot change it
  approvals: "host" | "embed" | "deny";
  attachments: false | { maxCount: number; maxBytes: number };
  sessions: "single" | "resume";    // "resume" lets the embed list and reopen stored sessions
  cancel: boolean;
  showToolInput: boolean;           // whether tool input previews reach the embed
}
```

The session identity of a stored record is `workspaceIdentity?.trim() || cwd`. A session is listed
or resumed only when its stored identity equals the policy's identity; a matching path alone never
merges two identities.

## Embed protocol (version 1)

The embed sends requests `{ id, method, params }` and receives responses `{ id, ok, result }` or
`{ id, ok: false, error: { code, message } }`, and events `{ event, data }`. Messages are validated
at runtime; unknown keys are refused.

| Method | Params | Allowed when |
| --- | --- | --- |
| `hello` | none | always; returns the protocol version, the granted capabilities and the current session |
| `session.new` | none | always |
| `session.list` | none | `sessions: "resume"` |
| `session.resume` | `{ sessionId }` | `sessions: "resume"` and the id is a stored record of this identity |
| `prompt` | `{ text, attachments? }` | a session is open and no turn is running |
| `cancel` | none | `cancel: true` and a turn is running |
| `approval.answer` | `{ approvalId, optionId }` | `approvals: "embed"`, the approval is pending and the option was offered to the embed |

Every other method is refused with `undeclared`. Disallowed calls are refused with `not_permitted`,
malformed params with `invalid_params`, a stale approval with `not_pending`, a second prompt with
`busy`, and a missing session with `no_session`. The host's `onRejected({ method, code })` callback
receives each refusal without its params, so no prompt text or attachment content is logged.

There is no method to change the mode, the agent profile, the permission profile, the folder, the
MCP servers or the policy, and no method that returns configuration, environment or credentials.

### Events

`session` (`sessionId`, `resumed`), `history` (a replayed update while a stored session is
reopened), `update` (a streamed update), `approval`, `approval_resolved`, `turn_end`
(`stopReason`) and `error` (a generic message). Updates are reduced to what the UI renders:

- `agent_message_chunk`, `agent_thought_chunk`, `user_message_chunk`: `{ text }`.
- `tool_call`, `tool_call_update`: `{ toolCallId, title, kind, status, input?, output? }`. `input`
  is a JSON preview of the tool's raw input (at most 2,000 characters) and only when
  `showToolInput` is on. `output` is the text of the tool result or the path and new text of a diff
  (at most 4,000 characters).
- `plan`: the entries' text and status.

Other ACP updates (usage, mode, title) are not forwarded.

### Attachments

`attachments` entries are `{ name, mimeType, text }` for text or `{ name, mimeType, data }` (base64)
for PNG, JPEG, GIF or WebP images. The host refuses more than `maxCount` entries, an entry whose
decoded size exceeds `maxBytes`, other image types and names with path separators or control
characters. Text becomes an ACP `resource` block (`attachment:///<name>`), an image an ACP `image`
block; the runtime treats both as user-supplied context ([acp.md](acp.md), "Prompt turn").

### Approval handoff

Every runtime permission request reaches the host through the `OrvletEmbedHost` approval handler.

- `approvals: "host"`: the host's own callback decides. The embed receives an `approval` event with
  the title, kind and `decidedBy: "host"` but no options, and any `approval.answer` is refused with
  `not_permitted`. The host's decision can be any option the runtime offered.
- `approvals: "embed"`: the embed receives the request with only the runtime's `allow_once` and
  `reject_once` options. Options that persist a rule (`allow_always`) are never offered to an embed,
  because accepting one would let the embed grant itself a lasting permission. The answer must
  name a pending approval of the current session and an offered option.
- `approvals: "deny"`: every request is answered with the runtime's deny option.

When the runtime withdraws a request (cancellation, timeout or agent exit), the embed receives
`approval_resolved` with `outcome: "withdrawn"` and later answers are refused with `not_pending`.
The SDK never answers a withdrawn request ([sdk-embedding.md](sdk-embedding.md)).

### Sessions

`session.new` starts a runtime session with the policy's folder and profiles and stores
`{ sessionId, cwd, workspaceIdentity, createdAt, updatedAt, title? }` through the host's
`EmbedSessionStore`. `fileEmbedSessionStore(path)` keeps the records in one JSON file written
atomically with mode 0600.

`session.resume` is **transactional** across both `OrvletEmbedHost` and the embedded chat UI so the
host and frame can never diverge on a failed switch:

- `OrvletEmbedHost` reopens the stored session with ACP `session/load` and stages reduced replay
  updates in a bounded buffer (up to 10,000 events and 8 MiB, retaining the newest entries if a
  session exceeds the cap) without mutating `currentSessionId` or emitting `session` / `history`
  events until `loadSession` resolves.
- On success, `OrvletEmbedHost` commits `currentSessionId`, emits `session` (`resumed: true`) and
  the staged `history` events in order before returning the `{ ok: true, result: { sessionId } }`
  response; the restrictive profiles stored with the session stay in force ([acp.md](acp.md),
  "Sessions").
- On failure (including a failure after one or more replay updates were emitted by `session/load`),
  `OrvletEmbedHost` discards the staged buffer, emits no `session` or `history` events, leaves the
  previous `currentSessionId` active, and returns `{ ok: false, error }`.
- In the sandboxed frame (`@orvlet/sdk/chat-ui`), starting a session switch disables prompt input
  and session controls while in flight and stages any `session` (`resumed: true`) and `history`
  events for the pending target until the `session.resume` response succeeds. If `session.resume`
  fails, staged events are discarded and the previous session's visible transcript, status, and
  active `sessionId` remain intact so subsequent prompts route to the same session the host holds.

## Browser isolation

`mountOrvletChatFrame({ container, frameUrl, transport, onApproval? })` creates an `<iframe
sandbox="allow-scripts">` without `allow-same-origin`, so the embed runs in an opaque origin: it
cannot read the host page's DOM, cookies or storage, and requests it makes carry no host cookies.
After the frame loads, the host page sends it one end of a `MessageChannel`; the embed accepts only
the first port that comes from its parent. The host page listens only on its own end of that port,
so other frames cannot speak for the embed. The host page relays requests to its backend through
the host's `transport` and passes only embed events into the frame; host-only events (the host
approval request) go to `onApproval`.

The frame document must be served with
`Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'`.
The frame's opaque origin loads the chat UI module in CORS mode, so that one public, data-free
script is served with `Access-Control-Allow-Origin: *` (`EMBED_SCRIPT_HEADERS`). The chat UI renders
model and tool text with `textContent` only, never as HTML.

The host backend keeps its own credentials and the page token that authorizes the relay. The
sample application refuses relay requests without that token or from another `Origin`.

## Sample host application

`sdk/node/examples/embedded-chat` is a separate Node program (its own `package.json`, no build
step) that installs the packed `@orvlet/sdk` tarball and uses only its public exports. It serves
its page, the frame document and the SDK's browser modules, relays `/embed/rpc` and
`/embed/events` to one `OrvletEmbedHost`, shows host approvals in its own dialog outside the frame,
and keeps stored session identities in `sessions.json` in its data folder. Configuration is read
from the environment (`EMBED_CWD`, `EMBED_DATA_DIR`, `EMBED_APPROVALS`, `ORVLET_CLI`, `PORT`).

## Verification

- `sdk/node/test/embed-resume-transaction.test.ts`: transactional `session.resume` across both
  `OrvletEmbedHost` and `startOrvletChat` (`chat-ui.ts`), covering a failed A -> B resume after
  initial replay updates (host and frame stay on session A and route the next prompt to A) and a
  successful A -> B resume (replayed history renders and routes the next prompt to B).
- `sdk/node/test/embed-host.test.ts`: `OrvletEmbedHost` against the real CLI bundle, scripted model
  on 127.0.0.1, isolated HOME: streaming, attachments reaching the model, host, embed and deny
  approval modes, refused self-granting and forged answers, cancellation with a pending approval,
  stored identity (a record with the same folder but another identity is neither listed nor
  resumed) and resume in a new agent process.
- `sdk/node/test/embedded-chat-sample.test.ts`: packs the SDK, installs it into a copy of the sample
  application offline, starts the sample against the real CLI and drives its page in Electron's
  Chromium (in-memory session, isolated profile, mock keychain): start, stream, attachment, tool
  display, host approval, cancel with a pending approval, restart and resume, a hostile embed served
  through the real frame that probes the isolation, relay refusals, and only loopback requests to
  the sample's own origin.
- Real small local model (opt-in, `ORVLET_EMBED_REAL_MODEL=1`): `sdk/node/test/embed-host-model.test.ts`
  and the second case of `embedded-chat-sample.test.ts` run the same flows against the release Orvlet
  Engine serving an MLX model already on the machine (`sdk/node/test/support/realModel.ts`).

Local OpenAI-compatible providers hold back the first 256 characters of each answer to detect a
bare `</think>` (`think-tag-reasoning.ts` in the CLI adapters), so a short answer reaches the embed as
one update and longer answers stream after that window. Scripted tests that check streaming use
answers longer than the window. The runtime's background memory extraction also sends tool-offering
requests; the scripted tests answer it separately so it never takes a step meant for the
conversation (`sdk/node/test/support/conversationModel.ts`).
