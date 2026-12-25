# Agent teams: roster controls, team board, hand-offs and channels

> **Status:** each section states whether it is implemented. A section marked "designed" does not
> exist yet; do not cite it as evidence that a feature ships.

## Goal

Let a user and a lead agent run a small team of local subagents on one project with durable,
inspectable state: the user can read, steer, revive and stop any subagent from the desktop; named
teammates share a durable task board, hand work to each other with structured hand-off messages,
and publish and subscribe to named channels. Everything runs locally through the owning runtime;
nothing is simulated and no outcome is reported that the runtime did not observe.

## What exists (building blocks)

- Subagents: `Agent` (foreground and `run_in_background`), `SendMessage` (steers a running agent,
  resumes a stopped or finished one from its stored transcript), `TaskStop`, `TaskOutput`,
  `ListAgents`, `RespondToCoordinator` (`specs/background-tasks.md`, "Model-facing agent
  controls"; `apps/orvlet-cli/packages/cli/test/subagent-control-e2e.test.ts`).
- Desktop: the subagent directory side pane (running and ended subagents of a task, from the
  conversation projection and `useSessionSubagents`), the read-only subagent session side pane
  (the child transcript), and Stop in the Background tasks pane (`cancelBackgroundWork
  { workId: controlWorkId }`).
- `/teamwork` (`specs/multi-agent-commands.md`): a bundled skill that writes a `CreateWorkflow`
  script with a planner, parallel workers with exclusive file ownership, fixers and a report
  writer.

## 1. Subagent roster actions (desktop) — implemented

Code: `packages/ui/src/app-shell/SubagentDirectorySidePane.tsx` (rows), `subagentRosterModel.ts`
(pure action model), the `messageSubagent` command (`packages/shared/src/orvlet-protocol-v4/command.ts`),
its handler (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/commands/handlers/subagent-message.ts`)
and the runtime method (`apps/orvlet-cli/packages/core/src/runtime/subagent-user-message.ts`).

The subagent directory and the subagent session side pane gain two actions besides Open:

| Action | Shown when | Command |
| --- | --- | --- |
| Message… | always (running, waiting, blocked or ended) | `messageSubagent { childSessionId, message }` on the parent session |
| Stop | running and `cancellable` is not false | `cancelBackgroundWork { workId: controlWorkId }` (exists) |

- **Steer and revive are one command.** `messageSubagent` goes through the parent session's
  runtime CommandInbox like `cancelBackgroundWork` (non-input command, no `baseRevision`, owner and
  lease routing unchanged). The runtime resolves the registry task whose `childSessionId` matches
  and calls the same `SubagentPort.sendMessage` path the model's `SendMessage` uses: a running
  agent receives it as a guide steer into its active turn (queued for its next tool round when no
  turn is active); a stopped, failed or finished agent is resumed in the background from its
  stored transcript. The ack result carries the delivery (`steered`, `queued`,
  `resumed_background`), and the row shows it.
- **One owner for running versus ended.** The runner registry is the only owner of a background
  subagent's running state, and it publishes that state as the parent session's
  `BackgroundTaskStarted`/`BackgroundTaskCompleted` lifecycle for every background launch path
  (Agent tool, TeamDispatch, resume, and a foreground run moved to the background): the Started
  event is appended before the launch returns, and the registry task is made terminal before the
  Completed event is appended. The directory query reads that lifecycle through the parent
  projection, so a subagent is never listed in Ended — offering Revive — while its registry task
  is still running or finalizing. An Ended row's Revive therefore always resumes in the
  background, never steers a turn that has already finished. A cold query without a live parent
  keeps deriving Ended from the child's stored transcript, as before.
- **Origin.** The message reaches the child headed "Message from the user", so the child can tell
  it apart from the coordinator's SendMessage. A revived child reports back to the parent like any
  resumed agent (the parent is notified when it finishes). The message never changes the child's
  permission mode or approvals: a revived child runs under the parent task's current mode and
  the command sandbox, and its approvals appear in the parent task as before. A subagent never
  escalates approvals.
- **Bounds.** At most 8,000 characters after trimming (schema and runtime both check).
- **Entry point.** The Agents section of the status panel ends with a directory row: "Ended N ›"
  once a subagent ended, else "Message or stop subagents N ›" while subagents run, so the roster
  is reachable before anything has ended.
- **Team workers.** Workers started by `TeamDispatch` are listed like Agent-tool subagents: the
  launch marks their `SubagentSpawned` event `teamWorker`, so the projection gives each its own
  cancellable background work (Stop, here and in the Background tasks pane), and the directory
  query expands a TeamDispatch call into one entry per dispatched agent (keyed by agent id), so an
  ended worker is in Ended with Revive. Revive and Message use the same `messageSubagent` path.
- **Nested directories are read-only.** A directory opened for a subagent's own subagents shows no
  Message or Stop: commands go to the task's own runtime, which tracks only its direct subagents.
- **Row UI.** Each running or ended row has **Message** (running) or **Revive** (ended), which
  opens an inline text box (⌘/Ctrl+Enter sends, Escape closes), and **Stop** only when the child has
  exactly one running, cancellable control work (the pane never guesses). The result is shown under
  the row: "Sent to its current turn", "Queued for its next step", "Resumed in the background with
  your message", or "Could not send: <reason>".
- **Failure semantics.** Unknown child (not tracked by this runtime, e.g. after the task was
  reopened and the agent was never resumed), a profile that is no longer available, or an empty
  message: the ack is rejected with `fault.command.subagentMessageRejected.<reason>` and the
  pane shows the reason inline. Nothing is retried in the background.
- **Remote workspaces.** The command is sent on the parent session's conversation lease, so a
  remote task's command reaches the remote runtime with its `remoteSessionId` and
  `workspaceIdentity`; nothing is merged by path.

## 2. Team board (durable cards, named teammates, hand-offs) — implemented (tools)

Code: `packages/shared/src/team-board.ts` (pure fold), `packages/shared/src/team-board-node.ts`
(the log store), `apps/orvlet-cli/packages/contracts/src/tools/team.ts` and
`apps/orvlet-cli/packages/core/src/tool/handlers/team.ts` (the `TeamBoard` and `TeamChannel` tools).

**Owner.** The board of a project is an append-only event log in Orvlet's own data folder, not in
the project: `<data root>/team/<first 32 hex of sha256(workspace key)>/board.jsonl`, with the key
recorded in `workspace.json` next to it. The data root is `{ORVLET_DATA_BASE_DIR or home}/.orvlet`
(the desktop passes its chosen data folder to its agents in `ORVLET_DATA_BASE_DIR`; the Local Host
uses the same folder). The workspace key is `workspaceIdentity?.trim() || workspacePath`, so two
projects with the same path but different identities never share a board. A task without an
identity is keyed by its original workspace root, which a Bash `cd` or `/cd` does not move. Every
subagent inherits its task's board key (`teamWorkspaceIdentity`: the identity, else the task's
original workspace root), never its own working directory; its own workspace identity is
unchanged. The board is coordination state of Orvlet, not a project file: it never appears in
Changes, commits or diffs, and it is written only through the shared store (`commitTeamBoardEvents`). Several
agent processes (tasks) of the same project may write. A commit takes a cross-process append lock
(an exclusive `board.lock` next to the log holding its owner's random token; readers never take
it). A lock older than 10 s was left by a writer that died: a taker renames it to a unique name
(only one rename can succeed) and keeps it only if the moved file carries the token it judged
stale, else links it back; only the owner removes its lock (rename aside, check the token), and the
holder re-checks that it still owns the lock right before it appends. A writer that finds its lock taken over (racing takers of a stale lock can move each other's fresh lock aside) has written nothing and takes the lock again, until its 10 s wait is used up; only then does the commit fail as busy. Under the lock a commit checks the size limit, starts on a new line when the file ends in a torn line, and
appends all its lines in one write, so large commits of several processes never interleave and the
limit holds. State is the pure fold of the log, linear in its length (cards are indexed by id). There is no second cache that is
treated as truth; the desktop and tools read by folding the log.

**Card.** `{ id, title, detail, status: "todo" | "in_progress" | "blocked" | "done", assignee?,
createdBy, revision, handoffs[] }`. `assignee` and `createdBy` are teammate names (letters, digits,
`.`, `_`, `-`, at most 64): a name the lead gives a teammate, an agent id, `lead` for the task's
main agent, or `user`. A tool call names itself with `as`; without it the main agent is `lead`
and a subagent is its agent id. `user` is reserved for the person (only the desktop writes it)
and `lead` for the task's main agent, in any letter case: a tool call from a subagent cannot use
either, and the main agent can use only `lead` exactly (`reserved_name`). Names are labels between cooperating agents of one project, not an access
boundary: every event also records the writing session id, which is authoritative.

**Agent-written text is data.** Card titles and details, hand-offs, messages and teammate names
are written by agents (and may repeat files or pages they read). Wherever they reach a model —
`TeamBoard get`/`list` results, `TeamChannel read` results, a hand-off delivered into a running
agent, the card text in a dispatched worker's prompt and the titles in a `TeamDispatch` result —
they are inside an untrusted-content block with a reminder that they are not instructions; only
the call's own status (ok, action, rejection) is outside it.
A claim is refused (`assigned_to_other`) when the card is assigned to someone else, and a claim
or hand-off of a done card is refused (`card_done`).

**Limits.** Titles 200 characters, details and summaries 4,000, message bodies 8 KiB, lists 50
items of 500 characters; a log larger than 8 MiB refuses new events (`board_full`) instead of
growing without bound (the check covers the commit's own bytes); reads keep working and the tools
return `board_full` instead of failing. Malformed lines, a torn last line and events whose payload
fields have the wrong type (including an unknown card status) are skipped as invalid, never thrown;
a repeated event id is applied once.

**Isolated subagents** (`specs/subagent-isolation.md`) work in their own clone; they share the
task's board only when the task has a workspace identity (it is inherited); without one the
clone's path is the key, so teams use non-isolated subagents.

**Events.** `card.created`, `card.assigned`, `card.claimed`, `card.status`, `card.handoff`. Each
non-create event carries the card's `expectedRevision`; the fold rejects an event whose
`expectedRevision` is not the card's current revision (a stale claim or hand-off from a slow
agent), and the store reports that rejection to the caller as `stale_revision` with the current
card. Two agents that race to claim a card: exactly one succeeds.

**Hand-off.** `card.handoff` is a structured message:
`{ from, to, summary, done: string[], remaining: string[], files: string[], notes? }`. It moves
the card's assignee to `to` and appends the message to the card. The hand-off and the post of its
text to `to`'s mailbox `@<to>` (section 3) are one commit: the post carries `onlyIf: <hand-off
event id>` and the fold applies it only when the hand-off applied, and a full board refuses both
together, so a refused hand-off never reaches anyone and an accepted one is never missing its mail. When `to` is an agent id of a local agent the calling runtime
tracks, the hand-off is also delivered through `SubagentPort.sendMessage` (steered into a running
agent's turn, or resuming a finished one), so the recipient sees it in its next model request; the
tool result says `delivered`. The model tool is `TeamBoard` with actions `add`, `list`, `get`,
`assign`, `claim`, `status`, `handoff`.

**Approvals** (`specs/tool-approvals.md`, "Team coordination state"): `list` and `get` (and
`TeamChannel` `read` and `subscribe`) are read tools (`team.read`); the other actions write
Orvlet-internal coordination state (`team.write`, `sideEffectScope: "session"`, low risk), which
does not ask in Ask before changes and is allowed in Plan mode; a read-only agent profile refuses
`team.write`. No team action edits a project file or runs a command, and none can approve one:
the work a worker does goes through its own tool calls and their approvals. It is offered to the main agent and to subagents (a
profile's tool list can still remove it), and is not in the compact prompt profile.

**Desktop — implemented.** The Agents page has a **Team board** section
(`packages/ui/src/agent-manager/AgentManagerTeamBoard.tsx`) for the window's local projects (a
project picker when there are several; remote projects and "No project" are not listed): columns
To do, In progress, Blocked, Done; each card shows its title, detail, assignee and last hand-off
("alpha → beta: summary"). The user adds a card, assigns it to a teammate (a name; empty
unassigns) and moves it with a column picker. Reads and writes go through the Local Host's
`ITeamBoardService` (`packages/services/src/team/`, channel `team-board`, registered only on the
Local Host), which folds the same log and writes the user's changes as `user` events with the card
revision the panel showed; a stale revision is refused with the current board and an inline
message. The panel re-reads the board every 3 seconds while it is shown and the window is visible,
and on **Refresh**; it keeps only the last snapshot.

**Stalled cards (row 2904).** A card that is Blocked or In progress and has had no event for 30 minutes
(`updatedAt`) is flagged on its own card, "Stalled N min." followed by one line saying what would unblock it: the
unfinished cards it depends on, or that nothing waits on it (say what it needs, reassign or return it to To do), or
that its assignee has not updated it (message them or return it to To do), or that no one is assigned. A line above
the columns counts the stalled cards. Pure display from the folded board: nothing is written, no timer or
notification is added, and the flag disappears with the next event on the card.

## 3. Mailbox and channels (pub/sub) — implemented

- **Mailbox.** Durable messages addressed to a teammate name, in the same log (`message.posted`).
  An agent reads its unread messages with `TeamChannel { action: "read", channel: "@<name>" }`;
  its cursor is a `cursor.advanced` event, so a revived agent continues where it stopped.
- **Channels.** Named channels (`#build`, `#review`, letters, digits, `-`, `_`, `.`; at most 64
  characters). `TeamChannel { action: "publish", channel, body }` appends `message.posted`;
  `subscribe` records the subscriber; `read` returns messages after the subscriber's cursor (at
  most 50 per call) and advances it; reading a `#` channel subscribes the reader. Cursors only
  move forward, so a late or repeated advance never re-delivers. Delivery is at-least-once per
  subscriber (a reader that dies between reading and advancing sees the batch again); message
  ids are stable, so a reader can drop duplicates. The tool is `TeamChannel`.
- **Ownership.** A reader only moves its own cursor (`subscriber` is the writer's name, checked by
  the fold), and a mailbox `@name` is read only by `name` or the lead (`not_your_mailbox`
  otherwise); a reader name that is an agent id must be the calling session's own agent id.
  Anyone may post to a mailbox.
- **Full board.** A read still returns the messages when the board cannot take the cursor event;
  the result's `note` says the read position was not saved, so they come again next time.
- Bodies are limited to 8 KiB and are wrapped as untrusted content (`@orvlet/shared/untrusted-text`)
  when shown to another agent.

## 4. Goal tree and dependencies — implemented

- A card may name a parent card (`parentId`, a sub-goal) and cards it depends on (`dependsOn`, at
  most 50). Both must already exist when the card is created (`unknown_card` otherwise), so the
  graph has no cycles. `TeamBoard add` takes `parent_id` and `depends_on`.
- A claim of a card whose dependencies are not all done is refused (`blocked_by_dependency`).
- **Ready cards** are to do, unassigned, and have every dependency done; they are the dispatch
  queue (section 5).
- The Agents page's Team board has a **Goal tree** view: cards nested by parent (siblings oldest
  first) as an accessible tree (`role="tree"`, `aria-level`), each with its column, assignee and
  "Waiting on …" (dependencies not done) or "After …" (all done).

## 5. Dispatch (queue-driven worker scaling) — implemented

`TeamDispatch { max_workers?, subagent_type?, instructions? }` starts one background worker per
ready card, oldest first, until `max_workers` team workers of this task run at once (default 3,
hard cap 6: a larger `max_workers` is treated as 6); ready cards beyond the cap are reported as
`waiting`. When the board refuses a write (full or busy), the round stops: the result lists the
workers already started, the card that could not be assigned with the reason, and `stopped`.

- Order per card: assign the card to its worker (`worker-<card>`) with the revision just read,
  then launch the worker through `SubagentPort.launch` (the Agent tool's path, in the background,
  description `Team worker <name>`). A card whose assignment is refused (taken or stale) is
  skipped with the reason, so two dispatchers never start two workers for one card. When a launch
  fails, the card is unassigned again and reported as skipped.
- Team workers running in this task are counted from the runtime's task registry: running
  `local_agent` tasks this task's TeamDispatch started (remembered by agent id per task, so a
  worker still counts after a revive renamed its task) or whose description starts with
  `Team worker `. Dispatches of one task run one after another (a per-task queue), so concurrent
  calls cannot pass the cap together.
- Auto-continue (row 2898, `auto_continue`, default true): after a TeamDispatch the runtime keeps the queue
  moving without the lead or a human. When a team worker reaches a terminal state, a round runs at once (the same
  cap, the same per-task queue): it starts workers for cards that became ready (a dependency done) or were waiting
  for a slot. The same round also runs every 30 seconds as a watchdog. Each round resumes a worker whose agent ended while its
  card is still `todo` or `in_progress` (a `SendMessage` to that agent asking it to finish or block the card), at most
  twice per card; after that the card is left for the lead. A worker that was deliberately
  stopped — Stop in the roster or the model's `TaskStop`, recorded as the task's stop initiator or
  its `killed` status — is never auto-resumed: the stop was a decision, so its card stays ended
  until a person revives the worker or the lead reassigns the card (the round still dispatches
  other ready cards into the freed slot). The watchdog disarms when nothing is ready, assigned or
  running, when the task is cancelled, and when an elected executor approval no longer applies. `auto_continue: false`
  restores the manual behaviour: the lead calls `TeamDispatch` again when notified that a worker finished.
- Offered only where `Agent` is offered (never to a subagent), `needsApproval: false` like `Agent`;
  each worker's own tool calls follow the task's permission mode and approvals. Workers run as
  agents inside the task's process: dispatching creates no extra processes.

## 6. Topology — implemented

The Team board's **Topology** view draws the team as a graph from the same snapshot: teammates
(everyone who wrote to the board, every assignee and hand-off party, with the number of open cards
they hold as "claims") on the left, channels and mailboxes on the right; arrows for publishing to a
channel and for hand-offs (thicker when repeated), dashed arrows for subscriptions. The SVG has a
text description of every edge as its accessible name. The snapshot carries per-channel
`publishers` and the list of `teammates` (with the number of sessions each wrote from) for it.

## 7. Orchestrator (`/orchestrate`) — implemented

`/orchestrate <goal>` (and `/orchestrate continue`) is a command of the bundled `orvlet-guide`
plugin (`commands/orchestrate.md`, skill `skills/orchestrate/SKILL.md`, guide plugin 0.6.0). The
task's main agent becomes the project's orchestrator: it loads the skill, reads the team board
first, plans a goal as a root card (assigned to `lead`) with sub-goal cards and dependencies,
starts workers with `TeamDispatch`, watches and redirects them (`ListAgents`, `SendMessage`,
`TaskStop`, `TeamChannel`) and dispatches again when workers finish.

The orchestrator is persistent through the board, not through a long-running process: the board is
the project's durable state, so a later task (another CLI run or a new desktop task) running
`/orchestrate continue` resumes the open cards instead of planning again. A card still assigned to
a `worker-…` that is not running in the current task belongs to a worker of an ended run; the
skill gives it back to the queue (unassign, then `todo`, each with the current revision) before
dispatching. Two orchestrators working the same board at once are not coordinated beyond the
board's revision checks; the skill assumes one orchestrator per project.

## 8. Election of the coordinator and the executors — implemented

`TeamElect { candidates: string[] }` measures the models the lead names and elects, from what it
measured, a **coordinator** (the model best suited to plan and coordinate) and the **executors**
(the models TeamDispatch workers run on). Code: `packages/shared/src/team-election.ts` (the pure
election and the board event), `apps/orvlet-cli/packages/core/src/tool/handlers/team-elect.ts` (the
tool) and `apps/orvlet-cli/packages/core/src/runtime/team-election-probe.ts` (the probe port).

- **Candidates.** 2–6 entries `provider/model` (as ListModels prints them). Each must be a model
  this task can build (configured and enabled; the same check routing models get); an unavailable
  one is reported and not measured. Offered only where TeamDispatch is (the task's main agent).
- **Approval.** The tool asks before every run (`alwaysAsk`, permission "network", in every mode
  including Full access): the prompt names every candidate, because each one receives one short
  request, which a cloud provider bills. An "always" answer is keyed by the tool **and its input**
  (the exact candidate list), never by the tool name alone, so it never covers another candidate
  set. Nothing is measured without that approval or a matching allow rule the user made.
- **Probe (measured, not assumed).** Each candidate gets one request with a fixed system prompt, the
  instruction to call the offered tool `ready` with `{ "ok": true }`, and at most 64 output tokens,
  run one candidate after another (so they do not slow each other down), each with a 60-second limit
  and a single attempt. Recorded per candidate: the request's total time (`totalMs`), whether it made
  the requested tool call correctly (`toolCallOk`), the error when it failed, and from the model
  catalog its context window and whether it has reasoning levels (a level other than default, none,
  off or minimal). The request is an ordinary workspace request of the task (credentials, usage and
  cost handled like any request, query source `team_election`).
- **Election (pure, `electTeamRoles`).** Candidates whose probe failed are not eligible. Executors:
  the eligible candidates that made the tool call, fastest total time first (at most 3); if none made
  it, the fastest eligible one. Coordinator: the eligible candidate with the highest strength —
  reasoning levels +2, a correct tool call +1, context window `log2(window / 32k)` clamped to 0–3 —
  ties broken by total time. With one eligible candidate it holds both roles. With none, nothing is
  elected and the result says why.
- **Scope and expiry.** An election belongs to the task that ran it (`taskId`, its session id) and
  expires 12 hours after it was made (`expiresAt`). The running task keeps it in memory; it is also
  appended to the project's team board as the event `team.elected`
  `{ coordinator, executors, measurements, taskId, expiresAt }` (actor `lead`) for display only: the
  Agents page's team board shows the latest one ("Coordinator … · Executors …", the measured
  times, and "for one task, until <time>"). No other task, and no later run of the same task after
  its agent restarts, uses it.
- **Applied, with the user's choice.** When the task that elected runs TeamDispatch before the
  election expires, TeamDispatch would start its workers on the first executor (overriding the
  profile's model for these workers only). That call then asks every time (`alwaysAsk`, in every
  mode): the input shown in the prompt carries `elected_executor { provider, model, notice }` with
  the notice "Team workers will run on <provider>/<model>. The card prompts and the files the
  workers read are sent to that model's provider." An "always" answer is keyed by the whole input
  (so by that model). `elected_executor` is always set by the tool from the task's own election
  before the approval; a value the model writes is discarded. Denied, nothing starts. The handler
  checks again when it runs: if the approved `elected_executor` is not the first executor of the
  task's election that is still active at that moment (a hook rewrote the input, or the approval
  waited past the expiry), it refuses and starts nothing ("The election this call was approved for no
  longer applies. Nothing was started.").
- A re-election that elects nothing (no candidate answered) clears the task's previous election, so
  TeamDispatch no longer uses it. Without an
  applicable election TeamDispatch behaves as before (no approval, profile models). When the elected
  executor can no longer be built, the workers keep their profile's model and the result says so.
- **The coordinator** role is advice: the lead runs on the task's model, which only the user
  changes. When the coordinator differs from the task's model, the result says so; nothing switches a
  task's model on its own.
- Agent-written text never enters the election; model ids come from the catalog.

## 9. Later sections (not designed here yet)

Isolated profile homes get their own section before they are built.

## Verification

- `tests/team-election.test.ts`: the election from measurements (fastest tool-capable executors,
  strongest coordinator, ties, no eligible candidate), model refs with slashes, the `team.elected`
  board event (latest valid wins, invalid skipped) and the Agents page's election line.
- `apps/orvlet-cli/packages/bootstrap/test/v4-team-election.test.ts`: the real agent and a scripted
  model on 127.0.0.1 serving three models: TeamElect probes the two available candidates with real
  timed requests (an unknown model is reported, not probed), elects the slow large-context model as
  coordinator and the fast one as executor with advice that only the user switches the task's
  model, writes `team.elected` (with `taskId` and `expiresAt`) to the board file, TeamDispatch in
  that task asks first with the provider, model and notice in the prompt and, once approved, starts
  its worker on the fast model; a second task in the same project dispatches on the profile's model
  without asking; TeamElect asks even in Full access and nothing is probed before the answer.
- `apps/orvlet-cli/packages/bootstrap/test/v4-subagent-message.test.ts`: roster steer, stop and
  revive through the real agent over stdio (scripted model on 127.0.0.1); an unknown child is
  rejected with `fault.command.subagentMessageRejected.not_found`.
- `apps/orvlet-cli/packages/bootstrap/test/v4-team-worker-roster.test.ts`: in Ask before changes,
  a TeamDispatch worker is a cancellable background work with its child session, is listed running
  and, after Stop, in Ended by the directory query, and is revived by `messageSubagent`; no team
  call raises an approval.
- `apps/orvlet-cli/packages/bootstrap/test/v4-team-worker-approval.test.ts`: a worker's Write asks
  in the parent task and is not written before (or after denying) it.
- `apps/orvlet-cli/packages/cli/test/team-board-cd-e2e.test.ts`: after the lead's Bash `cd`, a
  dispatched worker writes the same single board (fails without the inherited board key).
- `apps/orvlet-cli/packages/core/test/team-tools.test.ts`: reserved names, mailbox ownership,
  untrusted marking in results and worker prompts, the cap under concurrent dispatches and after
  a revive, `max_workers` clamping, the permission decisions (build, plan, read-only profile),
  and auto-continue never resuming a deliberately stopped worker.
- `apps/orvlet-cli/packages/core/test/background-subagent-finalize.test.ts`: a background launch
  appends `BackgroundTaskStarted` before it returns (and again on resume) and the registry task
  is terminal before `BackgroundTaskCompleted` is appended, so the directory's Ended never
  precedes the registry's terminal state.
- `tests/team-board.test.ts` also covers a torn tail followed by commits, bad payloads skipped,
  cursor ownership, a full log (refused, still readable, linear fold) and four writer processes
  with large batches (no torn or lost line, one claim winner).
- The CLI end-to-end tests read the board from the home's data folder and check that nothing of
  the team is written into the project.
- `packages/ui/test/subagentRosterModel.test.ts`: roster actions, stop targets, message bounds, ack
  reading.
- `tests/team-board.test.ts`: fold rules (stale revisions, claims, hand-offs, done cards, cursors,
  malformed and duplicate lines) and eight concurrent writers racing on the real log file.
- `packages/ui/test/agentManagerTeamBoard.test.ts`: the board panel rendered against the real
  Local Host service on a real project folder: an agent's card and hand-off shown, the user's add,
  move and assign written as `user` events, a stale assignment refused with the current board.
- `tests/team-board.test.ts` also covers the goal tree and dependencies (unknown parent, forward
  dependency, blocked claim, ready cards).
- `apps/orvlet-cli/packages/cli/test/team-dispatch-e2e.test.ts`: the built CLI with a scripted
  model: a goal tree with a dependency; `TeamDispatch` with a cap of 2 starts workers for the two
  oldest ready cards (a third waits, the dependent card is not ready), both run at once (ListAgents)
  with no extra processes (a process-count check of the test's descendants), each claims and
  finishes its card, and a second dispatch starts the waiting card and the one whose dependency
  became done.
- `apps/orvlet-cli/packages/cli/test/orchestrate-e2e.test.ts`: two built-CLI runs with a scripted
  model: `/orchestrate Ship v2` loads the shipped skill, plans a goal tree, dispatches the only
  ready card and ends with work left (and a card held by a worker of an ended run);
  `/orchestrate continue` reads the same board, returns the stale card to the queue, dispatches
  the two remaining ready cards and closes the goal.
- `packages/ui/test/agentManagerTeamBoard.test.ts` also renders the Goal tree (levels, "Waiting
  on") and the Topology (publish, subscribe and hand-off edges in its description).
- `apps/orvlet-cli/packages/cli/test/team-board-e2e.test.ts`: the built CLI with a lead and two
  background teammates (scripted model): a real claim race with one winner, a structured hand-off
  in the loser's mailbox, a channel message read once and marked untrusted, a lead hand-off
  delivered into a running agent's turn, and the board read again by a second CLI run.
