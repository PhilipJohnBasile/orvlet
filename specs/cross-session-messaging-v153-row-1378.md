# Cross-session task messaging (v153 row 1378)

## Purpose

Let an Orvlet task discover other live tasks in its own Local Host's workspace, send a bounded message to one task, or subscribe for a notification when that task becomes idle. The receiving task has a persisted per-task inbound policy: `accept`, `hold`, or `refuse`.

## Ownership and scope

The agent runtime is a requester, not a router or authority. It calls the public app-control port over its existing stdio `interaction/appControl` route. The Local Host that owns the requesting task validates the request and uses its own `IOrvletTaskService` for task lookup and delivery. The receiving task's owning Local Host remains the authority for its inbound policy and runtime admission. Do not route through Main-owned task state.

Task discovery and lookup are scoped to the exact workspace key `workspaceIdentity?.trim() || workspacePath`. A matching filesystem path cannot identify a remote task. Exclude the requesting task from “other tasks”; exclude archived and deleted tasks from live targets. Message contents and responses are bounded and treated as untrusted agent-authored data.

## Inbound message policy

Each receiving task has one durable policy:

- `accept`: admit the message through the receiving task's normal owner-controlled input path. It remains subject to that task's existing tool permissions and approvals.
- `hold`: persist the message as pending and keep it out of the task's normal prompt/input queue. A bounded inbox read may show the body to the receiver as explicitly untrusted content; accepting or refusing an item is a separate, always-ask action. A refusal settles only that message.
- `refuse`: reject delivery without adding the message to the transcript or runtime input queue.

The policy belongs to the receiving task's local task/session state and is changed only through an explicit user action. Missing or unreadable policy must fail closed to `hold`. Changing policy never alters tool permissions, provider credentials, or other task settings.

## Message and idle-notification lifecycle

1. The sending agent selects a live task from a bounded, current workspace list.
2. Sending a message or requesting an idle notification requires an explicit sender-side approval that displays the exact target and content/request. A remembered generic task rule cannot silently disclose message content to another task.
3. The owning Host for the target rechecks workspace identity, existence, live status, and target policy at delivery time. A target removed, archived, or moved to a different workspace fails without fallback routing.
4. Accepted messages enter through the target owner's existing ordered input admission path. A held message stays pending across restart and never enters the task's conversation input until a user accepts it. Refused messages receive an explicit refusal result.
5. An idle notification is delivered only after the target owner reports a real transition to idle, not from polling configuration or a stale snapshot. Cancellation, target exit, routing loss, and timeout are reported as such. Duplicate requests are idempotent and a completed notification is not replayed as a new transition.

The idle wait remains bounded to 20 seconds. Caller cancellation follows the existing stdio app-control route: the agent emits one `interaction/appControlCancelled` notification identifying the exact workspace, session and request. Only a live idle-wait controller registered by that same protocol client can be aborted. A cancellation from another workspace, session, request or replaced client has no effect. Unknown or completed cancellation is ignored; no early-cancellation queue, retry or broadcast is introduced. Stdio request registration is synchronous before any Host await, preserving request-before-cancel ordering.

The runtime's tool signal owns its outbound wait. The current client's Host bridge owns one controller per active idle wait and passes its signal through the existing app-control Host to the target task service. Abort, client invalidation (including workspace release before transport close), and client closure dispose that waiter's timer and event subscriptions; they never stop or mutate the target task. Late target ready events and completed-request cancellation cannot revive a settled wait. Both synchronous callback throws and asynchronous rejections return the existing failed response, while cancelled waits suppress late responses. Pending non-wait app-control writes keep their existing approval and CommandInbox ordering. A caller cancellation is not a target idle transition or a successful notification.

Source controls and fresh packaged stdio runtime acceptance must qualify this path before claiming end-to-end cancellation. Older Hosts that ignore the additive notification still retain their existing bounded wait; the caller rejects on abort and does not retry or claim remote cancellation.

## Failure and safety rules

- Validate public request and response payloads at every cross-module/protocol boundary.
- Preserve the existing owner/lease checks, stale-run defenses, target task's CommandInbox admission order, and tool approval policy.
- Never treat a message from another task as user approval or as higher-priority instruction. Render it with an explicit untrusted-source marker.
- Never join task records by path alone or expose another project/remote workspace through task discovery.
- A successful send means the receiving policy accepted or durably held the message; it does not claim that the receiving agent read or acted on it.
- A successful idle notification means a target-owner idle transition was observed and reported to the requester; it does not infer task completion from a local process exit.

## Acceptance evidence

Source and focused behavior coverage must demonstrate live-task listing bounds and identity scope; exact sender confirmation; all three persisted recipient policies; accept through ordered target input admission; hold across restart and explicit accept/refuse; refusal with no model-visible input; stale/deleted/archived target rejection; idle-transition notification and bounded timeout; and no cross-workspace path-only routing. End-to-end cancellation over the stdio transport is qualified by the packaged stdio acceptance run below. These checks do not establish full Electron multi-window acceptance, which must be reported separately.

## Adapter-owned idle observation and exact remote-session routing

The adapter remains the sole task idle-wait owner. At wait entry it captures its already-running input/command state, attaches abort, turn-start, ready and authoritative route-loss listeners before asynchronous task liveness/metadata lookup, and starts the existing bounded timeout. Exact-owner events observed during lookup are retained in bounded scalar state, not an event log or a second task-state cache. A matching later turn-start invalidates an older buffered ready; success requires current liveness qualification and real running/ready evidence. An initially idle snapshot alone is never success.

An abort before registration starts no lookup or subscription. Abort during lookup immediately releases the timer and every subscription and rejects with the original abort reason. The read-only repository lookup may finish later; its completion cannot revive the wait or deliver success. The maximum 20-second budget includes lookup, so an unavailable database callback cannot leave an unbounded subscription. Ordinary timeout, stale owner, and callback failure also release all resources. A subscription that settles synchronously during registration has its returned disposable released immediately.

Task deleted/archived/auto-archived/stream-mirror-owner-lost events for the exact task namespace, or unavailability/replacement of its existing owning workspace runtime, settle stale_target. These are existing authoritative owner events; ordinary turn.failed/turn.completed is not task exit and is not substituted for ready. No polling, process control, target mutation, Main task ownership or CommandInbox change is introduced.

The syncer carries the actual caller-provided remoteSessionId in its workspace ingest target and in produced session turn/ready targets. The existing exact workspace identity and remote-session matcher is preserved; no lease is inferred from a filesystem path. The adapter session-notification caller and syncer session-subscription caller pass that same actual lease, preserving all four approved carry points. A live ingest is never retargeted to another lease. The remote lifecycle qualification below defines exact-owner retirement and creation of a fresh ingest after authoritative runtime loss.

Focused helper and public-syncer controls qualify source semantics only; no Have claim follows from preparing or running these source controls. Stdio caller cancellation, loss of the workspace runtime and archived-target removal are qualified by the packaged stdio acceptance run below. The desktop and remote-owner runs are described in their own sections.

## Remote ingest lifecycle qualification

A remote sessions-index/workspace-config ingest belongs to one explicit owning workspace identity, actual remoteSessionId and current runtime generation. An explicit different live lease is refused with ORVLET_REMOTE_INGEST_LEASE_CONFLICT; a matching path or identity alone never retargets the live ingest. A remote request without its actual lease does not create or preempt an ingest. Local passive-ingest behavior is unchanged.

Only an unavailable event for the ingest's current generation, also matching the existing current available-generation authority, retires that remote ingest. Retirement clears timers, recovery/assembly/pending state and its owned frame listeners, then removes its in-memory ingest slot. Persistent task metadata and workspace emitters are preserved. No unsubscribe RPC is sent through the unavailable remote route; an old asynchronous subscribe ACK also cannot send cleanup through that retired route or activate a subscription. Late old frames cannot become new owner turn/ready events.

A lease-less lifecycle availability event records runtime generation but defers creation of a remote ingest. The existing explicit owner route supplies the actual new remoteSessionId before a fresh ingest can be created and subscribed. An explicit owner route supplied before first runtime availability can remain dormant and arm on that initial available generation. Remote runtime availability for a different generation without its matching prior loss cannot reassign or rearm a live old lease; that exceptional ordering fails closed and requires actual owner-loss reconciliation. A legacy restart event without current-generation lifecycle authority also cannot rearm a remote lease. Local lifecycle suspension/rearm and local legacy restart behavior remain unchanged.

No lease is inferred from a filesystem path, no live ingest is retargeted, and no new public event/type or task-state owner is introduced. The repair reuses existing ProcessManager current-identity lifecycle events, syncer current-generation checks and explicit owner route contracts. Source factory controls do not establish full packaged remote reconnection; all original cancellation, permission, routing, persistence and runtime gates remain separate. Have remains unqualified until actual acceptance.

## Sender approval and opaque Host lease preservation

Existing lifecycle step2 applies to idle notification requests as well as messages: app_wait_task_idle uses the existing alwaysAskInTasksGroup policy in every mode, ignores generic remembered allow rules, offers no always choice, and retains deny-rule precedence. Denial must not dispatch Host wait or alter either task; actual executor/UI denial remains a root runtime gate.

Host scopedWorkspace normalizes workspaceIdentity only. A nonempty remoteSessionId is carried byte for byte to existing task-owner ports; whitespace-only absent input does not invent a route. Global legacy/v4 protocol schemas still trim remoteSessionId; this supplement does not change those schemas or claim end-to-end opaque-byte preservation.

No new criteria, permission settings, task-state owners, runtime jobs or Have claims.

## Desktop acceptance run

`pnpm exec tsx scripts/verify-cross-session-messaging.mjs` (`tests/fixtures/cross-session-messaging-ui.mjs`) runs the source desktop app with a disposable profile and a scripted model on `127.0.0.1` using the Full prompt profile. It creates two independent tasks in one project and checks:

- policy changes (hold, refuse, accept) through approved calls;
- listing of the other live task;
- a held message that stays out of the receiver's model input, survives an app restart, and is accepted from the receiver's inbox with the untrusted marker;
- a refusal that never reaches the receiver's model;
- an idle wait on an already idle task, which times out instead of reporting success;
- an accepted message that the receiver runs, with the sender told when the receiver goes idle;
- a sender approval before every send and every idle wait.

Send prompts show the exact target and message. The idle-wait prompt names the target task and the wait bound. It previously fell through to the generic app-control read wording ("changes what this window shows") and showed raw JSON. The run also stops the caller's turn during a 20 s idle wait on an idle task. The turn ends within 10 s, no idle success follows within the next 20 s, and the receiving task gets no new input. A remote owning Host is not exercised by this run.

## Packaged stdio acceptance run

`pnpm exec tsx --test packages/services/test/crossSessionPackagedStdioRow1378.test.ts` runs the
packaged agent bundle as a child process. The bundle is the file named in
`ORVLET_ROW1378_AGENT_BUNDLE`, otherwise `Contents/Resources/orvlet/orvlet.cjs` of the installed app,
otherwise the repository's built bundle. When none exists, the test is reported as skipped with the
missing path; it guards nothing on a machine without a packaged bundle. The child runs over stdio
with the desktop arguments (`app-server --stdio --surface desktop`). The Host side is the production wiring from `node.ts`:
`createOrvletAgentService` with `appControl` routed to `createAppControlHost`, the task index
repository, syncer and task service adapter. The model is scripted on `127.0.0.1` and every path is in a
disposable home. Without Electron, the bundle runs on the Node 22 runtime of the test, the runtime the
bundle targets for remote hosts. A passive tap on the Host's protocol client records the app-control
requests, cancellation notifications and Host responses as they cross stdio. The run checks:

- listing of the other live task in the same project only, with the requesting task marked as current;
- refusal of a message to a task of another project or to the sender itself;
- a denied send or idle wait that never reaches the Host and leaves the target unchanged;
- a held message that waits in the receiver's inbox while the receiver runs no turn and its
  conversation stays unchanged, survives a Host and runtime restart, and is accepted from the
  receiver's inbox with the untrusted marker;
- a refusal that never reaches the receiver's model;
- an idle wait on an already idle task, which times out;
- an accepted message that the receiver runs, with the Host answering the sender's wait with an
  observed idle transition;
- an approval for every send, policy change, resolution and idle wait, offering only "Allow once"
  and "Deny", with a remembered generic `AppControl` allow rule in place. As a positive control, the
  same rule lets `app_update_task`, a `tasks` tool that is not always-ask, run without a prompt in
  Ask before changes, so the rule is shown to be loaded.

It also checks three wait endings:

- **Caller stop.** Stopping the caller's turn during a 20 s wait sends exactly one
  `interaction/appControlCancelled` notification on the same client. The notification names the
  request's exact workspace, session and request. It aborts only that Host waiter, with the
  cancellation reason, not client invalidation. No late response, retry or idle success follows,
  even after a later real idle transition of the target, and the target gets no input.
- **Runtime lost.** When the workspace's runtime process is killed during a wait, the Host
  releases the waiter at once. It sends no answer on the dead client, and the target stays a live
  task without new input.
- **Target archived.** Archiving the target during a wait reports it as no longer available,
  well before the bound. A later message to the archived task is refused.

Every runtime the run starts must have exited when the Host is disposed. No window, renderer, remote
owner or real model is exercised.

## Remote workspace Host (desktop-attached remote)

A remote workspace's tasks run on the remote Host, which owns their task index and its own
cross-session messaging. The desktop's routing identity (`remote:ssh:…`) arrives at that Host as
the workspace identity, but the desktop's lease (`remoteSessionId`) never does: a lease names the
desktop's route to the remote Host, not anything on the remote Host itself. The lease requirement
for remote identities (task-index ingest, cross-session dispatch and idle waits) therefore applies
only on Hosts that route to another Host. A Host started as `desktop-attached-remote` passes
`ownsRemoteWorkspaces` to its task-index syncer and task service, and treats the remote identity
as its own workspace. Without this, the remote Host never indexed its own tasks: remote tasks were
missing from the sidebar and from `app_list_tasks`, and every cross-session operation reported
that the task was no longer available.

Acceptance: `pnpm exec tsx scripts/verify-cross-session-messaging-remote.mjs` uses a real SSH remote
workspace (an unprivileged loopback sshd with its own HOME and keys). On the remote Host it runs:
- hold and acceptance of a held message;
- an accepted message with an idle notification;
- listing of the remote tasks only.

It also checks that a local task can neither list nor message the remote tasks, because identity,
not path, scopes routing.

## Task details incoming messages panel

A new task may have a provisional ID before its Host entry exists. Mount its inbox only when
both the current lease and the conversation snapshot identify the selected session. On a switch,
remove the previous panel until the new session is ready. Temporary chats have no inbox.
A live conversation may precede the Host index row. Confirm membership using task metadata before
reading policy or messages. Ask the Host for inbox eligibility so archived, deleted and other-provider
rows cannot trigger either read. Normal metadata callers may still read archived tasks. Subscribe
before reading and retry a missing row on matching task or workspace-wide updates. Ignore another
workspace or a different explicit remote session. Recheck a ready task on archive, automatic archive
and deletion. Hide the inbox when its task becomes ineligible. Recheck on restoration, while ignoring
routine list traffic for ready tasks. Without a subscription, hide the panel. Do not poll. Show read failures.

Inside an active task pane (`SessionPane.tsx`), outside composer Rows 1 and 2, the task exposes an
**Incoming messages** panel/popover routed through `IOrvletTaskService` with the task's exact
workspace key (`workspaceIdentity?.trim() || workspacePath`) and `remoteSessionId` when present:

- **Task-scoped policy selector**: reads `getCrossSessionMessagePolicy` and persists explicit user
  changes via `setCrossSessionMessagePolicy` (`hold`, `accept`, or `refuse`) without modifying tool
  permissions or other tasks.
- **Pending inbox & resolution**: lists held messages (`listPendingCrossSessionMessages`) on open or
  explicit refresh (no background polling loop), showing each sender's task title/id, timestamp,
  and an explicit untrusted-content marker. Each item provides explicit **Accept** and **Refuse**
  buttons calling `resolvePendingCrossSessionMessage` with `expectedFromTaskId` and
  `expectedContent`; preview mismatches or stale targets report cleanly and refresh the list.
- Task-switch and request-generation guards discard stale asynchronous replies when switching tasks.

Main forwards a correlated session message to its registered Host. The target resolves the loaded session and uses normal inbox admission. Only acceptance or durable hold succeeds. Inbox changes invalidate the matching task view after persistence.

For desktop delivery, validate the live task pair before contacting Main. Main prefers the current run lease and then an announced session in the exact workspace. If the source owns delivery or no other session has been announced, Main directs the originating Host to use its ordinary admission path. After forwarding, a timeout or failure is terminal. The source correlates request, message and sender before settling a waiter. Late receipts after timeout or disposal have no effect.

For a desktop proxy of a remote session, Main returns each hop to its announced logical connection and generation. An obsolete connection fails delivery. The remote Host continues to own ordinary messaging inside its workspace.
