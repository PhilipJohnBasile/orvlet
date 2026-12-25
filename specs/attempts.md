# Best-of-N attempts

## Goal

A user can run the same prompt 2–4 times in parallel, each attempt in its own Git worktree and
optionally with a different model or agent profile, compare the results side by side (status,
diff, walkthrough, cost), apply the chosen attempt's changes to the project's own checkout, and
remove the others. Nothing is merged, archived or removed without an explicit user action.

## Ownership

| State | Owner | Where |
| --- | --- | --- |
| Attempt sets (members, statuses, apply result) | `IAttemptService` of the **local Host** that owns the project | `<orvlet data root>/attempts/v1/<setId>.json` |
| Worktrees | the worktree service of the same Host (`specs/worktrees.md`) | `<data root>/worktrees/<repoHash>/<taskId>` |
| Tasks and turns | the agent runtime of each worktree workspace, reached through `IOrvletTaskService` | session store |
| Compare view, dialogs | renderer, memory only | — |

- Local projects only, like recipes: a remote identity, an SSH workspace or a project that is not a
  Git repository is refused with a plain message. Worktree tasks open as local projects, which a
  remote Host cannot offer.
- Main owns nothing here. The renderer calls the Host through the project's workspace services and
  projects the Host's snapshots and `onDidChangeSet` events; it keeps no second copy of state.
- Each attempt's workspace is its worktree directory with the normal identity rule
  (`workspaceIdentity?.trim() || workspacePath`). `parentProjectKey` (the parent's key) is kept for
  grouping only; nothing is merged because paths or parents match.

## Lifecycle

```text
createAttemptSet → validate (2–4 attempts, local Git project, prompt ≤ 100k chars)
  for each attempt i: worktree create (createdBy "attempt", taskId att-<set8>-<i>)
                      → createTask(worktreePath, model?, agentProfile?, deferred persistence)
  persist set (status running, attempts queued) → return snapshot
scheduler: start queued attempts (memory gate for local models) → sendPrompt(trace attempt:<setId>:<i>)
  onDynamicTaskTerminalOutcome(taskId) for that trace → completed | failed | stopped
set status: running → ready (all settled) → applied (one applied) → closed (cleanup done)
```

- **Create.** A worktree is created from the project's `HEAD` for each attempt with
  `createdBy: "attempt"`, the attempt number and set title as slug (`orvlet/attempt-<n>-<slug>`) and folder trust inherited
  like any worktree. Project environment setup does not run for attempt worktrees (the agent starts
  at once, as for workflow worktrees). If a worktree or task cannot be created, the attempts created
  so far stay (listed as `failed` with the reason) and the rest are not created; nothing is removed
  automatically.
- **Model and profile.** Each attempt may name a model (`ModelSelection`) and a main-agent profile
  id (`specs/agent-profiles.md`). Without a model the project's preferred model is used. The
  profile is forwarded as `createSession.agentProfile`; an agent that does not advertise profiles
  refuses creation (`proto.agentProfilesUnsupported`) and the attempt fails with that message.
- **Mode.** The set starts its tasks in **Ask before changes** (default) or **Edit automatically**
  (`mode: "build" | "edit"`). Full access is never offered for attempts; approvals of each
  attempt appear on the Agents page and in the attempt's task like any other request.
- **Start.** The prompt is sent with `sendPrompt` and trace id `attempt:<setId>:<index>`. Only the
  outcome of that trace changes the attempt's status; later messages the user sends in the task
  are the user's own and are not followed.
- **Memory gate.** An attempt whose model is served from this Mac (provider base URL on loopback,
  `isLoopbackProviderBaseUrl`) is gated by the Host with the rule the runtime uses for local
  subagents (`specs/local-model-agent-aids.md`): estimate = the model's `properties.memoryBytes`
  or 8 GiB, 1 GiB when another running attempt of the set already uses the same model; start when
  no other local attempt is running, or when free memory minus the estimates of attempts started in
  the last minute covers the estimate plus a reserve of max(2 GiB, 10% of physical memory).
  Otherwise the attempt waits (`waiting-for-memory`) and is re-checked every 2 seconds and when a
  local attempt settles, in creation order. So on a small machine local attempts run one after
  another. Attempts on remote or cloud models start at once.
- **Slot gate.** An attempt whose provider has a Parallel requests limit
  (`api.maxParallelRequests`, `specs/provider-neutral-models.md`) starts only while fewer running
  attempts use that provider than the limit; otherwise it waits (`waiting-for-slot`, shown as
  **Waiting for a free slot**) and starts, in creation order, when one settles. The slot gate is
  checked before the memory gate.
- **Stop.** **Stop** on an attempt stops its running turn (`stopGeneration`) or removes it from the
  queue (`stopped`). Stopping never removes anything.
- **Host restart.** Sets are persisted. On load, attempts that were `queued`,
  `waiting-for-memory` or `waiting-for-slot` become `stopped` ("Orvlet closed before this attempt started"); `running`
  attempts become `unknown` (the task itself may have finished; the compare view reads the task's
  own state). Nothing is re-sent automatically.

Attempt statuses: `creating`, `queued`, `waiting-for-memory`, `waiting-for-slot`, `running`, `completed`, `failed`,
`stopped`, `unknown`, `applied`, `removed`.

## Compare

`compareAttemptSet({ setId })` returns, per attempt: status, model and profile, the worktree path
and branch, the diff against the attempt's base commit (files with lines added/removed, including
uncommitted and untracked files, computed as below), the unified patch of that diff (bounded; a
larger patch is marked as cut), the last assistant answer of the attempt's task (bounded; a longer
answer is marked as cut), the walkthrough of the whole task (`specs/task-walkthrough.md`, built by
the same Host) and the task's token usage and cost (`getTaskTokenUsage`, `formatCostSummary`; `—`
without a price). A part that cannot be read shows its error and does not hide the others.

For a set with checks (`/boost`), the result also carries `ranking` and the columns are ordered by
it: passing attempts first, the smallest checked change first (`specs/multi-agent-commands.md`,
"/boost", "Check ranking"). Ranking never applies anything.

The compare view opens from the Agents page (**Attempts** group) and from the dialog that
started the set. It shows the attempts as columns (stacked on narrow windows) with **Open task**,
**Stop**, **Preview apply…**, and a **Refresh** button. Each column shows the attempt's model answer
and, under **Changes**, **Show patch** renders the actual hunks per changed file in that column, next
to the other attempts' answers and hunks. It never starts or re-runs anything.

## Snapshot of an attempt's changes

The Host never writes to the attempt's own index or working tree to read its changes:

1. A private temporary index (`GIT_INDEX_FILE` in a fresh `mkdtemp` directory, removed afterwards)
   is filled with `git read-tree HEAD` and `git add -A` in the worktree (respecting `.gitignore`),
   and `git write-tree` gives the snapshot tree.
2. `git diff --numstat -z --find-renames <baseCommit> <tree>` gives the stats, and
   `git diff --binary --full-index --find-renames <baseCommit> <tree>` the patch (at most 20 MiB;
   larger is refused).

This includes commits the agent made in the worktree, staged, unstaged and untracked files.

## Apply

**Preview apply** (`previewApply({ setId, attemptId })`) is read-only:

- the files the patch changes, with lines added/removed;
- whether the project's `HEAD` moved since the attempt's base commit;
- **blocked paths**: files the patch touches that have staged, unstaged or untracked changes in the
  project's checkout (apply is refused while there are any, so no local work is overwritten);
- an operation in progress (merge, cherry-pick, rebase) in the checkout (refused);
- **expected conflicts**: the patch is applied with `git apply --cached --3way` to a private
  temporary index filled from the checkout's `HEAD`; files it reports as conflicted are listed.

**Apply** (`applyAttempt({ setId, attemptId, expectedPatchHash })`) repeats the snapshot and refuses
with `stale` when the patch hash differs from the preview's (the attempt changed after the
preview). It refuses (`refused`) for blocked paths or an operation in progress. Otherwise it runs
`git apply --3way --index --whitespace=nowarn <patch>` in the project's checkout:

- success → `applied`: the changes are staged in the checkout (review them in the Review pane's
  Staged view, commit when satisfied). Nothing is committed.
- conflicts → `conflict` with the unmerged paths: Git left standard conflict markers in those files
  and the other files applied. Orvlet never resolves, continues or reverts on its own; the user
  resolves in the editor or the Review pane.
- any other failure → `refused` with Git's message; `git apply` changes nothing in that case.

The applied attempt is marked `applied` (conflicts included) and the set `applied`; a set can be
applied once.

## Cleanup

After an apply the UI asks: "Remove the other N attempts?" and names, per attempt, the worktree
folder that will be deleted with its uncommitted changes, the branch that will be deleted when it
has no commits of its own (`git branch -d`; refused otherwise and reported) and that its task will
be archived (history kept, Undo from the archive). Only after confirmation the Host runs
`cleanupAttempts({ setId, attemptIds, confirm: true })`: stop the attempt if it still runs, archive
its task (`archiveTask`), remove its worktree with `discardChanges: true` and `deleteBranch: true`.
The applied attempt is never removed by cleanup; its worktree stays until the user removes it like
any worktree. Cleanup can also be started without an apply (**Discard attempts…**), with the same
confirmation. Each result is reported per attempt; a failure does not stop the others and nothing
is retried.

## Agents

The Agents page has an **Attempts** section (above Scheduled) listing the sets of the local Host
that are not closed: the prompt's first line, the project, and per attempt its number, model and
status as text, with **Compare** (opens the compare view). The attempt tasks themselves appear in
their worktree projects' groups like any task while those projects are open.

## Entry points

- The new-task menu (the arrow next to **New task**) has **Run N attempts…** for local projects.
- The dialog: prompt, number of attempts (2–4), the mode (Ask before changes or Edit
  automatically), per attempt a model (default: the current one) and
  a profile (default: Default), and a note that each attempt gets its own worktree and runs in
  parallel (local models may run one after another to fit in memory).

## Boost

`/boost <task>` (`specs/multi-agent-commands.md`) starts an attempt set with a `boost` section:
the project checks the user confirmed, run by the Host in each completed attempt's worktree inside
the command sandbox, and one reviewer that compares the attempts and recommends one. The set stays
`running` while a check or the review runs; `stopAttemptSet` stops everything of the set and
`reviewAttemptSet` repeats the review. Applying stays the Compare view's **Preview apply…**.

## Persistence

`<orvlet data root>/attempts/v1/<setId>.json`, written atomically (temp file + rename, mode 0600),
validated at runtime when read; an unreadable file is set aside as `<name>.corrupt-<time>` and never
overwritten. `setId` is a UUID. At most 50 closed sets are kept; older closed sets are deleted from
the store (their worktrees and tasks are not touched). The prompt is stored so the compare view can
show it; nothing else from the conversation is stored.

## Failure semantics and privacy

Every Host error is a plain-English message; Git's stderr is included as detail. No operation is
retried silently. Paths, branch names and statuses may be logged; prompts, patches and file
contents are not. Nothing contacts the network except the model requests the attempts' own tasks
make.

## Verification

- `packages/services/test/attempts.test.ts` with real temporary repositories and fake task and
  model ports: validation, create (worktrees, tasks, traces), memory-gate scheduling (local
  attempts sequential when memory is short, remote attempts parallel), outcome following (only the
  set's trace), stop, restart recovery, snapshot including untracked files, preview (blocked paths,
  moved `HEAD`, expected conflicts), apply (clean, stale, refused, conflict), cleanup (archive,
  worktree removal, applied attempt kept), persistence and corrupt-file handling.
- `packages/ui/test/walkthroughAttempts.test.ts`: attempt labels, cost text, which attempts a
  cleanup removes, the confirmation text and the model options.
- Real app (isolated profile, Ollama on loopback): run 2 attempts on a scratch repository, compare,
  apply one, confirm the other worktree and branch are removed and its task archived.
- Real app (isolated profile, scripted loopback model): `tests/fixtures/attempt-compare-models-real-app.row2702.mjs`
  sends one prompt to two chosen models in two attempt worktrees and shows each model's answer and,
  under **Show patch**, its actual unified-diff hunks in the same compare view; the project checkout
  stays on its base and each worktree holds its own change.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. Every Git call of an attempt (snapshot trees, patches, apply) runs at `internal-write`.
