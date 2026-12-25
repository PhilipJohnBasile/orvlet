# Automatic commits after agent turns

## Goal

Opt-in, per local project: after each agent turn that finishes successfully, commit exactly the
files that changed during the turn, with a Conventional Commit message, after an optional check
passed — like Aider's auto-commits, but never pushing and never on by default.

## Settings

Settings → Git → **Automatic commits** for the active project
(`packages/ui/src/settings/GitAutoCommitSection.tsx`): **Commit after each successful agent turn**
(off by default) and **Check before committing** (optional, one line, at most 500 characters), plus
the last 20 outcomes (Committed, Check failed, Skipped, Failed) with time, commit and message.

`getAutoCommit` / `setAutoCommit` on `IGitService` read and write the Host's
`<data root>/auto-commit.json`, keyed by workspace identity (`workspaceIdentity || workspacePath`).
Only local projects can turn it on; a workspace with a remote identity is refused. The setting is
stored by the Host, never in the project, so a repository cannot turn it on or choose the command.

## Turn boundaries

- The task index syncer fires `onSessionTurnStarted` when a session becomes `running` after being
  new, a draft or finished (`isTurnStartTransition`), and the existing terminal event when the turn
  ends. The desktop Local Host (not a desktop-attached remote Host) connects both to the engine
  (`packages/services/src/git/autoCommitService.ts`).
- **Turn start.** When the project has automatic commits on, the Host records the project folder's
  files as a Git tree built in a temporary index (tracked and untracked files, `.gitignore`
  respected); the user's index, files and refs are untouched.
- **Recording before the agent can act.** When this Host submits an input that may start a turn,
  the agent service asks the engine first (`beforeTurnInput`) and waits for the recording at most
  5 seconds; the later turn-start observation keeps that record (for up to 2 minutes). Covered
  inputs: `sendPrompt`; v4 `sendText` and `sendDesignImplementation` (not repair-owned);
  `createSession` with `firstInput`; `createSelectionSideSession` with `firstInput`.
  - A turn's start record is replaced **only when a turn actually starts**. The engine knows which
    sessions are in a turn (a turn it saw start and not yet end, or an input it recorded and not yet
    settled). For a session in a turn, an input is steering, queued or an answer and records
    nothing; the running turn keeps its record and all its edits are committed with it. Inputs
    that carry a question answer (`asyncQuestionAnswer`) or `requestedDelivery: "queue" | "guide"`
    never record. A `requestedDelivery: "startNow"` input while a turn runs takes **no** tree when it
    is submitted or acknowledged (the running turn may still be writing); an accepted `startNow`
    only marks that the next turn follows this one directly.
  - **The turn boundary is one tree.** When the turn-end event arrives, the engine takes the end
    tree of the ending turn right then (not later, when that turn's queued settlement runs). The
    ending turn is compared against it, and when an accepted `startNow` is waiting it is also the
    next turn's start record, so every edit lands in exactly one of the two turns.
  - The agent's answer decides: the record is kept only when the command was accepted and its
    result says the input was delivered `startNow` (`inputAccepted.delivery`, or `input.delivery`
    of a created session; `sendPrompt` has no delivery and counts as `startNow` when accepted). A
    rejected, failed, duplicate or no-op command, a thrown send, or a queue/guide delivery discards
    the record at once (no stale record is left for a later turn) — **except** when the engine has
    meanwhile seen that session's turn start: an answer never removes the record of a turn that has
    already started (it is that turn's only start record).
  - A new session's id is only known from the command result: the record taken before
    `createSession`/`createSelectionSideSession` is bound to `result.sessionId`, and is ignored when
    that session's turn has already ended.
  - **Late recording is visible.** When the recording is not finished within 5 seconds the input is
    sent anyway, the agent service logs a warning (`auto-commit start record was not ready`) and
    settles the handle with `sentBeforeRecorded: true`. The engine marks that turn's outcome
    `lateStart: true` whenever the input was sent before its record finished — told by the service,
    or seen by the engine because the record was still pending at settlement — even when the
    record finished before the agent's answer arrived. Settings → Git shows "Start recorded late:
    edits made before it may be missing from this commit."
  - Turns the Host did not submit (automations started inside the agent, other clients, queued
    inputs that start later) are recorded when the Host observes the turn, a moment after it starts.
  - The turn-end event takes the session's record synchronously, so a following turn-start
    observation can never replace the record of the turn being settled.
- **Real model test.** `packages/services/test/gitAutoCommitRealModel.test.ts` (opt-in:
  `ORVLET_ENGINE_TEST_BINARY` and `ORVLET_AUTO_COMMIT_REAL_MODEL` = a local MLX model folder) runs
  the same Host wiring against the Orvlet Engine serving a real local model: the model itself
  chooses the Write call and writes the commit message.
- **Real agent turn test.** `packages/services/test/gitAutoCommitRealAgent.test.ts` runs the built
  agent over stdio against a scripted model on 127.0.0.1 through the v4 `createSession` and
  `sendText` commands: the agent's own Write tool changes the project, the TaskIndex events drive
  the engine, and the commit message comes from `generateWorkspaceText` on the same agent service.
  A steering `sendText` while the turn runs does not reset its record.
- **Turn end.** Turns are handled one at a time. Without a start record, or with the setting off,
  nothing happens. Otherwise the Host records the tree again and compares (`git diff-tree`); no
  change means nothing is recorded. Then, in order:
  1. a turn that did not finish successfully (stopped, failed) → **Skipped**;
  2. more than 200 changed files, a detached HEAD, or a merge, rebase, cherry-pick or revert in
     progress → **Skipped** with the reason;
  3. the check command, run with the user's shell in the project folder **inside the command
     sandbox** (the project's sandboxed mode, Workspace write when it has none, network only when
     that mode allows it; the scripts it runs are project files an agent may have written), 10
     minutes at most → **Check failed** with the exit code and the last output lines when it does
     not exit with 0, or with the reason when no sandbox can be enforced (the check is then not run
     and nothing is committed);
     its environment and the processes it leaves behind are handled as for watcher scripts
     (`specs/automation-triggers.md`, "Watcher scripts": the agent's shell environment policy, its
     own process group ended at the timeout and after it exits; a process that leaves the group can
     outlive it);
  4. the message: the current model is asked for one Conventional Commit message for the file list
     and a bounded diff (`querySource: git_auto_commit`, marked as data); an answer that is not a
     Conventional Commit, or no model, gives `chore(agent): update <file or N files>`;
  5. the commit: the turn's changes are exactly the diff from the turn-start tree to the end tree,
     captured as raw standard output in a Host-created private file (`git diff --binary --full-index
     --no-textconv --no-ext-diff --src-prefix=a/ --dst-prefix=b/`, with `diff.noprefix` and
     `diff.mnemonicPrefix` off), so the bytes of every file (any encoding, any size) reach the commit
     unchanged. It is applied onto HEAD's tree in a temporary index (`git apply
     --cached`) and must also apply to the user's index (`--check`); if either fails (the turn
     overlaps uncommitted changes that were there before it, or the turn already committed its changes
     itself, each with its own reason) → **Skipped** and nothing changes.
     Otherwise `commit-tree` with HEAD as parent, `update-ref` of the checked-out branch (fails if it
     moved), and the same diff applied to the user's index, so what the user had staged stays staged
     on top of the new commit → **Committed**.
- Changes that were there before the turn, staged or not, are never committed: they stay in the
  working tree and the index. Changes the user makes in the same files while the turn runs are part
  of the end tree and are included. Hooks do not run. Nothing is pushed.

## Worktree tasks

Settings → Git → Worktrees → **Finish worktree tasks with a draft pull request** (`gitWorkflow.
finishWorktreeTasksWithDraftPullRequest`, off by default; a remote Host reads its own setting). When
it is on, a task whose workspace is an Orvlet-managed worktree (`listWorktrees` reports the current
entry as managed, with metadata and a branch; the task need not be on screen) does not stop and wait
after a successful turn:

1. The turn is committed by this engine exactly as above, even when the worktree project's own
   **Commit after each successful agent turn** is off (the start record is taken for it, the same
   checks, checklist, message and skip rules apply, and only the turn's own files are committed).
2. After **Committed**, the Host pushes the worktree's branch: `git push --set-upstream -- <remote>
   refs/heads/<branch>:refs/heads/<branch>` with the user's Git configuration and credentials,
   `GIT_TERMINAL_PROMPT=0` (never a prompt), at most 120 seconds, once, no retry. The remote is the
   branch's configured remote, else `origin`, else the first remote; without one nothing is pushed.
3. When the push succeeded and no pull request is open for the branch, it opens a **draft** pull
   request through the existing GitHub service (GitHub CLI or the saved token; `specs/github.md`):
   title = the commit subject, body "Opened as a draft by Orvlet when this worktree task's turn
   finished." with the commit, base = the worktree's recorded base branch (`origin/main` → `main`),
   else the remote's default branch, else `main`. An open pull request for the branch is kept and
   only updated by the push.

The outcome records `published: { pushed, remote?, pullRequest?: { number, url, created }, message }`
and Settings → Git lists it under the commit. A failed push or pull request leaves the commit local
and says why ("Could not push …", "… the draft pull request was not opened: …"); nothing is retried,
merged, force-pushed or deleted. Skipped, failed or unchanged turns publish nothing. Workspaces that
are not managed worktrees, and remote workspace identities, are never published by this setting.

## Plan steps

Settings -> Git -> Automatic commits -> **Commit after each finished plan step**
(`settings.commitPlanSteps`, off by default, per local project, kept by the Host like the other
settings). It is independent of **Commit after each successful agent turn** and works with it.
The behaviour is written from the problem statement (a commit per finished todo step that provably
owns its change); no code or prompt of another product is used.

- **Observation.** The Local Host observes plans itself, for every running local turn, with or
  without an open task view (`packages/services/src/git/planStepBinding.ts`). At turn start (the
  TaskIndex `onSessionTurnStarted` fact) and when the project has the setting on, the Host adds one
  listener of its own to that session's agent events (`onDynamicSessionEvent`, one per session, ended
  by the turn-end fact). It does not use the task adapter's streams, so a view sees nothing twice and
  no second renderer subscription exists. A successful `TodoWrite` result of the main agent (not a
  subagent) reports the plan it stored and the one it replaced; the first plan seen for a session
  starts from the replaced one. The engine API is `planUpdated(target, steps)` (`PlanStepCommitEngine`),
  idempotent: it compares statuses with the last ones seen, so repeated or duplicate deliveries act
  once. Steps are keyed by their text (a repeated text gets a repeat number). A plan first seen with a
  step already `completed` treats it as history. Remote workspace identities are ignored; the engine
  runs on the Local Host only, not on a desktop-attached remote Host.
- **Window.** When a step becomes `in_progress` the Host records HEAD, the repository root and the
  uncommitted paths (`git status --porcelain=v2 -z --untracked-files=all`, inside the project folder,
  at most 200) with the hash of each one's working-tree content (`git hash-object --no-filters`;
  `deleted` when absent). The window is kept in memory and is dropped when the step goes back to
  `pending` or leaves the plan. Windows of one workspace (`workspaceIdentity?.trim() ||
  workspacePath`) that are open at the same time mark each other `shared`, permanently.
- **Done.** When the step becomes `completed` the window is settled, one workspace at a time:
  1. no recorded window (the step went from `pending` straight to done, or the baseline could not be
     read) -> **Skipped**, keeping the uncommitted path list, no commit;
  2. commits made during the window (HEAD moved forward from the baseline, at most 50) are
     **adopted**: they are recorded as the step's commits, oldest first, and are not committed again;
  3. nothing changed (no path changed, no commit) -> **Skipped**, "changed nothing";
  4. the window was shared with another task's -> **Skipped** with the path list (adoption is also not
     claimed);
  5. a path that was uncommitted when the step started changed again (different content, or no longer
     uncommitted without an adopted commit having taken it) -> **Skipped** with the path list. Earlier
     uncommitted paths that stayed exactly as they were do not block the commit and are never part of
     it;
  6. a detached HEAD, a merge/rebase/cherry-pick/revert in progress, or more than 200 paths -> **Skipped**;
  7. the check and validation checklist run exactly as for a turn commit (`autoCommitChecks.ts`, the
     command sandbox) -> **Check failed** with nothing committed;
  8. the commit: the changed paths are added in a temporary index built from HEAD, `commit-tree` with
     HEAD as parent and `update-ref` of the checked-out branch (fails if it moved). In the user's
     index only these paths are reset to the new commit (`git reset -q -- <paths>`); everything else
     the user staged stays staged, and no dirty file is touched. Hooks do not run, nothing is pushed.
- **Adopted commits.** When commits were adopted and the remaining changes are committed too, the
  outcome is **Committed** for the new commit and says how many commits were adopted. When only
  adopted commits exist the outcome is **Committed** with message `Adopted N commit(s) made during
  the step: <last subject>` and the last adopted commit. When adopted commits exist but the remaining
  changes are skipped, the outcome is **Committed** (the adopted work) and lists the uncommitted paths.
- **Subject.** One line in the repository's style, from the step text: when at least 40% of the last
  20 non-merge subjects are Conventional Commits the subject is `type: text` with type `fix`, `test`,
  `docs`, `refactor`, `feat` guessed from the first word (else `chore`) and a lower-case first letter;
  otherwise the text with a capital first letter. Trailing punctuation is removed and the line is cut at
  72 characters. No body, no trailer, no model call.
- **Not committed twice.** The paths a step commit took are remembered for the session; the turn
  commit of the same session leaves them out (`stepCommittedPaths`) and commits only the remaining
  files. If a step-committed path was edited again after its step, that later edit stays uncommitted.
- **History.** Outcomes go to the same last-20 list with the step text (`step`); Settings shows
  `step "<text>"` before the commit.
- Limits: the plan is seen when the `TodoWrite` result arrives and the baseline is taken at once, so an
  edit made within milliseconds of it is already in the baseline and is left uncommitted (never
  over-committed); edits by tools running in parallel with the `TodoWrite` call may fall on either side; a step the user
  completes while editing files in the same project from outside the agent is indistinguishable from
  agent work (the same limit as the turn commit).

- **Review.** The same windows also feed the independent plan-step review (`specs/plan-step-review.md`):
  a project that turned on **Review each finished plan step** records windows even with plan-step
  commits off, and a settled step is reported to the reviewer (`onStepFinished`) before any commit.

### Plan-step verification

Executed (2026-10-26):
- `pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/planStepCommit.row2026.test.ts` - 9 tests, real temporary Git repositories: only the window's paths are committed and earlier staged/unstaged changes stay; plain and Conventional subjects; an adopted commit; each skip reason (no baseline, earlier path changed again, overlapped task, nothing changed); off / remote / failing check; the turn commit leaves out step-committed paths.
- `... planStepCommitHost.row2026.test.ts` - 1 test: Host binding with scripted TodoWrite results and no task adapter or view; one listener per turn, duplicate delivery commits once, listener ended with the turn, remote and setting-off ignored.
- `... planStepCommitRealAgent.row2026.test.ts` - 1 test: the built agent CLI over stdio with a scripted model runs a real TodoWrite (in progress), Write, TodoWrite (completed) turn with no task view attached; exactly one Committed outcome for that step, the user's own edit stays uncommitted.
- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/gitAutoCommitPlanSteps.row2026.test.tsx` - the setting toggle, and the history shows the step.

Not run: a real Electron session with a real model; offline run. See the receipt at
`docs/parity-workstreams/receipts/thinkrail-20261026/row2026/README.md` for the gate results.

## Validation checklist

Besides the single check, a project can list up to four named validation items that must all pass
before an automatic commit is made (for example `schema: node scripts/check-schema.mjs`, `lint:
pnpm lint`, `tests: pnpm test`). Settings → Git → Automatic commits shows the checklist with **Add
item** (a name of 1–20 lower-case letters, digits and `-`, starting with a letter, unique, and a
one-line command with the check command's limits) and **Remove**. The single check is reported as
`check`, so while it is set no checklist item may be named `check`.

- Stored as `settings.checklist: Array<{ name, command }>` (0–4 entries, validated with the same
  schema by the Host; a repository cannot set it).
- At step 3 above the single check (named `check`) runs first, then the checklist items in order,
  each exactly like the check: the command sandbox, the watcher-script environment and process
  group, 10 minutes at most. The first item that fails, times out or cannot run ends the step:
  **Check failed** ("The tests check exited with code 1; nothing was committed. …") and the later
  items are `not-run`.
- Every outcome that ran the checklist keeps `checks: Array<{ name, status: passed | failed |
  timed-out | not-run | refused, exitCode? }>`; Settings shows them after the outcome ("schema
  passed · lint passed · tests failed (exit 1)"). A commit is made only after every item passed.
- Nothing about the checklist is sent to a model.

## Verification

`packages/services/test/gitAutoCommit.test.ts` (also: a checklist whose second item fails commits
nothing and records schema passed, lint failed, tests not run; all items passing commits and
records every item; invalid checklists are refused) (real repository, scripted model answer through the
Host's commit message generator): the turn-start transition; a turn that edits and adds files is
committed alone (an earlier user change stays uncommitted and the index agrees); staged and
unstaged edits made before the turn in the same and other files stay out of the commit and in the
index; a failing check
commits nothing; a stopped turn is skipped; turned off does nothing; a non-Conventional answer falls
back to `chore(agent)`; a remote workspace is refused.
`packages/services/test/worktreeTaskPublish.row1874.test.ts` (real repository, managed worktree and a
local bare remote; the GitHub service is a recording fake): with the setting on a worktree turn is
committed while the project's automatic commits are off, the branch reaches the remote and one draft
pull request is opened against `main`; the next turn keeps the open pull request; the setting off, a
plain project folder and a missing remote publish nothing.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. Every Git call of an automatic commit runs at `internal-write`: no repository hook, filter or signing program.
