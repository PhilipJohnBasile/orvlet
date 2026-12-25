# Moving a task and its Git state between this Mac and a runner

Ledger row 1674. Extends `specs/cloud-runner-sessions.md` (runners, `orvlet runner handoff` and
`attach`, which copy files without history) and `specs/worktrees.md` (managed worktrees). The CLI
commands below and the desktop's **Move to runner…** and **Move back to this Mac** ("Desktop" below)
share one Git implementation (`@orvlet/shared/node/task-host-move`).

## Commands

```
orvlet runner move <runner> --session <id> [--cwd <local dir>] [--prompt <next step>]
                   [--include-secret-files] [--approvals deny|ask]
orvlet runner move-back <runner> <runner session id> [--cwd <local repository>] [--prompt <next step>]
                        [--include-secret-files] [--approvals deny|ask]
```

## Behavior

- **A new linked task on the destination, not a moved session.** As for worktree continuations
  (`specs/worktrees.md`), a session belongs to its workspace and its owner: the source task stays
  where it is, unchanged; the destination gets a new task whose first message carries the earlier
  conversation (user and assistant text, oldest cut first beyond 200,000 characters) framed as a
  record of earlier work, then the next step (`--prompt`) or "Continue the task from where it
  stopped". The destination's own Orvlet and models answer; no local credential or provider file is
  sent to a runner.
- **Git state, this Mac → runner.**
  1. A snapshot commit of the checkout: a private index (`GIT_INDEX_FILE` in a temporary folder)
     starts from `HEAD`, takes the tracked changes (`git add -u`) and the files Git sees that are not
     in `HEAD` (untracked or newly staged) chosen by the shared `selectHandoffFiles` rule (files that
     may contain secrets left out unless `--include-secret-files`, nested repositories left out),
     then `write-tree` and `commit-tree` with the base commit as parent. The user's index, files,
     branch and refs are never changed; the snapshot travels under `refs/orvlet/move/<id>`, which is
     deleted right after the bundle is made. A repository without a commit is refused.
  2. The bundle (at most 512 MiB) is sent over the runner's ssh to
     `<workspace root>/.orvlet-moves/<id>.bundle`.
  3. On the runner, a bare repository per source repository
     (`<workspace root>/.orvlet-repos/<first 16 hex of the first commit>.git`, so a later move of the
     same repository reuses it) fetches the snapshot, and a worktree
     `<workspace root>/<project>-<id8>` (refused when it exists) gets the branch
     `<source branch>-<id8>` at the snapshot, then `reset --mixed` to the base: the same commit with
     the same uncommitted changes (staged changes arrive unstaged). The bundle and the move ref are
     removed. Runner Git runs with hooks and fsmonitor off.
  4. The runner task starts in that worktree over ACP (`orvlet acp` through ssh).
- **Git state, runner → this Mac** (`move-back`, only for a task that `move` created and that has not
  come back yet):
  1. The runner checkout's base commit, branch and untracked files are read; untracked files that may
     contain secrets (unless `--include-secret-files`) and nested repositories stay on the runner.
  2. The runner makes the same kind of snapshot (private index, `commit-tree`) and sends its bundle
     back (base64 over ssh); its move ref is removed.
  3. Locally the snapshot is fetched under the move ref (a user action, `specs/git-hardening.md`) and
     restored into a new managed worktree `<dataBaseDir>/.orvlet/worktrees/<repoHash>/move-<id12>`
     (the `specs/worktrees.md` layout) on branch `<source branch>-back-<id8>` at the runner's base
     commit with the runner's uncommitted changes. Its metadata (`.meta/<taskId>.json`, `createdBy:
     "user"`, `carriedChanges: true`) has `continuedFrom: { sessionId, title, workspacePath,
     workspaceIdentity }` naming the runner session and its `remote:ssh:` identity. The user's own
     checkout and branch are never changed; the runner worktree is left as it is.
  4. A new local task starts in that worktree with the runner's conversation.
- **Identities.** The move record (`~/.orvlet/cli/runner-moves.json`, validated, at most 1,000) keeps
  for each side the session id, `workspaceIdentity?.trim() || workspacePath` (the local path; the
  runner's `remote:ssh:<host>:<port>:<user>:<path>`), folder, branch, base and snapshot commits. The
  runner session is also recorded in `runner-sessions.json` like a handoff, so `orvlet runner attach`
  reopens it. `move-back` finds the record by runner, remote session id and the exact remote
  workspace identity (a runner that now points at another host is refused, as for `attach`);
  nothing is matched or merged by path.
- **Safe point.** `move` copies a stored session, so it refuses a task that another process may still
  write to. Before it reads the task, it asks this Mac's session store which other processes hold
  the task or one of its child sessions open: the per-connection owner claims of
  `specs/cli-task-deletion-admission.md` (`task_connection_owner`), read without claiming the task.
  A claim of a process that has exited does not count. Any other live holder (an `orvlet agent
  run`, the TUI, `orvlet acp` or a desktop agent with the task open, whether its turn is running or
  idle) refuses the move: "Task <id> is open in another Orvlet process (pid <n>), which may be
  running a turn. Wait for that turn to finish and close the task there, then move it." The check
  runs again after the snapshot and before anything is sent, so a turn that started while the task
  was read also refuses. The move does not wait or retry. Nothing has left this Mac and the source is
  unchanged. `move-back` does not inspect the runner's store: a runner task attached to in another
  process at the same time is not detected.

## Desktop

The desktop moves a task between this Mac and an SSH runner through the window's Local Host, on the
SSH connection of the runner workspace (`specs/cloud-runner-sessions.md`, "Desktop: Move to
runner"). The runner task is an ordinary task of an SSH remote workspace, so the runner's Orvlet
server owns it (owner and lease routing, approvals and the CommandInbox are those of any remote
task); this Mac's agent owns the local tasks.

- **Move to runner…** (`IRunnerHandoffService.moveLocalProject`, the same request as
  `copyLocalProject`: the source task, **Folder on the runner** and the folder name
  `<project>-<first 8 of the task id>`). The Host checks, as for the copy, that the task is a local
  task of exactly that project in its own task index. For a Git repository with a commit it makes
  the snapshot commit and bundle of "Behavior" above, uploads the bundle over the connection's SFTP
  into the private staging folder `~/.orvlet/tmp/runner-handoff/` and runs the runner side of step 3
  with **Folder on the runner** as the workspace root: bare repository
  `<Folder>/.orvlet-repos/<first 16 hex of the first commit>.git`, worktree `<Folder>/<project>-<id8>`
  (the copy's folder name; refused when it exists) on branch `<source branch>-<move id 8>` at the
  base commit with the uncommitted changes. A repository without a commit falls back to the file
  copy of `specs/cloud-runner-sessions.md` (the result then has no `git` part and the first message
  says the files were copied). The result names the worktree (`pwd -P`), the branch, the base and
  snapshot commits, the move id and the left-out files. The renderer opens that folder as an SSH
  remote workspace and starts the runner task exactly as after a copy (identity
  `remote:ssh:<host>:<port>:<user>:<path>`, the remote session id of that connection, the checks of
  steps 4 and 5 there). The first message says the folder is a worktree on branch `<branch>` at the
  same commit with the same uncommitted changes, then the earlier conversation and the next step.
- **Move record.** The Host writes one file per move, `<dataRoot>/runner-moves/<move id>.json`
  (mode 600, runtime validated on read): the move id, the creation time, the source side (task id,
  `workspaceIdentity?.trim() || workspacePath`, repository root, branch, base and snapshot commits)
  and the runner side (worktree path, its `remote:ssh:` identity built from this connection's own
  target, branch, base and snapshot commits). A move back writes `<move id>.returned.json`, created
  exclusively, so two windows never bring the same task back twice. Nothing is matched by path
  alone: the runner side is found by its full identity.
- **Move back to this Mac** in the menu of a task of an SSH remote workspace (desktop window only,
  not while the task runs a turn). The renderer reads the runner task through its own remote agent
  (routed by its workspace identity and remote session id) and refuses a session that is running,
  waiting or paused, or empty. Then `IRunnerHandoffService.moveTaskBack` on that task's own
  connection (`runnerWorkspacePath`, `runnerWorkspaceIdentity`, `runnerTaskId`,
  `includeSecretFiles`): the Host builds the identity of that path on its own connection and refuses
  a request whose identity differs ("This runner folder belongs to another connection."), finds the
  move record of exactly that identity ("This task was not moved to this runner with its Git state;
  only a task moved with Move to runner… can move back."), refuses a move that already came back
  ("This task already came back in <worktree>."), then runs steps 1-3 of "Git state, runner → this
  Mac" over the connection (the runner bundle is streamed back into a private temporary file, at
  most 512 MiB) into a managed worktree `<dataRoot>/worktrees/<repoHash>/move-<id12>` of the
  recorded local repository on branch `<source branch>-back-<id8>`, with metadata
  `createdBy: "user"`, `carriedChanges: true` and `continuedFrom` naming the runner task, its runner
  folder and its `remote:ssh:` identity. The renderer then starts a new local task in that worktree
  (its path is the workspace and identity) whose first message carries the runner conversation. The
  runner worktree and the source task are left as they are; the user's own checkout never changes.
- **Safe point.** In the desktop the window's own agent owns its local tasks, so the renderer's
  status read (running, waiting or paused refuses) is the safe point for **Move to runner…**; the
  runner's server owns the runner task and the same status read through it is the safe point for
  **Move back**. A turn that starts after that read is not detected.
- Web remote clients and task windows never reach these methods (the same channel rules as the copy
  service; a web remote client's service only refuses).

## Failure

Every step before the destination task starts leaves the source unchanged: a missing commit, a
failed snapshot, upload or fetch, an existing runner folder ("The runner already has that folder."),
an unknown session ("No recorded session …"), a task that already came back ("This task already came
back as session … in …"). An uploaded bundle is removed when the runner worktree cannot be made.

## Verification

- `apps/orvlet-cli/packages/cli/test/runner-move-safe-point.row1674.test.ts`: real writer processes
  hold the task or its child session open; the safe point names their pids, ignores the caller's own
  claim, another task's holder, a closed holder and one that exited without releasing.
- `tests/runner-move-running-turn.row1674.test.ts` (built CLI, scripted model, no SSH server): while
  a separate `orvlet acp` process runs a slow turn of the task, `orvlet runner move` refuses before
  reading or sending anything; after that process closes the task, the same move passes the safe
  point and stops at the closed runner port.
- `tests/runner-move.row1674.test.ts` (built CLI): the runner is the loopback sshd
  (`ORVLET_TEST_SSHD=1`) or an SSH account the owner provides (`ORVLET_TEST_RUNNER_HOST`, `_USER`,
  `_PATH`, `_IDENTITY_FILE`, `_KNOWN_HOSTS`, `_ORVLET_COMMAND`, optional `_PORT` and `_MODEL_URL`;
  the test writes only inside `_PATH`, where the runner's Orvlet HOME and worktrees live, and checks
  the runner's files over SSH). The model is scripted, or a real local model served by the Orvlet
  Engine (`ORVLET_TEST_MOVE_ENGINE_HOME`, optional `ORVLET_TEST_MOVE_MODEL`,
  `ORVLET_ENGINE_EXECUTABLE`, `ORVLET_TEST_MOVE_RECEIPT`) on both sides. A
  local task on branch `feature` with a modified, a staged and an untracked file plus `.env` and an
  ignored file moves to the runner; the runner worktree has the same base, its own
  branch and the changes, without `.env` or the ignored file; the runner agent sees the earlier
  conversation, changes files and answers; the user's checkout, index and refs are unchanged; the
  task moves back into a managed local worktree with the runner's changes, a new local task sees the
  runner's conversation, the metadata names the runner session and identity, and moving back twice
  or an unknown session is refused.
- `tests/runner-move-desktop-host.row1674.test.ts`: the Host service against a runner shell backend
  (no SSH server): the move makes the runner worktree with the base, branch and changes and writes
  the record with the connection's identity, a repository without a commit falls back to the copy,
  the move back restores a managed worktree with the runner's changes and metadata, and another
  identity, an unrecorded folder and a second move back are refused.
- `tests/fixtures/task-host-move-desktop.row1674.mjs` (Electron, loopback sshd, scripted models):
  **Move to runner…** and **Move back to this Mac** through the real renderer, Main and Host.
- A second machine or user account: not exercised (the external-runner inputs above exist for it).
