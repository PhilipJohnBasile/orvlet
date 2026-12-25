# Trajectory scrubbing and retry from any step (row 3408)

## Goal

A finished coding run can be scrubbed turn by turn and step by step with the exact file changes of each
step, and any historical turn or step can be retried as a clean new run on another model or generation
profile (temperature) in an isolated Git worktree. The original task, its history and its workspace are
never changed by a retry.

## Ownership and the single source of truth

- The task's own runtime owns its file history (`specs/checkpoints.md`): tool checkpoint records and
  restore records ordered by time. Every view here is computed from that history and from the persisted
  session messages. Nothing is copied into a second store; `packages/shared/src/workbench/trajectory-time-travel.ts`
  is not used as a store for real tasks.
- The renderer only reads and asks. Worktree creation and every file write in the worktree go through the
  Host that owns the workspace (`IGitService.createWorktree` and the workspace text-file service of
  `specs/file-editor.md`). Main owns no state.
- Requests are routed like the other checkpoint queries: to the Host and runtime of the task's own
  workspace (`workspaceIdentity?.trim() || workspacePath`).

## Git step checkpoints (verifier round 2)

Tool edit records (`specs/checkpoints.md`) only know files written by file tools. A step that changed files with a
shell command (sed, a formatter, a generator, `git mv`, `npm install`) or committed, left no trace there. Every
step of a task in a Git project therefore also records a **Git step checkpoint**: the exact working tree at that
moment, as Git objects, without touching anything of the user's.

- **When.** Once before the first tool batch of each turn (`turn-start`) and once after each tool batch (one
  assistant message's tools) has committed its results (`step`). The capture starts when the batch commits and
  runs while the model works on its next answer; the next tool batch waits for it to finish before it runs, so the
  checkpoint is exact and its cost is normally hidden behind the model request (off the critical path). Its
  duration is recorded with each checkpoint. The wait is bounded (see "Limits").
- **How (read-only for the user's repository state).** The Host's tree port (`TurnWorktreeTreePort.checkpoint`,
  `apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/turn-worktree-tree-port.ts`) reuses the interrupted-turn
  snapshot capture (`specs/interrupted-turns.md`, `captureWorkspaceSnapshot`): a temporary copy of the index outside
  the repository (`GIT_INDEX_FILE`), `add -u` for tracked changes and deletions, `add` for untracked, not ignored
  files within the budget, `write-tree`, then `commit-tree` with the then-current HEAD as parent and a fixed
  Orvlet identity; `update-ref refs/orvlet/checkpoints/<taskId>/<key>` **in Orvlet's own checkpoint store** keeps
  the objects reachable (see "Where checkpoints are kept"); new objects are written to that store
  (`GIT_OBJECT_DIRECTORY`), with the user's objects readable through `GIT_ALTERNATE_OBJECT_DIRECTORIES`. A task id
  that is not a plain id (`[A-Za-z0-9_-]`, at most 120 characters) is named `h--<sha256>` instead. Renames are
  recorded as a delete plus an add. Every call runs through the snapshot Git runner (`specs/git-hardening.md`,
  level `internal-write`): hooks path `/dev/null`, no fsmonitor, no automatic gc or maintenance, no signing, no
  global configuration, no attributes or filters (files are stored as their exact bytes), no submodule recursion,
  no network. A repository whose own configuration names a program Git would run gets no checkpoint (`failed`,
  with the reason). No command writes HEAD, a branch, a ref, an object, a reflog entry, the user's index, the
  stash or the working tree of the user's repository.
- **What is left out.** Ignored files (they may hold secrets: `.env`, keys, build output) are never captured,
  including files ignored only through the user's global `core.excludesFile`, which the capture reads and passes
  explicitly (specs/interrupted-turns.md, "Git runs contained").
- **What a capture never stores.** Untracked files whose names say they hold credentials are never stored even
  when nothing ignores them (the list is in specs/interrupted-turns.md); they are listed as
  `skippedCredentialFiles` and shown on screen by name. Untracked files that the tool approval policy
  flags as secret or potentially sensitive hard links are also skipped. A tracked credential path or changed
  hard-linked regular file prevents a step checkpoint. Ordinary file-tool undo continues independently.
  Untracked files over 20 MiB, past 5,000 files or past 200 MB in total, and nested repositories, are left out and
  listed as `skippedFiles`. A submodule is recorded as the commit it has checked out (its gitlink); changes inside a
  submodule are not captured, and submodule paths are not shown or restored. A workspace that is not inside a Git
  repository records no Git checkpoint (`notGit`).
- **Where it is recorded.** A session entry `runtime/git_step_checkpoint` per checkpoint: `{ key, kind: "turnStart" |
  "step", userMessageId, toolMessageId?, createdAt, sequence, git?: { root, scope, commit, head, ref, store?,
  skippedFiles, skippedCredentialFiles? }, unavailable?: "notGit" | "failed" | "off", reason?, durationMs }`. The key
  is `<createdAt in base 36>-<sequence>`. The session event log and the file-history records are unchanged.
- **Steps.** A step of the checkpoint tree is one assistant message's tool batch: tool records are grouped by their
  `toolMessageId` (records without one, from older tasks, by their user message as before). A batch that changed
  files only with shell commands has no tool record; when it has a Git step checkpoint it is listed as a step too
  (`step:git:<key>`), so every Git step can be scrubbed to and retried from.
- **Cleanup.** Deleting a task through the existing session deletion path deletes the refs of every deleted
  session (`refs/orvlet/checkpoints/<taskId>/*`, in the store of each repository its entries name); the sweep
  below removes the objects. Refs are named by the task that captured them and session entries are not copied to
  forks: a fork's own steps record their own checkpoints, so deleting a parent never removes a fork's checkpoints,
  and deleting a fork never removes its parent's. Refs that could not be deleted are counted in the deletion
  result (`checkpointRefsKept`, logged by the Host as a warning) and left to the sweep.

### Where checkpoints are kept (verifier round 4)

Checkpoints are never written to the user's repository: no ref, no object, no reflog entry. `git push --mirror`,
a `refs/*` refspec, `git log --all`, `gitk --all` and `git count-objects` in the user's repository therefore never
see them, and the user's repository does not grow.

- Each user repository gets one **checkpoint store**: a bare repository at
  `~/.orvlet/cli/checkpoints/<first 24 hex of sha256(real path of the repository's common Git folder)>.git`, on the
  machine where the agent runs (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/git-checkpoint-store.ts`).
  It is created on first use with `git init --bare --template=` (no hooks), the user's object format, `gc.auto 0`,
  `core.logAllRefUpdates false`, `maintenance.auto false`, `objects/info/alternates` naming the user's object
  folder, and a marker `orvlet-checkpoint-store.json` `{ version: 1, commonDir, userObjects, createdAt }`. It is
  created in a temporary `.<uuid>.partial` folder and renamed into place, so two tasks never see half a store.
- Linked worktrees of one repository share its store (same common Git folder). A store whose marker names
  another repository is refused.
- Reading a checkpoint (file state, per-step changes) runs Git with `GIT_DIR` = the store. A retry passes the
  store with the checkpoint (`restoreTreeStore`); the Host's worktree service checks that the store's marker names
  the same repository (real path of the common Git folder) and that its object folder exists, otherwise it refuses
  with "The Git checkpoint of this step is no longer available." before anything is created, and then reads the
  checkpoint with `GIT_ALTERNATE_OBJECT_DIRECTORIES` = the store's objects for those calls only. No checkpoint object
  is copied into the user's repository by a retry.
- Limits of this design: a checkpoint references the user's own objects (unchanged tracked files) through
  alternates. If the user's repository later prunes an object only a checkpoint still needs (for example a blob of
  a file that was staged and then unstaged, after `git prune`), that checkpoint can no longer be read fully:
  reading a file whose object is gone fails with "This checkpoint can no longer be read completely." (it is never
  shown as a deleted file), a retry stops after creating the worktree with "could not write the Git checkpoint into
  it" and starts no task, and nothing is guessed. A moved
  repository's store is no longer found (its id is the old path) and is removed by the sweep.
- Before the file state uses a checkpoint, the tree port checks that the record's `store` is the repository's
  store and holds the commit (`checkpointAvailable`). When it does not (expired, deleted with its task, a moved
  repository, or a record from before this change without `store`: those were only made by development builds
  of this row and are not moved), the point reports `gitUnavailable: "gone"` and the note says "The Git checkpoint
  of this step is no longer available (it expired after 14 days, went with a deleted task, or its repository
  moved), so only files edited by file tools are shown; shell changes and commits are not."
- The interrupted-turn snapshot (`specs/interrupted-turns.md`, `refs/orvlet/snapshots/<task>/turn-start`) is a
  separate feature and still keeps its one ref per open turn in the user's repository; this section does not
  change it.

### Turning checkpoints off

Settings → Command sandbox → **Git step checkpoints** has two switches: **Record Git step checkpoints** (every
project on this computer) and **Record Git step checkpoints for this project** (keyed by `workspaceIdentity?.trim()
|| workspacePath`). Both are on by default. They are stored in the user-level file Settings already uses for
format after edits (`~/.orvlet/cli/auto-format.json`: top-level `gitCheckpointsOff: true`, per project
`projects[key].gitCheckpointsOff: true`), which the agent reads before every capture. A settings file that exists
but cannot be read counts as **off**, so a damaged file never loses an opt-out; Settings shows the file's error.
When off, nothing is captured and no store is created; the step is recorded as `unavailable: "off"` and the
scrubber and retry dialog say "Git step checkpoints are turned off in Settings, so only files edited by file
tools are shown; shell changes and commits are not." The card's description states where checkpoints are kept,
what is never stored and the cost below.

### Limits

- **Time per capture:** each capture is ended after 10 s (`GIT_CHECKPOINT_DEADLINE_MS`): its running Git call is
  stopped through an abort signal and no further call starts. It is recorded as `failed` with "The checkpoint did
  not finish within its 10 s limit."
- **Wait of the next tool batch:** at most 2 s (`GIT_CHECKPOINT_BATCH_WAIT_MS`). Then running captures are ended,
  queued ones are never started, each is recorded as `failed` ("…abandoned"), the Host logs
  `checkpoint.git_step.abandoned`, and the batch waits at most a further 0.5 s
  (`GIT_CHECKPOINT_ABORT_GRACE_MS`) for them to stop; a capture that has not stopped by then is left behind and
  recorded as no checkpoint whenever it ends, even if it finished (it may hold the next batch's changes). The
  next tool batch therefore never waits more than 2.5 s for a checkpoint.
- **New data per capture:** before anything is hashed, the sizes of the changed tracked files (`diff-files`,
  an upper bound) and of the untracked files to add are summed; over 64 MiB (`GIT_CHECKPOINT_MAX_NEW_BYTES`) the
  capture records no checkpoint: "No checkpoint was taken: N MB of changed and untracked files, over the 64 MB
  limit." The untracked budgets above still apply.
- A failed, ended or refused capture never fails the turn; the step simply has no checkpoint and says so.

### Expiry and cleanup

A background sweep (`git-checkpoint-sweep.ts`) runs 60 s after the agent starts, every 6 hours, and 5 s after a
task deletion that could not remove everything itself (a failed deletion, or a task not in the session store).
Only Orvlet's own stores are touched; it never writes the user's repository. It removes:

- checkpoints older than 14 days (`CHECKPOINT_MAX_AGE_MS`, by the time in the key);
- checkpoints positively identified as deleted by the owning store. A missing task alone is inconclusive and waits for expiry.
- checkpoints of an existing task with no session entry for that key, more than 1 hour after capture (a crash
  between `update-ref` and saving the entry, or a capture left behind after the batch wait);
- whole recognized stores whose repository's common Git folder or object folder is gone (moved or deleted repositories),
  stores left with no checkpoint (older than 1 hour), and `.partial` folders older than 1 hour (a crash while
  creating a store);
- then the store's unreachable objects, with `git prune --expire=1.day.ago` in the store.

A task id the sweep cannot look up (a hashed `h--` name, or a store that cannot answer) gets only the expiry.
The session store the sweep asks is the agent's own (`~/.orvlet/cli`); a task kept only in another session store
on the same machine keeps its checkpoints until they expire.

### Cost (disclosed)

- **Time:** measured on a 67,346-file repository (`git-step-checkpoint-cost.json` in the round-2 receipt): about
  0.93-0.97 s per step for a clean tree, 1.02-1.09 s with 20 edits and 10 new files, 1.28-1.53 s with 500 edits.
  The capture runs while the model works on its next answer; the next tool batch waits only for what remains of
  it, at most 2.5 s (above). On a repository slower than that limit, steps get no checkpoint rather than a longer
  wait.
- **Disk:** each checkpoint stores only objects the user's repository and earlier checkpoints do not already have:
  changed and new files, plus tree and commit objects (Git deduplicates by content). One step can add at most
  64 MiB before compression; the store is in Orvlet's folder and shrinks as checkpoints expire after 14 days or go
  with their task. The user's repository does not grow.

## File state at a checkpoint

`v4/conversation/checkpointFileState {sessionId, checkpointId}` (read-only, stateless, safe to resend)
returns the content every agent-tracked path had at a checkpoint:

- For each path any readable, non-shell record of the history changed: when a record after the
  checkpoint changed it, the `before` of the earliest such record (exactly the restore target of
  `specs/checkpoints.md`); otherwise the `after` of the newest record at or before the checkpoint.
  `null` means the file did not exist. A path whose state was not recorded, or whose content is larger
  than the workspace text-file limit (2 MiB), is listed with `omitted: "unrecorded" | "tooLarge"` and no
  content.
- `notTracked` lists paths changed by shell tools (never restorable, as in the checkpoint tree) and
  `unreadable` lists records whose artifact could not be read.
- `compaction:` checkpoints have no file state (conversation only) and are refused.
- **With Git step checkpoints** (round 2): the result also carries `git: { commit, head, skippedFiles }` for
  the point (a step: its after-batch checkpoint; a turn: the last step checkpoint of the
  turn; `start`: the first turn's `turn-start`). `files` then lists every path that differs between any two Git
  checkpoints of the task (so shell changes and later commits are included), each with its content in that
  commit (`null` when absent there); binary files and files over the text limit are listed with `omitted:
  "binary" | "tooLarge"`. Paths changed by shell tools are no longer only `notTracked`: their state comes from Git.
- **Without a Git checkpoint** for the point (an older task, a non-Git folder, a capture that failed), the result
  says `git: null` with `gitUnavailable: "notGit" | "notRecorded" | "failed"`; the scrubber shows "No Git checkpoint
  was recorded for this step, so only files edited by file tools are shown; shell changes and commits are not."

## Scrubber and per-step diffs (Checkpoints dialog)

- Below the checkpoint list the dialog shows a scrubber over the turn and step checkpoints in order:
  **Previous step**, a slider (`input type="range"`, label "Trajectory position", value text
  "Step k of N, <title>") and **Next step**. Moving it selects that checkpoint in the list; the list's
  own keys keep working.
- The selected turn or step shows **Changes in this step**: for every path whose state differs between
  the previous checkpoint (`start` for the first turn, the previous step inside a turn) and this one, a
  unified diff from the two file states. The diff is computed in the renderer from two
  `checkpointFileState` reads; nothing is written.
- The selected turn or step also shows **Terminal output and tool results**: every tool call of that
  step (for a turn, every tool call of the turn) with its name, status, command or arguments summary,
  and its result or error text, in call order. The source is the task's existing event log as the
  conversation projects it (`v4/conversation/rowsRange`, tool-call rows); no second store and no extra
  runtime query. Tool rows are matched by their assistant message: checkpoint tree turn and step items
  carry `messageIds` (the turn's messages; the step's assistant message), and a tool row belongs to a
  point when its `assistantResponseId` is one of them.
- Bounded: the dialog reads at most 25 pages of 200 rows from the newest row back; each point shows at
  most 20 tool calls (then "N more tool calls not shown"); each result shows at most 4,000 characters
  (then "N more characters not shown"); a result the log itself truncated says so.
- Masked exactly as the tool card: each row passes through the tool card's display projection
  (`projectToolCallNodeForDisplay`, `maskSecretsForDisplay`) before it is cut or shown; masked values
  are never revealed here.

## Retry from here

- Available on turn and step checkpoints of a local Git project while the task is idle. Refused for
  remote workspaces ("Retry in a worktree is available for local projects only."), temporary chats and a
  running task.
- **Retry from here…** opens a dialog with: **Model** (the models the project offers), **Generation
  profile** (Default and the user's and project's agent profiles; each shows its temperature, or "model
  default temperature"; the profile's generation defaults are applied to every model request of the new
  task, `specs/agent-profiles.md`), **Branch name** and **Prompt** (editable; prefilled with the prompt
  the retry asks again: for a turn checkpoint the next turn's prompt, for a step checkpoint the prompt of
  the turn the step belongs to, whose earlier turns are the kept conversation).
- A retry requires a project at the local repository root so that paths in the new workspace retain
  their recorded meaning. If the fallback would carry possible credentials, the Host refuses it.
- **Retry from a Git checkpoint** (round 2): when the point has a Git checkpoint, the worktree is created by the
  Host from the checkpoint itself: `createWorktree` with `baseRef` = the checkpoint's `head` (the commit the user
  had checked out then, so later commits are not in it) and `restoreTree` = the checkpoint commit. After `worktree
  add`, the Host writes the checkpoint's tree into the new worktree's files only (paths that differ from `head`
  are restored from the checkpoint, paths the checkpoint does not have are deleted); the new worktree's index stays
  at `head`, so the changes appear as uncommitted, as they were. Nothing is written to the source checkout. The
  first message then says "The files here are exactly as they were at that point (from its Git checkpoint); ignored
  files are not part of a checkpoint." Untracked files the checkpoint skipped (`skippedFiles`) are named in a notice. A
  checkpoint taken before the repository's first commit (no `head`) cannot start a worktree and the retry is refused.
- **Retry without a Git checkpoint** keeps the round-1 order below, and its first message says instead "Files
  edited by file tools are as they were at that point. No Git checkpoint was recorded, so changes made by shell
  commands and commits after that point are still present." The dialog shows the same sentence before Retry.
- The **Model** list shows every model entry the project offers; a quantization of a model is its own entry
  (for example a 4-bit and an 8-bit build), so choosing another entry is how a run is retried on another
  quantization. The **temperature** comes only from a saved agent profile's generation defaults; there is no free
  temperature field. Both are stated under the two choices. Both choices are design-system Select controls.
- **Retry (round 1, no Git checkpoint)** runs, in order, and stops at the first failure with a message:
  1. reads the file state at the checkpoint; any `unreadable` record or `omitted` path refuses the retry
     before anything is created;
  2. creates a worktree of the project from its `HEAD` with its uncommitted changes
     (`carryUncommittedChanges`, `createdBy: "user"`, `continuedFrom` naming the source task);
  3. writes every tracked path of the file state into the worktree (create, overwrite or delete through
     the Host's workspace text-file service), so the worktree holds the files as they were at the
     checkpoint; paths the agent never touched stay as carried;
  4. starts a new task in the worktree project with the chosen model and profile (its new-task draft
     carries both into `createSession`), sending one ordinary
     user message: the retry header, the conversation up to the checkpoint (user prompts and visible
     assistant text of the kept turns, at most 40,000 characters, oldest turns dropped first with a note),
     then the prompt; empty lines are left out because the composer that sends it keeps none.
- The source task receives no command and its files are not written. A failure after the worktree was
  created leaves the worktree for the user to inspect or remove (worktrees are never removed silently).

## Verification

- `apps/orvlet-cli/packages/core/test/checkpoint-tree.test.ts`: the state rule at every checkpoint
  (created and changed files, the start), unrecorded and oversized results, shell changes, and that a
  read writes no file and appends no event.
- `apps/orvlet-cli/packages/bootstrap/test/v4-checkpoint-file-state.test.ts`: through the real agent with
  a scripted model on 127.0.0.1, two turns that create and edit files; the file state of `start`, turn 1
  and turn 2 match the files on disk at those times.
- `packages/ui/test/trajectoryRetry.test.ts`: the scrubber model, the per-step diff, the first message
  and the retry order (refusals, worktree, writes, task start) with injected calls.
- `tests/fixtures/ui-live-trajectory-retry.row3408.mjs`: source Electron, disposable profile, two
  scripted loopback models; a two-turn run on model A, scrub, retry from turn 1 on model B with a
  temperature profile; the worktree holds the turn-1 files, model B received the request with that
  temperature, and the original workspace and task are unchanged. Turn 1 also runs a shell command whose
  output contains a token: the scrubber shows that terminal output with the token masked. A second retry
  from turn 1 chooses another quantization entry of model A (`fixture-model-q4` on the same scripted
  server) and the server receives that request as `fixture-model-q4`.
- `packages/ui/test/trajectoryStepOutput.test.ts`: matching tool rows to points, masking, and every bound.

## Admission and isolation on the current desktop

The runtime skips ephemeral sessions. Older file-tool and conversation restore commands keep their
existing admission, external-edit and undo checks. A Git checkpoint is a source for a preview or a
new worktree only. It never authorizes writes to the current folder. Retry requires an idle,
writable local session without a remote session id, and an explicit click. The dialog rechecks the
selected point and its evidence before creating a worktree. If the point or Git evidence changed,
the user reopens the dialog. The first message uses only visible messages of the selected active
turns, masks displayed secrets and quotes the retained history as context. The new task goes through
the normal composer and tool approval flow. No permission grant transfers.

The Host checks the checkpoint's parent, refuses a foreign store and runs the isolated checkout
without repository hooks, setup scripts, generated branch names, fetch or sparse checkout. A retry
requires an affirmative restore result for the same commit and base. A stale or unsafe file path,
an unknown file state, a failed checkout or a missing confirmation stops the operation. No retry
silently removes a worktree. The fallback for older history restores only recorded text changes.

The session store alone decides which sessions to delete. The Host reads checkpoint metadata only
for its deletion tree and removes refs only for ids returned by that deletion. An unavailable
checkpoint index cannot block task deletion. Linked artifacts, pending file cleanup, session
ownership, cache wipes and acknowledgements follow the existing task deletion protocol. Absence
from one session database cannot prove that another database's task has gone. The sweep retains
unknown owners until expiry and never removes unrelated folders or unrecognized stores.
