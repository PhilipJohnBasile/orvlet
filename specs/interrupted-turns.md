# Interrupted turns

## Goal

A turn can end without finishing: the Mac sleeps, Orvlet quits, the agent process crashes or the
connection to the model drops. Today the transcript shows such a turn as stopped
(`specs/stop.md`, "After a restart") and nothing more. The user has to notice it and re-explain
what to do, and nobody is told that a tool call may have half-run.

After this change the task shows a clear **Interrupted** state with **Resume** and **Discard**:

- **Resume** continues the task from its last completed step. It starts one new model step with
  the stored conversation, never replays a tool call, and tells the model which tool calls have an
  unknown outcome.
- **Discard** keeps the transcript as it is and removes the Interrupted state. Nothing is sent to
  the model.

A turn the user stopped (Stop, Escape) is never Interrupted; it stays Stopped.

## Ownership and event order

```text
Main (powerMonitor) ── suspend/resume ──▶ each window's Local Host ── workspace/powerResumed ──▶ agent CLI
agent CLI (single owner of the session and its store)
  detect (pure: transcript + interruption entries) ──▶ TurnInterruptionChanged event ──▶ v4 projection
  v4 command resumeInterruptedTurn / discardInterruptedTurn ──▶ CommandInbox ──▶ handler
renderer: snapshot.interruption ──▶ banner ──▶ v4 command
```

- The agent CLI that owns the session is the only owner of the Interrupted state. It is derived
  from the stored transcript and from session entries of type `runtime/turn_interruption`; it is not
  kept anywhere else. The Host and Main keep no task state for it: Main only records when the Mac
  went to sleep, the Host only forwards the wake to its agent processes.
- The conversation snapshot carries it as `interruption` (additive, default `null`), updated through
  the `turn_interruption_changed` session event (`{ interruption: TurnInterruption | null }`) and
  seeded on cold hydration from the detection below. It is a non-activity event (it never bumps the
  task's last-activity time).
- Commands go through the normal v4 `CommandInbox` admission (duplicate detection, stale-run
  guard, owner/lease routing unchanged).

## The Interrupted state

```ts
TurnInterruption = {
  anchorMessageId: string;        // the user (or model-only trigger) message that started the turn
  reason: "ended" | "sleep" | "network";
  interruptedAt: number;          // ms; last stored activity of the turn
  unknownToolCalls: { toolCallId: string; toolName: string; title?: string }[]; // at most 20
  pendingModelStep: boolean;      // the turn stopped between a tool result and the next model request
  failureDetail?: string;         // at most 500 characters: why the turn stopped, in the words of
                                  // whoever reported it (row 3107: an external agent's limit text)
}
```

Detection (`detectTurnInterruption`, pure, `apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/turn-interruption.ts`)
looks only at the **last** turn of the active history (a later turn supersedes an earlier
interruption):

| Last turn | Result |
| --- | --- |
| A resolution entry (`resumed` or `discarded`) names its anchor | none |
| A marker entry names its anchor (written before the agent stopped a turn stalled by sleep, or by the host when an external agent stopped on a subscription limit, row 3107) | Interrupted, reason of the marker; the marker's `failureDetail`, when present, is carried into the state |
| A tool part is `pending` or `running` | Interrupted `ended`; those calls are unknown-outcome |
| No assistant message, or the last one has no completion time and no error | Interrupted `ended` |
| The last assistant message finished with tool calls whose results are all stored | Interrupted `ended`, `pendingModelStep` |
| The last assistant message failed with a connection error (connection reset or refused, socket closed, fetch failed, stream idle or stale connection, request timeout) | Interrupted `network` |
| The last assistant message or a tool part was cancelled (Stop) | none (Stopped) |
| Anything else (completed, or failed for another reason) | none |

A session whose turn is running in this agent process is never Interrupted: the running turn is
shown as running (checked before detection on cold hydration).

## Sleep

- Main listens to `powerMonitor` `suspend` and `resume` (it already wakes the scheduler on
  `resume`). On `resume` it posts `power-resumed { suspendedAtMs?, resumedAtMs }` to every window's
  Local Host. No `pmset`, no wake lock and no prompt are involved.
- The Host sends `workspace/powerResumed { suspendedAtMs?, resumedAtMs }` to each running agent
  process it manages. An older agent without the method answers "method not found", which is
  ignored.
- The agent watches every session that has a running foreground turn at that moment for 20 seconds
  (`graceMs`, 1–120 s, optional in the request). Any session event of that turn (streamed text,
  reasoning, a tool call starting or finishing, a retry notice, the end of the turn) is progress
  and ends the watch. So is any body chunk of the turn's streamed model response: a fetch layer in
  the model adapter (`stream-activity-fetch.ts`) reports each chunk through the request's invocation
  context (`onProviderStreamActivity`), because text can be held back before it becomes an event
  (local `<think>` detection holds up to 256 characters, text tool calling holds whole replies). A
  turn that is running a tool is not watched (a long command is not a stall).
- When the grace period passes without progress, the agent writes the marker entry
  (`{ kind: "marker", anchorMessageId, reason: "sleep", suspendedAtMs?, resumedAtMs }`) and then
  stops that foreground execution with `stopActiveForegroundExecution({ expectedForegroundExecutionId })`
  — the id captured when the watch started. If the turn changed in between, the stop is a no-op
  (stale-run defense) and the marker names an anchor that is not the last turn, so it has no effect.
- After the stopped turn has settled, the agent emits `turn_interruption_changed` with the detected
  state (`reason: "sleep"`).

## Quit and crash

Nothing runs when the process dies. The stored transcript already shows what was in flight
(`specs/stop.md`); the next agent process detects the interruption when the task is opened
(cold hydration) and seeds the snapshot. This covers Quit while a turn runs, a crash of the agent
or of the Host, a crash of Main and a forced kill.

When the agent's input ends (Main quit or died, or the Host went away) the agent shuts down and
aborts a still-running turn with a system stop, which stores it as cancelled and would read as a
user Stop. So before anything is aborted, shutdown writes an `ended` marker entry for each running
turn (`markRunningTurnsEndedForShutdown`, bounded to 2 seconds); the marker takes precedence over
the cancellation, and the next process shows the turn Interrupted with Resume. An explicit user
Stop never writes a marker and stays Stopped. Test:
`apps/orvlet-cli/packages/bootstrap/test/v4-interrupted-resume.test.ts` (input closed mid-turn →
Interrupted `ended`; user Stop → no interruption).

## Accepted runs that never started (row 3177)

A message can be accepted and then lose its agent before its turn starts: the agent is killed, or
the Mac loses power, between admission and the first stored step. Such a run is retried **once**,
by the agent that next owns the task, through the same `CommandInbox` admission as the original
command. A run that started is never retried: it follows the Interrupted rules above.

### The two boundaries

- **Accepted.** `CommandInbox` admitted the command and its durable input record exists
  (`session_input`, id `queue_<commandId>`, status `admitted`).
- **Started.** The store transaction `promoteSessionInput` committed: the record is `promoted` and
  the user message carrying `anchor.sourceCommandId` is in the transcript, both or neither. No model
  request and no tool call of the run happens before this transaction.

A run is *accepted but never started* when its record is still `admitted`, its delivery is
`startNow` and no transcript message names its command. Queued inputs are not part of this rule:
they are restored to the queue (`specs/session-auto-reconnect.md`).

### Which runs can be retried

Only a run the stored record can reproduce exactly. At admission the agent stores a retry snapshot
in the record (`payload.unstartedRunRetry`, version 1):

```ts
{ v: 1, commandId, clientId, branchGeneration, workspaceKey, payload }
```

- It is written for `sendText`, and only when the payload holds nothing but `text`,
  `attachments`, `requestedDelivery: "startNow"`, `sendNowMode`, `modelSelection`, `mode`,
  `planEnabled`, `automationId`, `toolDisallowlist`, `runPrincipal` and `browserAmbientContext`.
  `payload` is that validated payload, unchanged.
- It is also written for the first message of a new task (`createSession` with `firstInput`, which
  is how the desktop sends it). Its fields (`text`, `attachments`, `modelSelection`, `mode`,
  `planEnabled`, `toolDisallowlist`) are a subset of the ones above; `payload` is the validated
  `firstInput`. The task and its configuration already exist when the record is written, so the
  retry is a `sendText` to that task under the same command id. The record keeps naming
  `createSession` as its source, and `commands/query` for the creating command answers `accepted`
  with the task's id while the retry waits and after it started.
- A command with `scheduledOperation`, `freshProviderSession`, `repairOwner`,
  `asyncQuestionAnswer`, `context_refs`, `heldQueueDisposition`, `expectedHeldQueueItemIds` or
  `modelExecution` gets no snapshot. Each of those has its own owner, reservation or secret, or a
  decision the user confirmed against state that is gone after a restart.
- `branchGeneration` is the task's branch generation and `workspaceKey` is
  `workspaceIdentity?.trim() || workspacePath`, both as they were at admission.
- A record without a valid snapshot (an older build, another command type, a guide) keeps the
  existing restart rule: `discarded` / `session_resumed`.

The classifier `unstartedRunRetryCandidate` (`@orvlet/core`) reads the record only. Both restart
sweeps (the runtime resume sweep and the protocol cold-load of command facts) use it and leave a
candidate `admitted`; neither decides the retry.

### Run identity and the retry marker

The identity of a run is `{ sessionId, commandId, queueItemId, admittedSequence, admittedAt }`: the
last two are assigned by the store when the record is first written and never change, so a later
record under the same command id is a different run.

The marker is the session entry `runtime/admission_retry`, id
`admission-retry:<sessionId>:<queueItemId>`, data
`{ v: 1, commandId, queueItemId, admittedSequence, admittedAt, logEpoch, claimedAt }`.

- **Written** once, with `appendSessionEntryOnce`, by the claim below. The append is one SQLite
  transaction that also requires the task row to have the claiming agent's directory and workspace
  key and the branch generation of the snapshot; the agent's serving check runs immediately before
  it. Two agents that race write one marker.
- **Read** by every later claim for the same record: a marker means the retry was spent.
- **Never changed or removed** while the task exists. It is deleted with the task's history.

### Admission of the retry

On a cold resume the gateway lists the candidates of the task in `admittedSequence` order and hands
each to `CommandInbox.retryUnstartedRun` with its identity, the stored command and the log epoch of
this run of the task. This happens at most once per task in an agent process: candidates only come
from a process that ended. The inbox then does, in this order:

1. Validates the stored command (always a `sendText`, also for a first input) with the normal
   envelope schema and requires it to match the identity (same task, same command id,
   `queue_<commandId>`). A mismatch is refused.
2. Takes the per-command gate. A command this process already holds (in flight, a live input, or a
   settled result) is answered from that fact and not retried.
3. Takes the per-task admission gate, in arrival order with every other command.
4. Refuses a retry whose log epoch is not the task's current one (`proto.staleLogEpoch`): a retry
   proposed by an earlier run of the task writes nothing and starts nothing.
5. Runs the unchanged admission checks (task exists, epoch fence, row target, guard).
6. **Claims** the retry (`claimUnstartedRunRetry`, implemented by the session owner). The claim
   re-reads the record and refuses unless all of these hold; the first failing check names the
   reason:
   - the agent is serving, owns this task record, no other agent drives the task, and the stored
     task has the agent's directory and workspace key (`retry.notOwner`);
   - the record exists for this task, is `admitted` / `startNow`, and has the same
     `admittedSequence` and `admittedAt` (`retry.identityMismatch`);
   - no transcript message names the command (`retry.started`);
   - no turn of the task is running in this agent, no transcript message is newer than the
     admission, no input admitted later was promoted, the last turn is not Interrupted, and the
     task still has the branch generation and workspace key of the snapshot (`retry.superseded`);
   - no marker exists (`retry.alreadyRetried`);
   - the marker append succeeds (`retry.notOwner` when the store refuses it: ownership or the
     branch changed between the checks and the append).
7. Asks Host run admission last, exactly as for a new command, so role, budget and learner policy
   are checked again and the turn-scoped tool limits of the lease apply.
8. Pins the command in flight and returns it for execution with the next admission sequence.

The gateway executes it as it executes any admitted command: the same handler, the stored
`toolDisallowlist`, `automationId`, model, mode and approvals. The record is written again under the
same id (it stays `admitted` and keeps its `admittedSequence`) and is promoted when the turn starts.

A refusal at any step, and a retry whose execution fails before the turn starts, ends the same way:
the record becomes `discarded` / `session_resumed`, the cached command facts of the task are
dropped, and `commands/query` answers `fault.command.inputDiscardedOnRestart`. A window that still
has its own note of the message then offers it with **Send again**. A step-4 refusal (stale epoch)
and a `retry.notOwner` refusal write nothing: an agent that is not the owner must not settle the
record.

Limit: the **Send again** offer comes from the window's note of sent commands (localStorage),
which Chromium writes to disk on its own schedule. After a hard kill of the whole application that
note can be missing; the message is then only in the agent's record, as `discarded`, and the pane
shows nothing for it. This is the existing limit of every input discarded on restart, not a new
one; a retried run does not depend on the note.

### Exactly once

- At most one retry per accepted run: the marker is appended before the retried command executes,
  and a second claim finds it. If the agent dies again before the turn starts, the next owner finds
  the marker and discards the input (as above).
- At most one start per run: a claim requires that the run never started, and only the single owner
  of the task can claim. A run that started is never claimed, so it is never run again.
- Preparation that runs before the start boundary (`UserPromptSubmit` hooks, memory recall, the
  model readiness check) can run in both attempts. Nothing of it is stored in the transcript.

### Order

The retry is admitted inside the cold-resume window of the task (the gateway's READY flight):
commands and `commands/query` for the task wait for that window, so a message sent after the
restart is admitted behind the retried run, and a second copy of the same command is answered as a
duplicate. The restored queue's drain check (`onSessionResumed`) runs after the retries, so a
restored queue stays behind the retried run exactly as it would behind any running turn. Several
candidates are retried in `admittedSequence` order, one at a time; once the first has started, a
later one is superseded and discarded.

While a candidate waits (the task is not loaded yet), `commands/query` answers `accepted` for it
from the durable record, not `unknown`, so no client offers a second send.

A task the agent loaded outside the READY window (a journal read, `session/resume`) gets the same
check before its first subscription is answered. Commands for such a task are not held back by
READY, so there the order is the inbox's own: the per-task gate in arrival order, with a second
copy of the command answered from the fact the inbox already holds.

### Stop, cancel, quit and restart

- **Stop.** A `stop` sent after the restart waits behind the retry like any command and then stops
  the running turn, which is Stopped. A run whose handler failed or was cancelled before it started
  is `cancelled`, not `admitted`, and is never a candidate.
- **Quit.** When the agent's input ends while a command is between admission and start, the command
  either finishes its normal failure path (`cancelled`, no retry) or the process exits first
  (`admitted`, one retry).
- **Interrupted turn.** A candidate is not retried over an Interrupted last turn: the user decides
  with Resume or Discard, and the unstarted message is discarded as above.
- **Rewind, fork, move.** A changed branch generation or workspace key supersedes the run, so a
  run accepted on an earlier branch or for another workspace is never resurrected. A fork copies
  neither the record nor the marker.
- **Application restart.** The rule applies after an agent restart and after an application
  restart alike. Row 3134's hold applies to the restored queue only.

## Network

A turn whose model request finally failed with a connection error (after the normal retries) is
Interrupted `network`: live, right after the turn failed, and on the next cold hydration.

## External agent limit (row 3107)

An external agent turn that fails because the agent stopped on a subscription or usage limit
(`specs/external-agents.md`) leaves no assistant message in the transcript, so detection alone can
only say the turn ended. When the owning host observes that `TurnError` (an external-agent
`agent_error` whose message names a limit, quota or reset), it writes a marker entry for the turn's
anchor with reason `ended` and `failureDetail`: the agent's own limit text as the adapter reported
it (a Unix reset time already turned into a readable "Resets <time>" by the adapter), at most 500
characters. Detection carries the detail into the snapshot state and the banner shows it under the
reason, so the user sees which limit stopped the turn and when it resets instead of only the fixed
reason. Other failures (including the built-in agent's provider rate limits) write no marker and are
unchanged. Resume and Discard keep their meaning; the detail is display text only and is never sent
to a model.

## Tool calls with an unknown outcome

- A tool call that was pending or running when the turn was interrupted may or may not have taken
  effect. It is never run again automatically: Resume does not replay stored tool calls, and the
  model context carries this result for such a call (unchanged transcript, model history only):
  "The turn was interrupted while this tool call was running. Its outcome is unknown: it may or
  may not have taken effect. Check the current state before repeating it."
- The banner lists them ("Outcome unknown: Bash — npm install"). The transcript rows keep their
  Stopped state.
- A tool the model decides to call again after Resume goes through the normal approval rules like
  any other call.

## Resume and Discard

- `resumeInterruptedTurn { anchorMessageId }` and `discardInterruptedTurn { anchorMessageId }` are v4
  commands without `baseRevision`; the anchor is their compare-and-set key.
- Both are refused while the task runs a turn (`activeTurn`), and are a no-op
  (`guard.interruptionChanged`) when the current interruption is missing or names another anchor, so
  a second click, a second window or a late command never starts a second continuation.
- Both first write the resolution entry (`{ kind: "resolution", anchorMessageId, resolution }`), then
  emit `turn_interruption_changed { interruption: null }`. The entry is written before anything
  else, so a crash during Resume never offers the same Resume again (the new continuation turn is
  then the last turn and is judged on its own).
- Resume then starts one model-only turn (`inputSource: "interruption_resume"`, hidden like goal
  continuations) whose message tells the model that the previous turn was interrupted, why, which
  tool calls have an unknown outcome, and to continue from the last completed step. The turn uses the
  task's current model, mode and approvals.
- Sending a new message instead also clears the Interrupted state (the new turn is the last turn).

## Working-tree snapshots and Restore files

A crash can leave the project half-changed: some files written, a command partly run. Resume lets
the agent continue from there; **Restore files** instead puts the project's files back to how they
were when the interrupted turn started, and can be undone.

- **Snapshot at turn start.** When a turn starts in a Git work tree, the agent that owns the session
  records the files of the **project folder** as a Git commit object (`captureWorkspaceSnapshot`,
  `apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/workspace-snapshot.ts`): a temporary copy
  of the index, `add -u` for tracked changes and `add` of untracked, not ignored files up to 20 MB
  each (at most 5,000 files and 200 MB in total; larger ones are listed as skipped), all limited to
  the project folder's pathspec, then `write-tree` and `commit-tree` with HEAD as parent. When the
  project is a subfolder of a larger repository (a monorepo, or a home folder under Git), nothing
  outside the project folder is hashed, compared or restored: those paths keep the index's state in
  the snapshot and every comparison and restore is limited to the project folder. Additional project
  folders (`specs/multi-folder-projects.md`) are not included. An untracked nested repository is
  skipped (listed with the skipped files), as `git add` does. The user's index, working tree,
  branches, tags and stash are never touched and nothing is pushed.
- **Git runs contained.** Every Git call of snapshots and restores (capture, `write-tree`,
  `commit-tree`, comparisons, restore, refs) runs through one helper that passes its settings as
  `GIT_CONFIG_COUNT` variables: hooks disabled (`core.hooksPath=/dev/null`), no fsmonitor, no
  submodule recursion, no signing, no automatic maintenance, no pager, every network protocol
  refused, no credential helper and no lazy fetch. The user's global and system Git configuration do
  not apply (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`), so a globally installed filter
  such as Git LFS never runs. The user's ignore rules still apply: their global (or system)
  `core.excludesFile` is read by the hardened configuration scan (includes and `includeIf` resolved
  by Git, no program run) and passed explicitly to the calls that list untracked files, unless the
  repository sets its own; `~/` is expanded as Git does, and any other value Orvlet cannot resolve
  refuses the snapshot. The default `$XDG_CONFIG_HOME/git/ignore`, `.gitignore` files and
  `info/exclude` apply as usual. As a second line of defence, untracked files whose names say they
  hold credentials (`.env` and its variants except templates such as `.env.example`, `.envrc`,
  `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, SSH private keys `id_*`, `*.pem`, `*.key`,
  `*.p12`/`*.pfx`, keystores, `*.tfvars`/`*.tfstate`, `service-account*.json`, `credentials.json`,
  `kubeconfig`, `.aws/credentials`, `.docker/config.json`, `.kube/config`, gcloud credential files)
  are never stored even when nothing ignores them; they are listed as skipped and recorded as
  uncaptured, so a restore never deletes them. Tracked files are the user's own committed choice
  and are captured as before. Inherited `GIT_*` variables (`GIT_DIR`, `GIT_WORK_TREE`,
  `GIT_INDEX_FILE`, …) are not passed on. No attributes apply: `GIT_ATTR_SOURCE` names the empty
  tree (so `.gitattributes` files are not read) and `core.attributesFile`, `core.autocrlf` and
  `core.safecrlf` are switched off, so no filter, end-of-line, `ident` or `working-tree-encoding`
  conversion runs and files are stored and restored as their exact bytes. Git still reads the
  repository's `info/attributes`; a repository with rules there gets no snapshot.
- **No programs from repository configuration.** When the repository's own configuration (or a file
  it includes, including `includeIf` and `config.worktree`) names a program Git would run — a hook
  defined in configuration (`hook.*`, Git 2.54, which `core.hooksPath` does not switch off), a
  content filter (`filter.*`), a diff driver (`diff.*.textconv`, `diff.*.command`, `diff.external`),
  a merge driver, a pager or editor, a trailer command, `gc.recentObjectsHook`,
  `uploadpack.packObjectsHook`, a tool command (difftool, mergetool, browser, man, guitool),
  `core.worktree`, `attr.tree` or `trace2.*` (audited against `git help config` of Git 2.54),
  `core.fsmonitor`, `core.alternateRefsCommand` or `gpg.*` — no snapshot is taken (the agent logs
  why) and Restore is refused. Orvlet never runs a program named by repository configuration without
  the user, and a turn start happens without asking. The check reads only those key families
  (`git config --get-regexp`) and fails closed: an error, a timeout or output over the limit also
  means no snapshot. Every value of a command key counts (a filter command named `off` is still a
  program); only `core.fsmonitor` switched off and `filter.*.required` are not programs. Git itself
  is found once on the absolute entries of `PATH`; a repository's own `git` file (an empty or
  relative `PATH` entry) never runs.
- **Racy edits.** The private index copy keeps the index's timestamps, so Git's racy-entry check
  still re-reads a file edited in the same second as the last index write (a same-size edit is not
  missed).
- **What was left out.** Each snapshot records in its commit message the paths it did not hold:
  ignored files (an ignored folder as one entry) and skipped files. When the record is missing or
  over 5,000 entries, restoring to that snapshot is refused if it would delete anything.
- **Keeping the snapshot.** The commit is kept alive against Git's garbage collection by a ref in a
  private namespace, `refs/orvlet/snapshots/<session>/turn-start` (and `…/undo` after a restore),
  written with hooks disabled. The refs exist only while they can be used: a turn that completes
  normally removes them, the next turn replaces them (also in the previous repository when the
  project moved to another one), and Resume or Discard removes them. A stopped or failed turn keeps
  them, because it may be shown as Interrupted (sleep, lost connection). Refs whose snapshot is older
  than 14 days are removed from a repository whenever a new snapshot is taken in it; this also covers
  a stopped turn nobody resumed or discarded and a task deleted in the desktop (deleting a task removes its history,
  `specs/task-history-deletion.md`, but not these refs, which hold workspace files, not conversation text). While
  they exist they appear in `git for-each-ref` and `git log --all`. A folder that is not in a Git
  work tree gets no snapshot. The snapshot runs next to the turn's first model request; if a tool call
  of the turn started before it finished, the snapshot is marked `late` and the banner says so.
- The snapshot is stored as the session entry `runtime/workspace_snapshot` (one per session, the
  latest turn): `{ anchorMessageId, commit, folder, root, scope, takenAt, late, skippedFiles }`.
  Entries of an earlier format without `folder` and `scope` are ignored.
- **Detection.** When the last turn is Interrupted and the latest snapshot names its anchor, the
  agent takes a second snapshot of the files as they are now (as the crash left them, unless someone
  edited them since), compares the two (`diff --name-status --no-renames`) and adds
  `files: { takenAt, late, changedCount, changedPaths (at most 50, relative to the repository's top
  folder) }` to the interruption; the comparison is limited to the project folder. With no
  difference, `files` is omitted.
- **Restore.** The v4 command `restoreInterruptedFiles { anchorMessageId, target: "turnStart" |
  "undo" }` (admitted through `CommandInbox`, refused while a turn runs, a no-op when the
  interruption changed) first snapshots the current files of the project folder (the undo point,
  pinned as `…/undo`), refuses before writing anything when the project folder is no longer the same
  place in the repository, when any path to write or delete would lead outside the project folder's
  real path through a link (checked on the real path of the nearest existing parent folder), or when
  restoring would replace anything the undo point does not hold: an existing file or link where a
  folder is needed on the way (for example an oversized or ignored file, or an ignored link, now
  where the target has a folder) or the path itself; or when a path to write or delete differs only
  in letter case or Unicode form from a name on disk or in either snapshot (APFS treats such names
  as one file, so a case-only rename such as `Notes.txt` to `notes.txt` could otherwise delete the
  file). Left-out paths are also compared by folded name. Every path is checked again right before it is
  deleted or written, so a folder swapped for a link after planning is refused, not followed. It
  then records the undo point (pins `…/undo` and stores `undoCommit` and `restoredAt`) **before**
  writing anything, so a failure to record writes nothing and a restore that stops halfway can still
  be undone. Then, for every path under the project folder that differs: deletes files proven absent
  at the target (a link is removed itself, never followed); a file the target left out (ignored or
  skipped when it was taken, for example a `.env` the turn un-ignored) may have existed then and is
  left untouched; a left-out file that already has the target's content needs nothing; and writes the target's content
  for the others (`restore --source=<commit> --worktree`; the index and HEAD are unchanged). A path
  the target has but the current snapshot does not, while a file exists there (too large or ignored
  now), stops the restore before anything is written, naming it. The result is stored on the entry
  (`restoredAt`, `undoCommit`) and published: the banner then offers **Undo restore**, which
  restores `undoCommit` the same way. An undo point that already exists is never replaced: a second
  Restore after one that did not finish (an error, or the agent killed) keeps the first undo point,
  which holds the files as the crash left them. Undo is allowed while every path it would change is
  still in either its turn-start or its undo-point state (so a restore that stopped halfway, even by
  a kill, can be undone), and refused when a path is in neither (someone changed it after or during
  the restore), so that change is never overwritten. Restore does not resolve the interruption: Resume and Discard
  still work (a restore followed by Resume continues the conversation over the restored files).
- The agent's stale-file guard catches the change: a file the agent read before is re-read before
  it is edited.

### Limitations

- Submodules are neither snapshotted nor restored; their changes are not reported. Files marked
  skip-worktree or outside a sparse checkout are snapshotted from the index, not from disk, and
  restoring writes them to disk like any other file. Paths longer than the system allows are not
  captured by Git and cannot be restored.
- A file whose name on disk is in a different Unicode form than Git records (for example an NFD
  name from a macOS app) makes a restore that touches it refuse, even when nothing would be lost.
- The checks run immediately before each Git call, but a change to `.git/config` (such as a hook
  added in configuration) made in the moment between the check and the call is not caught.
- A file edited by another program after Restore took its undo point and before Restore wrote it is
  overwritten; Undo then brings back the version from the undo point, not that edit.

### Shell-inclusive turn receipts (cross-reference)

The capture used here is also taken, as a tree only (no commit, no ref), at the start and end of every
main turn so the turn's Changes card and the Last turn Review scope include shell-made edits
(`specs/review-and-diff.md`, "Shell-inclusive turn receipts"). The turn-start snapshot above, its refs and
Restore files are unchanged and independent of it.

## Command output of unknown-outcome calls

For each unknown-outcome `Bash` call the interruption carries `outputTail`: the last 20 lines (at
most 4,000 characters) of the command's output file, which the agent writes to disk while the
command runs (`~/.orvlet/cli/exec/<session>/<call>-stdout.log`) and which survives a crash. The
banner shows it under the call, so the user can see how far the command got. Integrated terminal
tabs of the window are not part of this (their scrollback is owned by the window's terminal
service and is not saved).

### Background commands running when the agent ended

Background Bash commands (`run_in_background`) outlive the call that started them, so they are
never unknown-outcome calls; they end with the agent (parent-death watchdog). The interruption
also carries `backgroundCommands`: the background Bash calls **of the interrupted turn** (from the
user's prompt that started it, also when a background notice continued it; when the anchor is not
stored, everything after the last rewind notice, fork notice or compaction summary, and never
before that point) whose completion
notice (`<tool-use-id>` in a stored background-task notice) is not
in the transcript, newest first (at most 20). A missing notice does not prove a command still
runs, so each gets its state from the agent that owns the session: when that agent's background
task state (its session projection, fed by the task registry) has the call, a running one is
`state: "running"` and a finished one is left out; when it does not, or reports it "lost" (the agent that started it has
ended), the state is `"unknown"`. Each carries its title and the last 20 lines of its output file
(the same `<exec>/<session>/<call>-stdout.log` file and limits as above), passed through the shared
secret redaction (`redactSecretText`) like every output tail in the banner. The banner lists them
under "Background commands this turn started that reported no result:" with "still running" or
"outcome unknown: the agent that ran it has ended", and their output on demand. Nothing is
restarted. This is part of an interrupted turn's state only: a task whose last turn finished
normally shows no banner even if a background command was still running when the agent ended.

## Interface

- The conversation shows a banner above the composer while `snapshot.interruption` is set:
  **Interrupted** with the reason ("The Mac went to sleep while this turn was running.", "Orvlet or
  the agent stopped while this turn was running.", "The connection to the model was lost."), the
  unknown-outcome list, and **Resume** / **Discard**. It is not shown for temporary chats that are
  gone, and it is read-only in read-only panes.
- The buttons are disabled while their command is in flight; a rejected command shows a toast.
- With `files`, the banner says how many files changed since the turn started (listing up to 50 on
  demand) and offers **Restore files** (after a confirmation naming the count) or, after a restore,
  **Undo restore**. A `late` snapshot is labeled "taken after the turn's first tool call started".
- Each unknown-outcome call with `outputTail` shows its last output lines on demand.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/turn-interruption.test.ts` (pure detection): every row of
  the detection table, supersession by a later turn, resolution and marker entries.
- `apps/orvlet-cli/packages/bootstrap/test/v4-interrupted-resume.test.ts` drives the real agent over
  stdio against a fake OpenAI-compatible server: SIGKILL while waiting for the model and while a
  tool runs (the tool writes a counter file), then a new agent shows the interruption; Resume sends
  exactly one new model request, the tool is not run again (counter unchanged), the model request
  contains the unknown-outcome text; a second Resume is a no-op; Discard clears without a model
  request and survives another restart; the sleep watch stops a stalled turn and marks it `sleep`,
  and leaves a turn with progress alone.
- Accepted runs that never started (row 3177):
  - `apps/orvlet-cli/packages/bootstrap/test/command-inbox-unstarted-retry.row3177.test.ts`
    (CommandInbox with a fake owner): one retry with the stored command and its tool limits; a
    second retry refused; every claim refusal answered and never executed; a stale log epoch and a
    stored command that does not match the identity refused before the owner is asked; guards
    before the claim and Host run admission after it; a later command admitted behind the retried
    run with a later admission sequence, and a second copy answered as a duplicate.
  - `apps/orvlet-cli/packages/bootstrap/test/unstarted-run-retry-claim.row3177.test.ts` (the claim
    against the real SQLite session store): the marker survives a second store on the same file; a
    started run, a later message, a later promoted input, an Interrupted last turn, a changed
    branch generation and a changed workspace key are refused without a marker; an agent that is
    not serving, is driven elsewhere, has another workspace identity for the same path, or loses
    ownership directly before the append writes nothing.
  - `apps/orvlet-cli/packages/core/test/unstarted-run-retry.row3177.test.ts`: which durable records
    are candidates.
  - `apps/orvlet-cli/packages/bootstrap/test/v4-unstarted-run-retry.row3177.test.ts` (real agent
    processes over stdio, real store, scripted model on 127.0.0.1): the agent is SIGKILLed while
    it waits for its Host's workspace readiness answer, which is after the durable admission and
    before the turn starts. The next agent runs the message exactly once and a third does not run
    it again; the first message of a new task (`createSession` with `firstInput`) is retried once
    the same way and its creating command answers `accepted` with the task's id before and after;
    a message whose turn started is Interrupted and gets no model request; a retry
    killed at the same point is discarded and answered `fault.command.inputDiscardedOnRestart`; a
    message sent right after the restart reaches the model after the retried one; a run whose
    branch generation moved is discarded with no marker.
  - `tests/fixtures/unstarted-run-retry-real-app.row3177.mjs` (real Electron app, disposable
    profile, scripted model): a `UserPromptSubmit` hook holds the message between admission and
    start while the app and its agent are SIGKILLed; after relaunch the message runs once with no
    click and is not run again by a later relaunch; a second message whose retry is killed again
    is not retried a second time and its record is discarded. The fixture records whether the
    window's note survived and, when it did, requires **Send again**.
- `tests/power-resume-forwarding.test.ts`: Main's power payload, the Host message validation and the
  agent's bounded request parameters.
- `apps/orvlet-cli/packages/bootstrap/test/resilience-projection.test.ts`: the snapshot state is set
  by its event, cleared by Resume/Discard and by a new turn, and seeded on hydration.
- `apps/orvlet-cli/packages/bootstrap/test/v4-interrupted-files.test.ts` (real agent over stdio,
  scripted model, real Git repository): the agent is SIGKILLed while a Bash call has changed a
  tracked file, created a file and printed output; the reopened task's interruption lists the
  changed files and the command's output tail; the project is a subfolder of a larger repository and
  the command also changed files outside it; Restore files puts the project back (the new file is
  removed, the tracked file has its old content) and leaves the outside files, the index, HEAD,
  branches and tags alone; Undo restore brings the crash state back, again only inside the project;
  the private ref exists while Interrupted and is gone after Discard; a folder that is not a Git work
  tree has no `files`; a background command started in the turn and still running when the agent
  was killed is listed in `backgroundCommands` with its output tail and `state: "unknown"`, and a
  finished one is not.
- `apps/orvlet-cli/packages/bootstrap/test/interrupted-background-commands.test.ts`: with the live
  agent's task state a running command is `running` and a finished one is left out; without it the
  state is `unknown`; a key printed by the command is redacted in the tail.
- `turn-interruption.test.ts` ("background commands are taken from the interrupted turn only"): an
  earlier turn's background call and one with a completion notice are not listed; without a stored
  anchor, a call before the last rewind notice is not listed.
- `apps/orvlet-cli/packages/bootstrap/test/workspace-snapshot.test.ts`: snapshot contents (tracked,
  untracked, ignored, large files skipped), the user's index untouched, diff and restore, the
  refusal when a skipped file would be overwritten, a project in a subfolder of a larger repository
  (untracked and changed files outside are never hashed, restored or undone; a moved scope is
  refused before writing), the private refs and their expiry, links out of the project (a swapped
  folder, skip-worktree, assume-unchanged and ignored index entries: nothing outside is deleted),
  no user hook running, exact bytes with a content filter configured, an empty nested repository,
  glob characters in the folder name, and error messages naming the Git command.
- `workspace-snapshot.test.ts` (third review): a clean filter, a filter process, a filter named
  `x=y`, a filter reached through `includeIf onbranch`, a diff textconv, fsmonitor and a gpg program
  each refuse the snapshot and the restore, and a marker file proves the program never ran; a global
  Git LFS-style filter and inherited `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE` are ignored; an
  oversized file, an ignored file and an ignored dangling link where the target has a folder block
  the restore and stay; a folder swapped for an outside link between plan and apply is refused; a
  captured in-project folder link is not a false block.
- `workspace-snapshot.test.ts` (fourth review): the configuration check fails closed on output over
  the limit, covers worktree configuration and a filter command named `off`, and no program runs; a
  repository's own `git` on an empty or relative `PATH` entry never runs; a same-size edit in the
  same second as the index write is restored by Undo (fails without the timestamp fix); a `.env`
  ignored at turn start and un-ignored by the turn is left untouched by Restore and Undo.
- `workspace-snapshot.test.ts` (fifth review): hooks defined in configuration never run (capture,
  pin, restore, prune and unpin refuse; marker file); case-only and Unicode-form renames (tracked with
  `core.ignorecase=false`, untracked, ignored and un-ignored, NFC to NFD) never lose the file; a
  fresh repository with only untracked files and one after `git rm -r .` get a snapshot; end-of-line,
  `autocrlf` and `ident` keep exact bytes; `info/attributes` refuses; no temporary configuration
  folders are left; submodule changes are not reported.
- `apps/orvlet-cli/packages/bootstrap/test/interrupted-files.test.ts`: Undo is refused after an edit
  made since the restore, and the edit stays; a second Restore after one that did not finish keeps
  the first undo point, and Undo brings the crash state back; Undo is allowed when every path is in
  its turn-start or undo-point state (a restore killed halfway); a stale lock on the undo ref
  writes nothing; a restore that stops halfway (a read-only folder) keeps a pinned, recorded undo
  point and Undo brings the files back; restore and undo round trip.
- `packages/ui/test/interruptedTurnBanner.test.ts`: the changed-files line, Restore files, Undo
  restore, the late label, the command output disclosure, and no restore in read-only panes.
- A real desktop run: kill the agent CLI mid-turn with a scripted fake model on 127.0.0.1, reopen,
  Resume.
- `tests/sleep-interrupted-turn.electron.mjs` (real Electron app, isolated profile, scripted model on
  127.0.0.1 that sends one chunk and then goes silent): by default it emits `suspend` and `resume`
  on `powerMonitor` inside the real Main process (synthetic events; the Mac never sleeps), so Main's
  own listeners, the Host message, `workspace/powerResumed`, the 20-second watch, the marker, the
  stop, the banner and the Resume command all run for real. The notice appears no earlier than the
  grace period with the sleep reason, nothing is sent to the model before Resume, one click on
  Resume sends exactly one model request naming the sleep, and a turn that keeps streaming across
  the wake finishes with no notice. With `ORVLET_ROW791_REAL_SLEEP=1` it emits nothing and waits for
  the OS to deliver a real sleep and wake (the owner uses Apple menu → Sleep), then runs the same
  checks and requires `pmset -g log` to show a `Sleep` followed by a full `Wake` that pair with Main's
  `suspend` and `resume`. Only the log's event-type column counts (`tests/fixtures/pmset-sleep-wake.mjs`,
  tested by `tests/pmset-sleep-wake.test.mjs`): Chrome's "Video Wake Lock" assertions, `Wake Requests`,
  `WakeDetails` and a `DarkWake` alone are not a wake, and a sleep and wake from before the run do not
  count. The pair must also be corroborated by a source that does not depend on the log's line
  layout: powerd's `pmset -g stats` Sleep Count went up between a snapshot taken before the owner
  step and one taken after the checks, or `sysctl kern.sleeptime` moved into the suspend/resume window
  with `kern.waketime` after it. The failure reasons are distinct: `no-real-sleep` (neither source saw
  a sleep), `pmset-layout-unrecognized` (the OS counters saw a sleep the log parser did not read; the
  raw non-Assertions log lines of the window are kept in `pmset-window.txt`) and
  `os-counters-disagree`. The unattended mode records the same counters without asserting them, so a
  receipt shows whether the OS slept during a synthetic run. A live check in
  `tests/pmset-sleep-wake.test.mjs` parses this Mac's whole `pmset -g log`, `pmset -g stats` and
  kernel sleep times; once the Mac has slept inside the log's span it requires the parser to find the
  live `Sleep` line near `kern.sleeptime` and a wake after it. Unattended runs never sleep the Mac.
- The agent-level tests above bound their waits by condition with generous limits (60 s per wait,
  5 minutes per test) so a loaded machine does not fail them, and the "streaming turn is left alone"
  case uses a 5-second grace so an event-loop stall in the test process cannot fire the watch between
  two fixture lines.

## History hydration module boundary

The existing `agent/session-history-hydrator.ts` entrypoint retains ordered history hydration, active-branch selection, interrupted-tool handling and its public exports. The same private part-deduplication, user/media/reminder projection, provenance and assistant/tool-name functions live in the one-way `session-history-projection.ts` leaf. The original interruption text, canonical history ordering, private-message filtering, empty names, provider token baseline and persisted metadata semantics remain unchanged; the leaf adds no owner or automatic execution path.
