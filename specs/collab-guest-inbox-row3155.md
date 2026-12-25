# Guest question inbox on a view-only collab share (row 3155)

> Builds on live session sharing (`specs/collab.md`) and the group roles
> (`specs/collab-group-conversation-row1477.md`). A view-only (`viewer`) guest can hand the host
> one message with up to four files; the host decides whether it enters the task. Main owns the
> HTTPS transport and its short-lived upload staging; the task's Local Host owns the held request
> and its disposable held copies. Main never owns task or session state, and a guest never gains
> command, approval, model or tool authority.

## Goal and exact boundary

A connected guest of a `/collab` share, including a guest whose role is `viewer`, may submit one
request at a time:

- a text message of at most 4,000 characters (trimmed, non-empty);
- at most four files with a combined decoded size of at most 10 MB;
- an image file is accepted only as PNG, JPEG, GIF or WebP. The declared media type and the file's
  magic bytes must agree, and any other image type is refused. Non-image files are allowed.

The request is held for the host. It does not enter the conversation, start a turn, change a
setting or reach a model until the host presses **Send**. While held, the owner's task shows one
**Held guest request** card with the guest's name, text, file names and sizes, **Send** and
**Dismiss**.

- **Send** hands the message to the task through the existing task service prompt path, so the
  task's *current* permission mode, model and runtime CommandInbox admission order are unchanged.
  The Host adds the guest text as untrusted content and applies the existing transport-private
  memory tool denylist. No mode, model, reasoning effort, fork, revert, file-open or approval
  action exists on the guest route.
- **Dismiss** removes the request and deletes its held copies.
- **Ending the share** (Stop sharing, window close, 8-hour limit, vanished address, quit, guest
  removal) removes that session's held requests and deletes their held copies.
- At most 20 MB of held files may wait in one owner's task inbox. A new request that would exceed
  it is refused before it is held.
- Held files are new disposable copies created by the inbox owner. The inbox never deletes the
  user's picked files, a workspace file, an original upload path or any file outside its own
  directory.

A guest still cannot approve or answer an approval or question, stop the task, change the mode,
model, reasoning effort or any setting, write to the people thread as a viewer, ask the AI as a
viewer, fork, revert, open a file, read another task or use a tool. Existing native approvals are
answered only by the owner in the owner's window; the guest API has no route for them.

## Ownership and event order

### Repair invariants (2026-11-08)

The production desktop platform forwards upload, cancel and result operations from preload.
The sharing window stages every file through the workspace's existing
`promptAttachmentTransferService` before calling hold. Its returned owner-native reference,
not Main's path, crosses to the remote inbox. The remote service collection exposes the remote
inbox owner and the existing desktop-to-owner transfer adapter together. Each operation includes
the exact workspace identity, remote session, task and share/request/file IDs. After hold (or
failure) the relay cleans up transfer staging; the inbox keeps its own disposable copies.

File-bearing held guest prompts upload bytes with the existing V4 attachment begin/chunk/commit
protocol and send attachment refs with `sendText` through CommandInbox, including its session
gate and `askRunAdmission`. Text takes the same command path. The inbox supplies neither mode
nor model. A held record keeps one command ID across explicit retries and leaves the held set
only after an accepted command ACK; transport failure or admission refusal keeps it retryable.
No automatic retry is added. A lost ACK can be retried with the same command ID without another
turn. Send retains held quota while awaiting that decision.

The Host task adapter uses one private, lazy trusted-host-relay connection facade for held-request
uploads and their `sendText` commands. This is the existing transport facade, not a new approval
or task owner. Its connection identity stays stable across explicit retries, and the adapter
disposes it before the base agent service during Host shutdown. Bare attachment calls remain
untrusted and refused; caller-supplied connection fields never establish upload authority.

The guest composer is one stable DOM form across view polls. Text, selected File objects,
selection, status and the in-flight lock survive updates. Submission locks all inputs, checks
the successful `held` response, and only then clears the draft. Failure retains it.

Every unsuccessful Main hold relay, including timeout, emits a correlated cancellation before
discarding staging. Cancellation is fenced by share/request/task identity at the Host, including
when it arrives before hold. Host cancellation deletes a held record or prevents a late hold;
it never retracts an already admitted Send. Main continues to own transport only.

```text
guest browser ── HTTPS POST /api/v1/inbox ──> Main CollabController
                                               owns: token/role check, strict JSON limits,
                                               session staging files and the hold relay
                                                    │ CollabInboxUpload (paths, metadata)
                                                    ▼
                              sharing window (CollabInboxOwner)
                                owns: relay only; no task state
                                                    │ existing owner-routed attachment transfer, then workspace hold
                                                    ▼
                              Local Host CollabInboxOwner service
                                owns: the held request records and held copies for one task
                                                    │ on Send: IOrvletTaskService.sendPrompt
                                                    ▼
                              existing task owner, CommandInbox, current permission mode
```

- **Main** owns the listener, guest identity and role, the request/response transport, and a
  per-session upload staging directory. It writes each upload to a new random file, passes only
  those paths to the sharing window, and deletes the staging files after the window answers, on a
  failed/timed-out relay, on guest removal and on session end. It cannot delete a path it did not
  create.
- **The sharing window** (`CollabInboxOwner`, mounted once for the sharing window) checks again
  that the upload belongs to the session it owns and the task in its conversation scope, then
  calls that workspace's Local Host inbox service. Results go back to Main by `requestId`; a
  result from another window, a stale session or an unknown request is ignored.
- **The task's Local Host** (`CollabInboxOwner` service, one instance per Host) is the single
  owner of held requests, partitioned by exact task scope
  (`workspaceIdentity?.trim() || workspacePath`, remote session id and task id). It copies the
  owner-native staging bytes into new files under its own cache directory before acknowledging a hold. It
  enforces the file, image, request-size, text and 20 MB held-total limits. It deletes only paths
  it created.
- **Send** rechecks the exact session, task scope and file identity, copies nothing from a guest
  path after admission, and calls the existing `IOrvletTaskService.sendPrompt` with the held
  files as V4 artifact references after begin/chunk/commit uploads. That service keeps its existing owner/lease routing,
  stale-run defenses, tool permissions and CommandInbox admission. The inbox never supplies a
  permission mode, model selection, fork, revert or approval answer.

## Held request record

A held record contains only: request id, sharing session id, authenticated guest id and display
name, text, task scope, received time, file id, display name, media type, byte count and the
Local-Host-owned path. The owner-visible view omits every path. Text and file names are rendered as
plain text; no value is inserted as HTML.

## Send semantics

- Send is accepted only while the record is held. A second concurrent Send returns the same
  in-flight result or `busy`; it never starts a second task prompt.
- The text is wrapped as `collab_guest` untrusted content with a reminder that the guest is not the
  user and cannot change permissions, mode, model, settings, rules or approvals. The existing
  private-memory tool denylist is applied for that turn.
- The file attachments are ordinary image/file prompt attachments (no executable content, no
  workspace path). Once the prompt path accepts the request, the record is no longer held; its
  copies become forwarded prompt attachments and are not deleted by sharing end. A no-op ACK
  is not admission and leaves the request held.
- If the task service rejects or throws, the record returns to held and the owner may retry. No
  automatic retry exists.

## Race and failure semantics

| Event | Required behavior |
| --- | --- |
| Upload parse or copy failure | Main deletes its partial staging directory and answers 400/415/413; no held record exists. |
| In-flight Stop sharing / window close / quit | Main resolves every pending hold as failed and deletes staging; the sharing window ends the session in the inbox owner, which deletes held records and copies. A hold that races ahead of cleanup is deleted by the serialized end-share operation. |
| Dismiss during Send | The record is first marked sending; Dismiss then answers busy and does not delete files the task may be reading. Once Send fails, the record is held again. Once Send succeeds, the record is gone. A Dismiss that wins first makes the later Send stale. |
| Double Send | Serialized by the owner record: one task prompt, one result. |
| Size overflow | Declared and decoded sizes are both checked; per-request, per-file and the 20 MB held total are rechecked while the owner holds the operation lock. Main also refuses a body larger than the request limit. |
| Client disconnect before the result | Main aborts the relay, deletes staging and asks the sharing window to cancel that request id. A cancellation that arrives before the hold completes is applied as soon as it does. The guest response is not used. |
| Owner replacement / new share | Every request is keyed by the immutable sharing session id and exact task scope. A new share has a new session id; old records are ended and deleted, and a late hold or Send from the old session is stale. The existing window-close/reload rule ends the old share. |
| Guest removed or leaves | The sharing window removes that guest's held records (the same `retainGuests` cleanup used for co-editing) and deletes their copies; pending uploads for that guest fail and their staging is deleted. |

## HTTP API

`POST /api/v1/inbox` (guest bearer token required) is the only new route.

```json
{
  "text": "Please check this screenshot",
  "files": [
    { "name": "screen.png", "mediaType": "image/png", "dataBase64": "..." }
  ]
}
```

- Body: JSON, strict schema, at most four files, decoded request total at most 10 MB; the request
  body limit is the base64 of that limit plus a small JSON allowance. An unexpected field is 400.
- The route is allowed for every connected role, including `viewer`; it does not grant the other
  guest routes. Commenter and contributor may use it too.
- `200 { ok: true, held: true }` after the Local Host owned the request. `400` invalid,
  `413` too large or held inbox full, `429` the existing post rate limit, `503` the sharing window
  or Local Host could not take it, `401` not connected.
- Answers are JSON and carry the same no-store, no-sniff, no-referrer, frame-deny and CSP headers
  as the other guest routes. No path or token is logged; only the action, outcome and byte count.

## Guest page

The guest page (`/`) gains **Send a request to the host** for every role, including `viewer`. It
offers a text field and a file picker (at most four files, 10 MB total, image types named in the
page), shows the limit in words, and after acceptance says the request is waiting for the host.
It has no Send-to-AI, approval, model, fork, revert or open-file control. The page builds file
base64 locally and posts only to the session's own listener; there is no third-party code, remote
font, hidden retry or background request.

## Owner interface

The sharing bar in the owner's task shows a **Held guest requests** section while requests exist.
Each card states that the text is from a guest, shows the files, and offers **Send** (with the note
that it runs under the task's current permission mode) and **Dismiss**. Buttons show progress and
ignore repeat clicks while an operation runs. Errors are plain English; no guest-controlled text is
used as a label or HTML.

## Persistence and privacy

Nothing about a share, a held request or its files is persisted across a restart. Main's staging
and the Local Host held/forwarded files are cache data, created with owner-only permissions
(`0700` directories, `0600` files) and removed as described above. No content is written to the
sharing session record, the task transcript or a log. Guest text, file names and bytes never enter
a Main log line.

## Verification

- `tests/collab-inbox.row3155.test.ts`: real controller and HTTPS listener on loopback; viewer
  role can post an inbox request, other guest routes stay refused, a window relay holds it,
  strict-body and size/image limits, staging removal after hold/failure, revoke, stop and
  in-flight cancellation; request data never appears in the feed or the shared view.
- `packages/services/test/collabInboxOwner.row3155.test.ts`: real temporary directories; held
  copies, 10 MB/4 file/20 MB limits, PNG/JPEG/GIF/WebP magic checks, Dismiss and end-share deletion
  without touching unrelated original files, Send once, Send/Dismiss race, file change after hold,
  owner session replacement, guest retention and the task prompt carrying no mode/model/fork
  authority.
- `packages/ui/test/collabInbox.row3155.test.tsx`: the mounted owner panel lists a held request and
  calls Send/Dismiss with the exact session and task scope; the window relay reports held/failed,
  applies a cancel that races a hold, and never posts for another session.
- Guest page asset assertions cover the viewer form, the limits and the `/api/v1/inbox` route.
- `tests/collab-inbox-repair.row3155.test.ts` mounts the actual guest asset in a DOM and drives
  successive view polls while editing, uploading and receiving refusal/acceptance. It also calls
  the actual desktop factory against a preload-shaped bridge.
- `packages/services/test/collabInboxAdmission.row3155.test.ts` exercises the production task
  adapter with the real V4 upload registry and CommandInbox, including a competing mode command,
  admission refusal and lost ACK.
- `tests/collab-inbox-remote.row3155.test.ts` exercises the existing remote transfer adapter
  against disposable disjoint native filesystem namespaces; it is not a real SSH runtime test.
- Real app (parent owns this run): isolated profile, This Mac only share of one task, a scripted
  or browser viewer sends text plus a PNG, the owner sees the card, Dismiss removes it and the
  temporary file, a second request is Sent under the task's current permission mode and appears
  in the task, then Stop sharing removes an unsent request.
