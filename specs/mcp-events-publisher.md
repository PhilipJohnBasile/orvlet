---
id: mcp-events-publisher
title: Server-side MCP Events publisher
type: feature
---

# Server-side MCP Events publisher (row 3288)

The authenticated remote-control HTTPS listener exposes the beta
[MCP Events extension](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx)
for coarse orchestration milestones. Task turn settlement, pending and resolved requests, and
workflow lifecycle transitions contain identifiers, the workflow name when present, and status only. Transcripts, prompts,
questions, paths used for routing, secrets and tool parameters stay inside the Local Host.

## Ownership and activation

Each Local Host projects accepted task and workflow transitions into one in-memory milestone
hub. The hub owns publication order, the server epoch and the ring. Main authenticates MCP
requests and forwards subscription reads to the owner through a publisher port. Every projection supplies a trusted project ID and
workspace key (`workspaceIdentity?.trim() || workspacePath`). A missing or unowned identity
cannot fall through to an unrelated Host. The endpoint advertises the extension only when an
owner port is attached. When workspaces span multiple Local Hosts, requests select a single owner by exact
`arguments.workspaceKey`. Scoped grants that resolve to one Host can omit that selector. Polls
and each live connection use one owner epoch. Main uses a private, credit-driven MessagePort and
keeps no event ring. Loss of an owner ends its subscriptions. An unresolved or ambiguous owner
returns a protocol error rather than routing by filesystem similarity. The publisher uses existing persisted data and grant formats. Restart creates a new epoch and clears webhooks and approvals.

Desktop routes this publisher to window Local Hosts only. The window ID identifies the registered
local folder set and its web contents ID identifies the live Host process. A scoped read needs a
single owner for every selected key, even with one window. An unresolved or mixed selection is
refused with `-32026`. With an unrestricted grant and no selector, one Local Host can still serve
its own ring. Using a workspace outside a grant remains `-32024`.

An attached SSH, WSL, container or devcontainer workspace runs on a separate Host
(`specs/ssh-remote-workspaces.md`). A remote tab or lease does not register its folder, identity
or session ID as a Local Host event source. Selecting that remote identity never selects a local
folder with the same path. A remote Host's own milestone feed would require an authenticated
owner port on that Host.

An OAuth grant must admit the workspace at admission and throughout delivery. The empty
workspace selection means all workspaces, as in remote MCP read tools. Changing a grant's scope
terminates its existing streams and webhook leases so the client reconnects under the new
selection. Revocation, expiration and listener shutdown also close admission, abort live streams
and cancel outbound work. Pairing or approving an OAuth client alone grants no webhook access.

## Discovery, poll and stream

Authenticated `server/discover` always advertises the `/mcp` endpoint's `2026-07-28` capabilities
(including `tools: { listChanged: false }`) and adds `capabilities.extensions["io.modelcontextprotocol/events"]`
only when an Events owner port is attached; without a publisher, `server/discover` omits the Events
extension and `events/*` methods return `-32601`. `events/list` advertises the registered milestone
schemas. Events requests use the stateless `2026-07-28` version, forward the request through the
established `/mcp` authorization boundary and check MCP method and event name headers. Other MCP
requests retain their existing behavior.

Poll, stream and webhook share a bounded ring. Events carry a stable occurrence ID and an opaque
cursor consisting of the owner epoch and publication position. Filters combine exact project,
task IDs, workflow names, and run IDs. Child tasks and invoked runs are excluded until a client opts in.
Filter values cannot expand the OAuth workspace scope. A null cursor starts at the current head.
A previous epoch, evicted position or age-limited replay reports truncation and resumes from the
retained window. Poll pages advance over unmatched events and preserve matching order. Stream
registration takes its initial position synchronously and then reads from the same ring for live
delivery. It emits a gap on overrun and uses heartbeats to carry progress over unmatched events.
A slow consumer gets bounded backpressure and can reconnect with its last delivered cursor.

Task and workflow projections use accepted live sessions-index deltas. They skip snapshot hydration
and recovery. The index can conflate intermediate transitions, and the ring records the
observed changes. `task.input_resolved` with resolution `cleared` means the previous request
left the index's pending slot. No approval decision or answer is exposed. Workflow
pause and resume require the runtime's resumable or resumed-from evidence.

## Guest requests and pull request wakes

The Local Host guest inbox publishes `task.guest_request` after admitting a new held request.
Its first removal publishes `task.guest_request_resolved` with the same request ID and a
resolution of `sent` after command admission, `dismissed` on owner dismissal or `closed` on
cancellation, guest removal, share closure or invalidated files. A duplicate hold, a rejected
admission and a retryable Send failure produce no new event. Share closure during Send leaves
the outcome to the existing admission owner. Shutdown clears this in-memory stream.

The Local Host holding the watch lease publishes `pr.watch_wake` after a recorded follow-up
(`ci`, `review` or `conflict`), a snooze wake (`snooze`), or a poll that pauses the watch on
`merged`, `closed` or `error`. A terminal change also waking a snooze produces one event.
Unchanged polls, GitHub stream hints, an unadmitted follow-up and later edits to a paused
watch create no wake. The occurrence ID reflects the accepted signal or specific pause.

Both owners check task metadata against the exact workspace key and task ID before publishing.
No task match means no event. The normal child filter applies. These transitions require no
running turn and never match a run or workflow filter. Guest names, text, files, share and
session credentials, repository details, comments, signatures and error text stay private.
An observation failure cannot change admission, delivery, polling or tool permissions.

When a runtime uses the workspace path or remote identity as its project ID, the Host exposes
a stable `project_` identifier derived from the canonical workspace key with SHA-256. Existing
opaque project IDs remain unchanged. For routing-derived IDs, exact `projectIds` filters also
accept the original canonical key. A remote workspace never matches by its path alone. This
changes no persisted records, grants or cursor formats.

## Webhook approval and delivery

The first `events/subscribe` for an OAuth grant, event name, canonical filter and callback URL
requires the owner to approve those details on the listener using a pairing code. The client
receives a pending approval URL and repeats the request after approval. Approval requests and
leases are bounded and expire. Renewal of the same active subscription retains its ID and
approval, and can rotate its signing key. A different destination or filter requires a fresh
approval. `events/unsubscribe` revokes only the matching grant's subscription and immediately
aborts its outstanding work. The listener can also revoke all work for that grant.

Main owns callback details and lease timing. For an approved subscription it sends the Local
Host only the event name, canonical filter, cursor and optional replay age limit, under the
grant's workspace scope. The initial poll captures a starting cursor before verification.
After a successful challenge, the live reader resumes from that cursor with the same filter
and age limit. The callback URL, signing secret, lease duration and request metadata stay
out of both Host reads. The strict Host protocol and persisted grant format stay unchanged.

Production callbacks require HTTPS without credentials or fragments. Resolve all addresses and
reject nonpublic destinations. Resolve and check again for each POST, pin its connection to a
checked address while retaining the original TLS hostname, and refuse redirects. An explicit
constructor-only test option admits one exact numeric loopback origin for CPU-only HTTP tests.
The verification challenge and each event or gap POST get a fresh DNS answer. One private or malformed
address, or an address that does not match its declared family, rejects the whole answer before
a socket opens. The checked IP is pinned for that request only. DNS names remain the HTTP Host,
TLS server name and certificate identity. A constructor-injected resolver for isolated tests
passes through the same address checks. The loopback exception is limited to the configured
numeric HTTP origin and cannot exempt HTTPS names from resolution checks.
The first approved subscription sends a signed verification challenge and activates only after a
successful exact echo. Delivery sends Standard Webhooks HMAC headers and a unique stable ID per
subscription and occurrence. Requests, subscriber counts and queued work are bounded. On a
delivery failure the subscription stops and the client can recover missing events by polling.
This profile makes one attempt per delivery and does not perform automatic retries.
