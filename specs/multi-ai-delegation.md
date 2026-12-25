# Multi-AI child delegation

This implements steps 3 and 6 of the original `multi-ai-chat.md` acceptance scenario without changing
its criteria. The runtime owns the invoking task and its command admission; the workspace task service
owns ordinary child tasks; TaskIndexRepo owns their durable metadata. Main remains a relay.

## Target admission

`app_start_worker` accepts exactly one target: a configured provider/model pair or an external agent
instance id and its worktree choice. The external target has no command, credential, native session id,
permission override or execution role. The existing external-agent resolver checks the installed
instance, managed policy and offline policy. Its worktree owner creates the isolated checkout.
The parent id comes from the invoking runtime, never from model-controlled tool arguments.

Admission is serialized per exact workspace identity and parent only until the child and its initial
CommandInbox input are admitted. It does not await child execution, so distinct external and local
children run concurrently. Retry of a request id reuses its child and first-input id; a changed target,
worktree choice or assignment conflicts with the saved fingerprint. Existing worker approval and review
semantics remain; observing a terminal child and waking its parent does not mark review gates complete.
Child permissions remain Ask before changes, independent of the parent's permissions.

Before initial CommandInbox admission, a worker uses the existing durable task-creation operation.
Its operation id and first-input id are deterministic for the exact workspace, parent and request id.
The runtime persists the session through that owner before accepting its input; a crash between
runtime creation and task-index receipt recovery reuses the same creation operation and metadata.

## Completion and recovery

A durable child assignment records its exact parent route and branch/run fence, target and first input.
Completion is derived from the child's actual persisted terminal outcome, never from a fixture or a
caller-supplied result. It enters the parent's existing input/CommandInbox path under a stable id.
A busy parent queues the result; the child never ends its parent turn. A stale branch/run or workspace
route is refused rather than delivered to another conversation.

On restart the existing task owner selects unfinished assignments by the full workspace identity,
never by a shared filesystem path, and reconciles them with the saved child session and input ledger before admitting continuation. It never starts a duplicate task, replays an already
completed action as a new assignment, widens approvals or invents an external session. Native external
sessions use the ordinary resolver's persisted session reference. Completion delivery is marked only
after durable parent admission; replay uses the same id.

These recovery paragraphs describe the required implementation, not a runtime qualification claim.
The full source-Electron scenario remains required, with actual local inference and disclosed upstreams.

## Installed external caller

`thread start --parent-task <id> --request-id <id>` carries the caller's declared parent to the
existing `tasks.start` confirmation. Native launch environment supplies the current task and exact
workspace identity as defaults; these are context, not authentication. Main resolves that parent in
the requested workspace and shows it and the exact external agent/worktree or model target before
admission. A mismatched or missing parent is refused. The window calls the same task-service worker
operation as runtime `app_start_worker`; it does not create a second worker scheduler. External
children use `--external-agent <instance-id>` and `--worktree`, which belongs to the agent's existing
worktree owner, not the CLI's standalone project-worktree path. Child starts require Ask mode.

## Descendant usage

The usage-store query follows persisted session parent IDs through its existing bounded tree query.
It returns each descendant's validated AI-run entries and exact provider/model cost rows. The shared
usage projection merges those runs by AI instance or exact provider/model pair across root and children;
it removes a child's aggregate line only when that child's run records are present. Legacy children
without run records retain their aggregate usage. External children with no usage rows still appear
with unknown tokens and cost. Root and descendant prices are counted once, including auxiliary costs
that cannot be assigned to a specific AI. No name/path matching or new usage ledger is introduced.

The task owner captures the parent's persisted branch generation through a validated conversation
command before saving a new assignment. That fence and original prompt are kept in the existing
worker start receipt. Completion is admitted by a second validated conversation command, which reads
the child's persisted parent ID, input anchor, AI run settlement and final assistant text itself.
It accepts no result text. The runtime first persists the stable background-notification input, then
queues it; a repeated delivery or restart uses the same input ID. A rewound branch refuses delivery.

Running-child recovery uses the existing interrupted-turn Resume owner and its unknown-tool-outcome
handling. It matches the original assignment input and only its explicit resume descendants, checks
the saved parent branch, and resumes only an `ended` interruption. It never repeats an initial prompt
as a new input. A stopped/cancelled child remains stopped. Each resume's input ID links to the original
assignment and the interrupted anchor; completion follows that chain to its actual final run.
Graceful quit may settle a run as cancelled after the existing interruption owner has saved its
`ended` marker. That marker remains authoritative: recovery resumes this system interruption,
and completion is pending until it resolves. A user cancellation without that marker stays stopped.

Forks may carry historical AI-run entries with their original run IDs. The usage projection counts an
immutable run ID once across the root and descendant tree, preferring the root's record to a fork's
historical copy. New fork runs keep their own IDs and remain visible; costs still come from each
session's actual model-usage rows.

External turn completion uses the same stable fork-boundary owner as a model turn before publishing
TurnComplete. This records the exact current goal and scratchpad checkpoint on its final assistant;
forking a mixed local/external conversation never guesses a checkpoint from an earlier turn.

Merge back reads both transcripts through the existing workspace-scoped session service. It includes
the fork's visible assistant results after their shared history, bounded to the last six results and
8,000 characters each. Prompt-only checkpoint previews cannot stand in for the result. The existing
composer append remains the only mutation; the user reviews and sends the quoted note.

Desktop recovery is triggered by the existing agent runtime available lifecycle event as well as explicit
task-service initialization. Merely listing tasks must remain read-only. The lifecycle route selects
only saved assignments in that exact workspace and reuses the same recovery coordinator.

Recovery receipt queries use the existing trusted-host-relay connection scope, limited to the exact
workspace and disposed after each query, as scheduled-task recovery does. No untrusted query bypass.

Before recovery queries or commands, the trusted scope subscribes to the child conversation in
background visibility. This hydrates the existing interruption projection; a legacy session resume
alone cannot establish that the interrupted-turn owner has read its saved ended marker.

The composer harness picker reads Work offline from its existing settings snapshot and recomputes availability when that flag changes. Installed process agents remain visible with the offline reason; local Engine selection remains usable. The picker does not acquire a separate policy owner.
