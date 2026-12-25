# Live session sharing (`/collab`)

## Goal

Let one other person watch a task live from their own browser on the same network (or the same
Tailscale network), comment on it and suggest prompts, without any hosted relay, account or vendor
service. The host decides, per sharing session, whether the guest may also send prompts. The guest
can never answer approvals or questions, stop the task, change its mode, model or settings, or see
secrets.

## Scope

- Allowed for the guest: **read** the shared task (a redacted projection, below), **comment**,
  **suggest a prompt**, and, only while the host has switched on **Let the guest send prompts** for
  this sharing session, **send a prompt** to the settled task. A view-only guest may also hand the
  host one message with up to four files; it is held in the owner's task with Send and Dismiss until
  the host decides (`specs/collab-guest-inbox-row3155.md`).
- Never for the guest: approving, denying or answering anything (tool approvals, questions, plan
  approval, secret-file reads, Computer Use), stopping the task, changing the permission mode, the
  model, the reasoning effort or any setting, other tasks, files, tool output, attachments,
  reasoning, terminals, the model request, cost or the provider. The guest API has no route for any
  of these; a request for one is 404, and a request body with an unexpected field is 400.
- One shared task at a time for the whole app, and up to four guests per sharing session, each
  admitted by its own single-use code (specs/collab-coediting-multi-guest-row1247.md).
- Group conversations (specs/collab-group-conversation-row1477.md): each guest has a role (viewer,
  commenter, contributor); comments form a people thread with `@mentions` and text attachments that
  every participant sees; the AI answers only a contributor's `@AI` message; guest turns are refused
  while the task's memory is on and never get private-memory tools; another Orvlet joins with a
  pinned invitation (`#fp=…&code=…`). "Send prompt" below is the contributor role.

## Starting and ending

- `/collab` in a task's composer (a desktop app command, like `/context`; a CLI or custom command of
  the same name wins) opens **Share this task**. It is not offered in temporary chats or before a
  task exists. The same dialog is reachable from the sharing bar (below).
- The dialog lists this Mac's usable addresses exactly like remote control
  (`specs/remote-control.md`, "Off by default"): **Local network**, **Tailscale** and **This Mac
  only** (loopback, for testing). Wildcard, public and IPv6 link-local addresses are refused, and
  Main accepts only an address this Mac has right now. Port: default 47832, 1024–65535.
- **Start sharing** starts a listener on that one address, creates an invitation (URL, pairing code,
  certificate fingerprint) and shows it. Nothing listens before that.
- The sharing session ends, closing the listener and every open request, when the host presses
  **Stop sharing**, when the window that started it closes, when the task can no longer be read in
  that window, after 8 hours, or when Orvlet quits. Nothing about the session is written to disk:
  the certificate, the key, the code and the guest token live only in Main's memory, so a restart
  never resumes sharing.
- **Remove guest** revokes the guest at once: its token stops working, its open requests end with
  401, and the host can create a new invitation for someone else. **New code** replaces the
  pairing code (the old one stops working).
- Switching on **Let the guest send prompts** applies to this sharing session and this guest only;
  every new session, and every new guest after **Remove guest** or a guest leaving, starts with it
  off.

## Host interface

- **Share this task** (dialog): address and port before sharing; while sharing, the invitation
  (address to open, the 8-character code with its expiry, and the certificate fingerprint to
  compare), the guest (waiting, or its name and when it joined), the **Let the guest send prompts**
  switch, the feed of comments and prompt suggestions (newest last, each with **Copy**), **Remove
  guest**, **New code** and **Stop sharing**.
- **Sharing bar**: while a task is shared, its conversation shows a one-line bar above the composer
  ("Shared with <guest>" or "Waiting for a guest to join", the number of feed entries the host has
  not seen, **Open** and **Stop sharing**). A prompt the guest sent appears in the feed as
  "<guest> sent a prompt".

## Guest page

Served by Main at `/` of the sharing listener (static HTML, CSS and script, no third-party code, no
remote fonts, the same strict content security policy as the remote control page). The co-editing
page `/coedit` is the one exception to "no third-party code": its script bundles Yjs and y-protocols
(MIT, served by Main from the app, never from a CDN; `specs/collab-coediting.md`). Screens:

1. **Join**: the code and a display name (at most 40 characters; default derived from the browser
   like remote control device names).
2. **Task**: the live, redacted conversation, a notice while the task waits for the host
   ("Waiting for the host"), a comment field, a **Suggest prompt** field, and a **Send prompt**
   field only while the host allows it and the task can take one.
3. A clear ended state ("The host stopped sharing." / "The host removed you from this session.").
4. While the host co-edits a file with the guest, the task screen shows **Open the shared file
   (<name>)**, which opens `/coedit` (`specs/collab-coediting.md`).

## Ownership

```text
guest browser ── HTTPS ──> Main (CollabController: listener, TLS, pairing, guest token, grant,
                             feed, rate limits); owns no task state
                                  │ relays the projection and prompt requests
                                  ▼
             renderer of the sharing window (CollabHost) ── conversation lease ──> Local Host ──> agent
```

- **Main** owns the listener, the ephemeral certificate, the pairing code, the guest token (hash in
  memory), the grant, the feed and the latest projection the sharing window reported. It never
  reads agent state or sends agent commands itself.
- **The renderer of the window that started sharing** (`CollabHost`, mounted once per window like
  `RemoteControlHost`) holds a conversation lease on the shared task, routed by
  `workspaceIdentity?.trim() || workspacePath` and the remote session id, and reports the redacted
  projection. A guest prompt is sent by that window through the same `sendText` command the Agent
  Manager and remote control send, with this window's client id, so owner/lease routing, stale-run
  defenses, tool permissions and CommandInbox admission ordering are unchanged.
- The Local Host, the agent runtime and the protocol are unchanged.

## Redacted projection

Built by the sharing window from the live conversation snapshot (the remote control projection
without its pending-request details), then redacted:

- user and assistant text (plain text, each at most 8000 characters, the last 80 rows), the task
  title and every tool subject pass `redactExportText` (the conversation export redaction:
  credentials, tokens, private keys, API keys, home-folder paths);
- one line per tool call: tool name, redacted short subject, status;
- the task status, and `waitingForHost: true` while an approval or question is pending, with no
  title, subject, options or interaction id;
- never: reasoning, tool output, attachments, file contents, the model, the mode, costs, the
  project path.

## Transport and security

The sharing listener reuses the remote control transport modules (`packages/desktop/src/main/
remoteControl/`): self-signed TLS certificate generation, the pairing code (single use, 5 minutes,
per-source lockout after 5 wrong codes, the session's code ends after 20), the bearer token format
and constant-time hash check, the per-source rate limiter, and the `Host` / `Origin` /
`Sec-Fetch-Site` checks (421 / 403, no CORS; a request target that is not a valid URL is 400). It is a separate listener with its own port and
certificate, so sharing needs neither remote control nor a paired device, and a remote control
device token is not a guest token (and the other way round).

- The certificate is generated per sharing session and never stored; its SHA-256 fingerprint is
  shown to the host (and in the URL fragment `#fp=` for pinning clients) to compare. A guest's
  browser warns about the certificate and does not check the fingerprint itself; the dialog tells the
  host that the guest must compare it by hand (`specs/collab-coediting.md`, "The guest's browser and
  the certificate").
- API bodies are JSON, at most 16 KiB, strictly validated. Comments at most 2000 characters,
  suggestions and prompts at most 4000. At most 30 posts per minute from the guest.
- Every guest action is logged in Main's log with the action and outcome only (never text).

## HTTP API

All under `https://<address>:<port>/api/v1/`, bearer token unless noted.

| Method and path | Purpose |
| --- | --- |
| `POST join` (no token) | `{ code, name }` → `{ token, guest }`; 401 wrong code, 409 the session is full (four guests; no token is issued), 410 no, spent or expired code, 429 locked out |
| `GET view?after=<version>` | `{ version, task, feed, canPrompt, ended }`; waits up to 25 s for a newer version |
| `POST comment` | `{ text }` |
| `POST suggest` | `{ text }` |
| `POST prompt` | `{ text }` → `{ outcome: "done" \| "refused" \| "stale" \| "failed", message? }`; refused unless the host allows prompts |
| `POST inbox` | `{ text, files? }` → `{ ok: true, held: true }`; held for the owner's Send/Dismiss (`specs/collab-guest-inbox-row3155.md`) |
| `POST leave` | ends the guest's access |
| `GET doc?after=<seq>` | co-editing messages from the host (`specs/collab-coediting.md`) |
| `POST doc` | `{ docId, messages }` co-editing messages to the host; 409 when no file is shared |

## Authorization of a guest prompt

Checked twice: Main refuses unless a guest is joined with a valid token, the grant is on and the
session is running; the sharing window then re-checks the grant it last received and the live
snapshot (no pending interaction, no running turn, the task accepts a follow-up) before it sends.
A prompt while the task is busy is `refused` ("The task is busy. Suggest the prompt instead.").
Nothing is retried automatically; a window that does not answer within 20 s is `failed`.

- **Only in a mode that asks.** A task the host has in **Edit automatically** or **Full access** does
  not take guest prompts (`refused`, "The host's task changes files without asking, so it does not
  take guest prompts. Suggest the prompt instead."), because the guest's words would then act on the
  host's Mac without the host being asked. The same rule as messaging channels
  (`specs/messaging-channels.md`). The mode is not changed.
- **Untrusted text.** The guest is not the Orvlet user. The task receives the prompt as
  `Prompt sent by a guest of live session sharing.` followed by the guest's name and text inside
  the agent's untrusted-content block (`wrapUntrustedText("collab_guest", …)`, so the text cannot
  close the block or pose as harness text) and a reminder that it cannot change the mode, the model,
  settings, rules or approvals (`buildCollabGuestPromptText`, `packages/ui/src/collab/collabProjection.ts`).
  The host's feed shows the text as the guest typed it.

## Failure semantics

- The listener cannot start (address gone, port in use): the dialog shows the error; nothing listens.
- The chosen address disappears: sharing ends with "The network address went away."
- A request with an unknown or revoked token: 401, and the guest page shows the ended state.

## Verification

- `tests/collab.test.ts`: pairing (join with the code, single use, wrong code, lockout),
  permission boundaries (no approve/deny/answer/stop/mode/model route, strict bodies, prompts
  refused until granted and after the grant is withdrawn), revoke (token refused, open long-poll
  ends, a new code works), stop and quit (listener closed, nothing persisted), header checks, and the
  redacted projection (credentials and home paths removed, pending approvals reduced to
  `waitingForHost`, no tool output or reasoning). All listeners bind `127.0.0.1` through a
  test-only interface list, so no Local Network prompt appears.
- `packages/ui/test/collab.test.ts`: the sharing window's check of a guest prompt (grant, pending
  request, running turn, refused in Edit automatically and Full access) and the untrusted wrapping
  (a forged closing tag or harness tag stays inside the block).
- Held guest requests (`specs/collab-guest-inbox-row3155.md`): the view-only upload route, its
  limits and the task's Send/Dismiss owner are verified by the row 3155 tests named there.
- Real app (isolated profile, This Mac only): `/collab`, start sharing, join with a scripted client,
  comment, grant and send a prompt, remove the guest, stop sharing; what was not exercised is
  reported as such.
