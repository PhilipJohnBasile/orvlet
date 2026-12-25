# Workspace tasks and pipelines

## Goal

The Tasks section of the Run and Debug side pane (`specs/debug-workbench.md`) lists the build and
run tasks a local workspace already declares — `package.json` scripts, Makefile targets and Cargo
commands — runs any of them in a terminal tab of the side pane's lower region (a split next to the
pane), and chains tasks into **pipelines** that run stage by stage with progress, stop at the first
failure and can be cancelled.

## Ownership

```
renderer: Tasks section (packages/ui/src/run-debug/TasksSection.tsx) ── view + commands
  terminal tab (lower side pane region) ── an ordinary terminal tab started with a Host launch id
Local Host: WorkspaceTaskService (packages/services/src/debug-workbench/tasks/)
  per workspace key: discovered tasks, saved pipelines (persisted), the one running pipeline
  terminal launches ── taken once by the terminal service (same path as terminal handoffs)
```

- Workspace key = `workspaceIdentity?.trim() || workspacePath`; local workspaces only (a remote or
  non-path identity is refused, as in the debug workbench).
- The Host is the single owner of tasks, pipelines and runs; the renderer renders validated
  snapshots (`@orvlet/shared/debug-workbench`, `workspaceTask*` schemas) and sends commands.

## Discovery (read-only)

| Source | Tasks | Command |
| --- | --- | --- |
| `package.json` `scripts` (workspace root) | one per script | `<pm> run <script>`; `<pm>` is `pnpm` with `pnpm-lock.yaml`, `yarn` with `yarn.lock`, `bun` with `bun.lock`/`bun.lockb`, else `npm` |
| `Makefile` / `makefile` / `GNUmakefile` (workspace root) | explicit targets (`name:` at the start of a line; not `.PHONY`-style special targets, not pattern rules with `%`, not variable assignments) | `make <target>` |
| `Cargo.toml` (workspace root) | `build`, `check`, `test`, `run`, `clippy` | `cargo <command>` |

At most 200 tasks per source; files larger than 1 MiB are skipped. A script or target whose name
starts with `-` is not listed (it would be read as an option). Nothing is executed during
discovery. A task id is `<source>:<name>`.

## Running

- Running project tasks executes project code: every run (terminal or pipeline) requires a
  trusted folder (the same `isAutomationAllowed` gate); an untrusted folder shows "Trust this
  folder to run and debug" and nothing starts.
- The executable (`npm`, `pnpm`, `yarn`, `bun`, `make`, `cargo`) is looked up on the Host `PATH`
  and in `/opt/homebrew/bin`, `/usr/local/bin`, `~/.cargo/bin`; a missing one is reported by name.
  Arguments are passed as an argument list, never through a shell.
- The environment is the shell environment policy's (the same filtering as the debug workbench).
- **Run in terminal**: the Host prepares a launch (program, arguments, workspace folder,
  environment, label) and returns a one-time id valid for 60 s; the renderer opens a terminal tab
  with that id in the lower side pane region; the terminal service takes the launch (as it does
  for terminal handoffs) and runs the program in the tab. When the program exits the tab shows its
  exit code. Several task terminals can be open side by side in the lower region.

## Pipelines

- A pipeline has a name (1–80 characters) and 1–20 stages, each a task id. Pipelines are saved per
  workspace key in `<data root>/workspace-tasks/pipelines.json` (at most 50 per workspace), written
  atomically.
- **Run** (one pipeline per workspace at a time): stages run one after another in the workspace
  folder, each in its own process group behind the parent-death watchdog, output captured (32 KiB
  ring per stage, control sequences removed). A stage whose task no longer exists fails the run
  before anything starts. The first failing stage (non-zero exit) stops the pipeline; later stages
  are `skipped`.
- Progress: the snapshot lists each stage's state (`pending`, `running`, `passed`, `failed`,
  `skipped`, `cancelled`), exit code and duration, and the run's state (`running`, `passed`,
  `failed`, `cancelled`).
- **Cancel** ends the running stage's process group (SIGTERM, SIGKILL after 2 s); remaining stages
  become `cancelled`.

## Shadow checks

Checks of the workspace's uncommitted changes (typically the agent's edits) in a hidden copy, so
builds, linters and tests never touch the user's folder, running dev servers or build outputs.

- **Checks** are chosen from the discovered tasks (for example `npm:typecheck`, `npm:lint`,
  `npm:test`, `cargo:check`; at most 6) and saved per workspace key with the pipelines.
- **Shadow worktree.** For a check run the Host creates `git worktree add --detach <data
  root>/shadow/<run id> HEAD` from the repository that contains the workspace (a git repository is
  required), applies the repository's uncommitted changes (`git diff HEAD --binary`, applied with
  `git apply`) and copies untracked, not ignored files (`git ls-files --others
  --exclude-standard`, at most 500 files and 20 MiB), all with paths relative to the repository
  root. When the workspace is a subfolder of the repository (a monorepo package), the checks run
  in the same subfolder of the shadow worktree. The workspace's `node_modules` (and the
  repository root's) is linked by symbolic link when present, so checks do not reinstall.
- Untracked files are copied only when they are not ignored by the repository's `.gitignore`
  files, `.git/info/exclude` **and the user's global excludes file**: the Host reads the user's
  `core.excludesFile` separately (`git config --path --get core.excludesFile`, which runs no
  program) and passes it to `git ls-files` with `-c core.excludesFile=…`; the default
  `~/.config/git/ignore` applies as usual. Files that may contain secrets (the secret-file rule of
  `specs/tool-approvals.md`: `.env`, keys, credentials…) are never copied, ignored or not.
- The run result says what was not copied: files that may contain secrets, symbolic links, other
  special files, and files beyond the 500-file / 20 MiB limit ("Not copied into the shadow copy:
  …"), so a check that passes without them is not mistaken for a full check.
- These internal git commands never depend on the user's git configuration otherwise: they run
  without the global and system configuration (`GIT_CONFIG_GLOBAL` set to the null device,
  `GIT_CONFIG_NOSYSTEM=1`), with `core.hooksPath` pointed to an empty folder, and the diff is
  produced with `--no-ext-diff --no-textconv --no-color --no-relative --src-prefix=a/
  --dst-prefix=b/`, so a repository or user setting such as `diff.external`, `color.ui=always`,
  `diff.noprefix` or `diff.relative` cannot empty or corrupt the patch. A patch that git cannot
  apply fails the run ("error"), never passes it.
- The checks run **concurrently** in the shadow worktree, each in its own process group behind
  the parent-death watchdog, with the workbench environment and a 10-minute limit; output is
  captured (32 KiB per check, control sequences removed). When a check (or a pipeline stage) ends,
  anything it left running in its process group (a background server, a `sleep &`) is ended too.
- The run's result lists each check (passed, failed with exit code, timed out, cancelled), the
  number of changed files it covered and the head commit. Afterwards the worktree is removed
  (`git worktree remove --force`, then `git worktree prune`); a leftover folder is removed at the
  next run.
- **Startup ordering.** The existing Host finishes restoration of saved watchers before a
  `setShadowChecks` change can mutate configuration or acknowledge its watcher state.
  A late startup restoration must not stop a newly enabled watcher or clear the first
  acknowledged edit's debounce timer. Watcher and job permits remain with their current
  owners until actual closure; configuration acknowledgement is not job completion.
- **Background.** With "Check after changes" on (per workspace, saved), the Host watches the
  workspace folder (recursive `fs.watch`, ignoring `.git`, `node_modules` and the data root) and
  starts a check run 5 s after the last change; changes during a run start one more run after it.
  At most one run per workspace at a time; "Check now" starts one immediately. The setting is
  saved with the workspace folder, and when the Host starts again it resumes watching the folders
  whose setting is on (runs still need the folder to be trusted at that time).
- **Feedback to the agent.** "Send to the agent" (enabled when the side pane belongs to a task)
  sends the failed checks' names, exit codes and the last 40 lines of each output to that task as
  a steer message, through the same path as the editor's "Fix with agent". Nothing is sent
  automatically.
- Requires a trusted local folder like every run. Cancel ends the running checks' process groups
  and removes the worktree.

## Protocol

`IWorkspaceTaskService` (`workspace-tasks` channel):

| Call | Result |
| --- | --- |
| `onDynamicState(workspaceKey)` / `getState({ workspace })` | Snapshot: tasks, pipelines, the current pipeline run. |
| `discover({ workspace })` | Reads the task sources again. |
| `prepareTerminal({ workspace, taskId })` | `{ launchId, title }` for a terminal tab. |
| `savePipeline({ workspace, id?, name, stages })` / `deletePipeline({ workspace, id })` | Snapshot updated. |
| `runPipeline({ workspace, id })` / `cancelPipeline({ workspace, runId })` | `{ runId }` / stale ids ignored. |
| `setShadowChecks({ workspace, checks, auto })` | Saves the checks and the background setting. |
| `runShadowCheck({ workspace })` / `cancelShadowCheck({ workspace, runId })` | `{ runId }` / stale ids ignored. |

The snapshot also carries `shadow`: the saved checks, `auto`, and the latest shadow run.

`onDynamicState(workspaceKey)` returns its Event synchronously through the Host's
service and worktree-admission wrappers. An absolute local workspace key remains
subscription scope; it must not turn the event factory into an asynchronous
filesystem call. The subscription can observe state during a parking reservation,
but commands such as discovery still require ordinary-use admission. Unsubscribing
removes subsequent notifications without acquiring or releasing a job/watcher permit.

## Verification

`tests/workspace-tasks.test.ts` with real processes: discovery from package.json (package manager
detection), a Makefile and Cargo.toml; a pipeline of real `make` stages passing, stopping at a
failing stage with later stages skipped, and cancelled mid-stage (process group gone); trust and
remote refusals; terminal launches taken once and expiring.

`packages/services/test/worktreeParkingAdmissionRow1447.test.ts` also exercises the
actual task service through its admission wrapper and `ProxyChannel`: synchronous
event subscription, initial/update snapshots, disposal and unchanged command
refusal while an exclusive reservation is held.
