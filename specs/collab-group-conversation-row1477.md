# Group conversations with people and an AI participant (row 1477)

> Supplements `specs/collab.md` and `specs/collab-coediting-multi-guest-row1247.md`. Main still owns
> no task state; the window that shares the task still holds the only conversation lease.

## Why this shape

The comparator feature invites signed-in people into one conversation with an AI participant. Orvlet
operates no accounts or hosted identity service (`specs/standalone-desktop.md`), so the people are
peers on the user's own network, admitted by the Mac that owns the task. Identity is a single-use
pairing code plus the certificate fingerprint the host shows; there is no account, no relay and
nothing stored after sharing ends. The value kept from the original: several people and the AI in one
conversation, per-person controls, mentions, attachments, an AI that speaks only when asked, and the
host's private memory kept out of it.

## Behavior

### Invitation with a pinned fingerprint

- The sharing dialog shows, next to the address and code, an **Invitation** line:
  `https://<address>:<port>/#fp=<SHA-256 fingerprint>&code=<CODE>` with **Copy**. The fragment never
  reaches the server.
- The guest page reads `code` from the fragment and fills the code field; the browser still cannot
  check the fingerprint (the existing certificate notice stays).
- Another Orvlet joins with **Join a shared conversation…** (command palette, desktop). Main's peer
  client (`collabPeerClient.ts`) parses the invitation and pins the certificate: the TLS handshake is
  refused unless the server certificate's SHA-256 fingerprint equals the invitation's, before the code
  or any other byte is sent. A wrong fingerprint ends with "The host's certificate does not match the
  invitation. Do not join; ask the host for a new invitation." Only `https` invitations whose fragment
  has a 32-byte fingerprint and a code are accepted; the address must be loopback, a private (RFC 1918),
  CGNAT/Tailscale, link-local or unique-local address, or an mDNS `.local` name.
- The peer client keeps the token in Main's memory only, long-polls the view, and ends on Leave, on a
  401/410, when its window closes, or when Orvlet quits. Nothing is written to disk.

### Roles

Each connected guest has a role the host chooses in the dialog; it applies from the guest's next
request and wakes the guest's page at once.

| Role | Reads the task and the people thread | Posts to the people thread, suggests prompts, co-edits | Asks the AI |
| --- | --- | --- | --- |
| Viewer | yes | no (403) | no |
| Commenter (default for a new guest) | yes | yes | no |
| Contributor | yes | yes | yes |

- `allowPrompts` stays in the state for older callers and is `role === "contributor"`; the existing
  **Can send prompts** request maps `true` to Contributor and `false` to Commenter.
- A viewer's co-edit `POST doc` is refused (403) and its view carries no shared file, so it cannot
  join the shared text. A viewer's page shows "You can read this conversation." and no composers.
- **Remove** revokes the guest at once (unchanged): its token is refused, its open requests end, its
  waiting AI request is answered `failed`.

### The people thread and mentions

- Comments are the people thread: every participant (host and guests) sees every message, newest
  last, in their own view. The host writes into it from the dialog (**Message the group**); host
  messages are labelled with the host's name "Host".
- A message may mention people: `@Name` for a connected guest (case-insensitive, longest name first,
  the name must end at a word boundary), `@host` for the host, `@AI` (or `@Orvlet`) for the AI.
  Main parses the mentions of each new message against the participants connected at that moment
  and stores their ids (`"host"`, `"ai"` or a guest id) with the entry. A guest's page marks entries
  that mention that guest; the dialog marks entries that mention the host, and the sharing bar
  counts unseen mentions of the host separately.
- At most 200 entries are kept (the oldest drop), as before.

### Attachments

- A commenter or contributor may attach one text file to a message: name at most 120 characters,
  media type `text/plain`, `text/markdown`, `text/csv` or `application/json`, content at most
  32,000 characters. The comment body limit is 48 KiB for this route only.
- The view carries only the attachment's id, name, media type and character count. The content is
  read with `GET attachment?id=<id>` (bearer token; 404 for an unknown id). At most 20 attachments
  are kept per sharing session; when a 21st arrives the oldest content is dropped and its entry shows
  "Attachment no longer available".
- The host's dialog shows the attachment name with **Copy** (the text). Nothing is written to disk.

### Restrained AI participation

- The AI answers only a message that mentions `@AI`. A message without the mention never reaches the
  model. People can talk among themselves in the thread while the task stays idle.
- A contributor's `@AI` message becomes one guest prompt through the existing path (Main → the
  sharing window → its own check → `sendText`), with the message text and, when present, the
  attachment inside the untrusted block (`<attachment name="…">…</attachment>` text inside the
  `collab_guest` wrapper). The comment answer carries `ai: { outcome, message? }`. A non-contributor's
  `@AI` message is posted to the thread but answered `ai.outcome = "refused"` ("Only contributors can
  ask the AI. The host decides who is a contributor.").
- Every existing rule still applies: the task must be settled and take a follow-up, it must not be
  in Edit automatically or Full access, approvals and questions stay with the host, and nothing is
  retried. The model's answer reaches every participant through the redacted projection.
- The explicit **Send prompt** route stays for contributors.

### Private memory stays out

Turns that guests start must not use the host's private context.

- The sharing window refuses a guest prompt while the task's project memory is on
  (`config.taskMemory.enabled === true`, `specs/instruction-controls.md`): "The host's memory is on
  for this task, so guests cannot ask the AI yet." The dialog shows, while any contributor is
  connected and memory is on for the task, "Your memory is on for this task. Guests cannot ask the
  AI until you turn it off." with **Turn off memory for this task**, which sends the existing
  `setTaskMemory { enabled: false }` command through the sharing window's lease. With memory off the
  task has no memory index in the prompt, no memory root, no recall and no extraction.
- Every guest turn is sent with a turn-scoped `toolDisallowlist` of the tools that read the host's
  private records: `MemoryRecall`, `MemoryReflect`, `MemoryRetain`, `MemoryEdit`, `SearchSessions`
  (other conversations), `BrowserMemorySearch` and `ChronicleSearch`.
- Extraction already skips untrusted guest text (`specs/agent-memory.md`); the projection never
  shares reasoning, tool output or memory markers.

## Ownership and event order

```text
guest (browser or pinned Orvlet peer) ── HTTPS ──> Main CollabController (roles, thread, mentions,
                                                     attachments; no task state)
   comment {text, attachment?}  → role check → entry appended (mentions parsed) → view version++
                               └─ mentions "ai" and role = contributor → guest prompt (actionId)
                                     → sharing window: decideCollabPrompt (grant, mode, memory,
                                       pending, busy) → sendText {text, toolDisallowlist}
                                     → result → comment answer { ok, ai }
```

- Main owns roles, the thread, attachments and the peer client's connection. The sharing window owns
  the decision to send and the lease; the Local Host and runtime are unchanged.
- Idempotency: one comment creates at most one guest prompt (its `actionId`); a timed-out prompt is
  `failed` and never retried. A role change between Main's check and the window's check is caught by
  the window's re-check of the grant it last received.
- Stale results: a prompt result for an unknown `actionId` or another session is ignored.

## Failure semantics

- Role change for a guest who left: ignored. Attachment over the limit: 413 (body) or 400
  (schema). Unknown attachment id: 404.
- Pinned join: fingerprint mismatch, a non-https or public address, an invitation without `fp` or
  `code`, or a TLS failure ends the join with an English error; no code is sent on a mismatch.

## Verification

- `tests/collab-group-conversation-row1477.test.ts` (loopback only, two pinned peer clients):
  pinning (a wrong fingerprint is refused before the code is sent; a correct one joins), roles
  (viewer refused for comment/suggest/prompt/doc, commenter can post, contributor can ask the AI,
  role change and removal take effect on the next request and wake the long poll), mentions (guest,
  host, AI), attachments (limits, metadata in the view, content by id, eviction), restrained AI
  (no prompt without `@AI`, one prompt with it, attachment text inside the prompt), and that the
  existing suites still pass.
- `packages/ui/test/collabGroupConversation.row1477.test.ts`: memory refusal, the turn-scoped tool
  denylist and the wrapped attachment.
- Real app (`node scripts/verify-collab-group-conversation.mjs`, isolated profile, scripted loopback
  model): `/collab`, start sharing on This Mac only, two pinned peer clients join, roles set in the
  dialog, a people-only message does not start a turn, a contributor's `@AI` message with an
  attachment is refused while memory is on, the host turns memory off from the dialog, the same
  message then runs one real turn whose request carries the attachment and no memory tools, the
  answer reaches both peers, a viewer's post is refused, removal revokes at once.
