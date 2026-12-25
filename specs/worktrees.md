# Git worktree tasks

## Goal

A user can run a task in an isolated Git worktree of a project, review the result, and bring it back into the project's own checkout on request. Workflow agents can ask for the same isolation (`isolation: "worktree"`). Nothing is merged, removed, pruned or discarded without an explicit user action; the one exception is the opt-in **Archived worktree cleanup** below, which the user turns on and which removes a checkout only after a verified snapshot of its changes.

## Ownership

- The **Host** that owns the workspace (the window's local Host, or the remote Host for a remote workspace) owns worktree creation, listing, removal, apply and cleanup. It is implemented by `packages/services/src/git/worktreeService.ts` and exposed through `IGitService` (`listWorktrees`, `createWorktree`, `removeWorktree`, `applyWorktree`, `abortWorktreeApply`, `pruneWorktrees`, `removeOrphanedWorktree`, `readWorktreeInclude`).
- Main owns no worktree state. The agent runtime never runs `git` for isolation: it asks its Host over the existing stdio protocol (`interaction/requestWorkflowWorktree`).
- Git is invoked with an argument array (`spawn`, no shell) through the existing Git command provider. Every ref the user or an agent supplies is resolved with `git rev-parse --verify --end-of-options <ref>^{commit}` first, and only the resolved commit is passed on. Branch names are generated from a sanitized slug and validated with `git check-ref-format --branch`. All I/O is asynchronous.

## Layout and identity

- Managed worktrees live at `<worktreesRoot>/<repoHash>/<taskId>`, where `repoHash` is the first 16 hex characters of the SHA-256 of the real path of the repository's common Git directory (`git rev-parse --git-common-dir`), so every checkout of one repository shares a bucket. `worktreesRoot` is `<dataBaseDir>/.orvlet/worktrees` unless the user chose another **Worktrees folder** ("Worktree settings" below).
- `taskId` matches `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`; when absent the Host generates one.
- The branch is `<prefix><slug>`, where the prefix is the **Branch prefix** setting (default `orvlet/`); if that branch exists a short suffix is appended. The slug is lowercase ASCII letters, digits and single hyphens, at most 48 characters, derived from the title the user typed (fallback `task`).
- Metadata is always written to the **default** bucket, never inside the checkout and never into a user-chosen folder: `<dataBaseDir>/.orvlet/worktrees/<repoHash>/.meta/<taskId>.json` with `{ version, taskId, worktreePath, branch, baseRef, baseCommit, parentRepoRoot, parentWorkspacePath, parentProjectIdentity, createdAt, createdBy, carriedChanges?, continuedFrom? }` (`createdBy` is `user`, `workflow` or `attempt`; attempt worktrees belong to best-of-N attempt sets, `specs/attempts.md`; `continuedFrom` is described in "Continue a task in a new worktree").
- **Managed** means: the directory is directly inside the default bucket, or the default bucket holds metadata for its `taskId` whose `worktreePath` resolves to the same real path and whose parent directory is named `repoHash`. Changing the Worktrees folder therefore never makes existing worktrees unmanaged, and nothing is moved.
- A worktree task's workspace is the worktree directory: `workspacePath` is the worktree path and its identity follows the normal rule `workspaceIdentity?.trim() || workspacePath`. `parentProjectIdentity` (the parent's `workspaceIdentity?.trim() || workspacePath`) is recorded for grouping only. No session, draft, permission or task state is merged or shared because paths or parents match.

## Operations

- **Create.** `git worktree add -b <branch> -- <path> <baseCommit>`. The base is the request's `baseRef` when given; otherwise the **Start new worktrees from** setting decides (below), and every other kind of worktree (workflow, attempt, continuation, carry, recovery) starts at the parent checkout's `HEAD`. The result reports `baseSelection: { source: "request" | "head" | "remote-default", ref, message? }`. When **Fetch before creating** is on, the fetch described in "Worktree settings" runs first. If the command fails, no metadata is written and a partially created directory is left for Git to report; nothing is force-removed.
- **New worktree task dialog** (Git pane, worktree section and Git action menu). **Starting branch** lists the local branches (any branch, tag or commit may be typed). It is prefilled with the current branch when new worktrees start from HEAD and left empty (placeholder "Remote default branch") when they start from the remote default branch. **Bring uncommitted changes** (with the number of changed files) is available only when the starting branch is empty with the HEAD setting, `HEAD`, or the current branch; checked, the request is `baseRef: "HEAD"` with `carryUncommittedChanges: true` and the worktree starts from the checkout's exact state: its `HEAD` commit plus the staged, unstaged and untracked changes ("Carrying uncommitted changes" below). The new worktree is on a new branch at that commit, not on the current branch (Git does not allow one branch checked out twice). **Copy files listed in `.worktreeinclude`** is checked by default when the file has at least one entry. **Sparse checkout** appears when the setting has paths, checked by default; unchecking sends `sparseCheckoutDisabled: true`, and it is not used while bringing uncommitted changes. When carrying fails the worktree is kept, a warning names the failure and the worktree task is not opened.
- **`.worktreeinclude`.** Optional, user-authored file at the parent repository root. One repository-relative path or glob per line (`*`, `**`, `?`; `#` comments; blank lines ignored; no `..`, no absolute paths). Only files that Git **ignores** in the parent checkout (`git ls-files --others --ignored --exclude-standard`), are regular files, resolve inside the repository and are at most 5 MiB each (at most 200 files) are copied into the new worktree. Tracked files already come from Git. Left alone by rule and listed in `includeNotices` (they do not block readiness): untracked files Git does not ignore (bring them with **Bring uncommitted changes**), symbolic links, and files whose destination already exists in the worktree, which is never overwritten (a setup retry counts an identical earlier copy as copied). Failures (an unreadable include file, an invalid entry, an entry with no untracked match, a file over the limits, an unsafe destination, a copy error) are listed in `skippedIncludes` and block readiness as before. Copying happens only when the request carries `copyIncludedFiles: true` (the dialog's checkbox, on by default when the file has entries; the agent's `app_start_task`); workflow worktrees do not copy. The result lists copied, noticed and skipped entries.
- **List.** Parses `git worktree list --porcelain -z`. Each entry reports path, HEAD, branch, main/locked/prunable flags, whether Orvlet manages it, and, for managed entries, metadata and whether tracked changes, untracked paths, or ignored paths are present. The UI labels this state "Local files".
- **External worktrees (row 2051).** A worktree Git lists that Orvlet did not create is shown with the **External** badge, and **Detached HEAD** when it has no branch. **Open** attaches it as a project in place: Orvlet never moves, renames, resets or removes it (`remove` refuses unmanaged paths; no metadata is written for it) and its entry follows whatever branch the user checks out in it on the next listing. **Existing worktree…** in the Worktrees section lists only the external, non-current worktrees (branch or "(detached)", the **Detached HEAD** badge, path) and **Attach** opens the chosen one as a project in place.
- **Remove.** Only Orvlet-managed, non-main worktrees can be removed from Orvlet. Before removal, the Host checks tracked changes, untracked paths, and ignored paths with Git status. If any local entries remain, it refuses with `dirty`, the entry count, and up to five relative paths (including ignored paths), unless the request carries `discardChanges: true`, which the UI sends only after a separate confirmation naming the data that will be lost. Only then is `--force` passed, once. `git worktree prune` runs afterwards and the metadata file is removed. The branch is kept unless the user asked to delete it; only the branch recorded in the worktree's metadata can be deleted, deletion uses `git branch -d` (never `-D`), and a refusal is reported, not escalated.
- **Apply to local.** Brings the worktree branch into the parent checkout, as a merge (`git merge --no-ff --no-edit <branch>`), a cherry-pick of `parentHEAD..branch` in order, or a squash (below). Preconditions: the parent has no tracked changes and no operation in progress, the worktree has no uncommitted changes (the user commits them first), and there is at least one commit to apply; otherwise the result is `refused` or `nothing-to-apply` with a reason. On conflict the operation stops with `conflict` and the list of unmerged paths; Orvlet never resolves, continues or aborts on its own. The user resolves in their editor or calls **Abort apply**, which runs `git merge --abort` or `git cherry-pick --abort` for the operation Git reports as in progress.
- **Cleanup.** Only on explicit user action. `pruneWorktrees` runs `git worktree prune`, deletes metadata whose worktree is no longer registered, and reports **orphaned directories**: directories in the default bucket, or in the bucket of the current Worktrees folder, that Git does not list. An orphaned directory is deleted only by `removeOrphanedWorktree` with `confirm: true` for that exact path, and only when it is directly inside one of those two buckets. Storage cleanup (`specs/storage-cleanup.md`) may list orphaned directories of every bucket read-only (`listOrphansAcrossRepositories`: no prune, a bucket is inspected only when its metadata names a repository that still maps to it) and remove a directory the user selected in its preview through the same `removeOrphan` checks.

## Permanent worktrees

Row 1762 (extends row 41). A **permanent worktree** is a worktree the user makes to keep: a separate
project of its own that can host as many tasks as the user starts there, and that Orvlet never removes,
parks or offers for cleanup by itself.

- **Create.** The project row's menu (the `…` menu of a local project in the sidebar, also a worktree
  project's own row) has **New permanent worktree…**. It opens the New worktree task dialog in permanent
  mode: title "New permanent worktree", **Name** instead of Task name, the same starting branch,
  **Bring uncommitted changes**, `.worktreeinclude` and sparse checkout choices, and the button **Create
  permanent worktree**. The request is `createWorktree({ …, permanent: true })`; the Host records
  `permanent: true` in the worktree's metadata (only for `createdBy: "user"`; a workflow or attempt
  worktree ignores the flag). Remote projects do not offer it.
- **A project of its own.** The created folder opens as its own local project like any worktree
  project ("Worktree projects in the sidebar"; `requestOpenWorktreeTask`): its tasks are ordinary tasks of
  that workspace, so it hosts several, each with its own history; they are not tied to one task id.
  The sidebar's removal prompt for it begins "This is a permanent worktree: Orvlet never removes it on its
  own, so this is your decision."
- **Never automatic.** `evaluateWorktreeCleanup` keeps a permanent worktree whatever its state ("This is a
  permanent worktree. Remove it yourself when you no longer need it.", so it is not a candidate of
  **Offer to clean up worktrees**), `runRetention` never parks it (archived tasks, days and keep limit),
  and nothing else in Orvlet removes a registered managed worktree on its own. An explicit **Remove
  worktree…** (project menu or Git pane) works as for any worktree, including the dirty-worktree check and
  the extra confirmation before changes are discarded.
- **Storage.** A permanent worktree is registered with Git, so Storage cleanup's orphan list never contains it.

Verification: `packages/services/test/worktreePermanent.row1762.test.ts` (real repositories: metadata,
the managed listing from inside, cleanup and retention exclusions, explicit removal) and
`packages/ui/test/permanentWorktreeDialog.row1762.test.ts` (the dialog over the real Git service, the
project opening, the ordinary dialog unchanged, the sidebar model and removal prompt). The project-menu
entry itself is plain wiring (`WorkspaceSidebarItem.tsx`) and was not clicked in a real window here.

## Workspace providers

Row 3080. A project can choose a **workspace provider**: a declared pair of commands that creates and removes an
isolated folder for the project (for example a copy-on-write clone or Worktrunk). It is an alternative to a Git
worktree for projects where `git worktree` is not wanted or not possible, including a folder that is not a Git
repository (`specs/non-git-projects.md`).

- **Declaration.** Providers live in Settings → Git storage (`gitWorkflow.workspaceProviders`) on this Mac and are
  never synced to another Host. Each has an id (`^[a-z0-9][a-z0-9_-]{0,39}$`), a name, and `create` and `remove`
  commands. A command is a program (name or absolute path) and an argument array; `{source}` (the project folder),
  `{path}` (the new folder) and `{name}` are replaced inside arguments. Commands are never run through a shell, run
  with the project folder as working directory and a 120-second limit, and both must contain `{path}`. A stored
  entry that fails validation is dropped; the others are kept. The repository can never declare a provider: a
  cloned project file cannot make Orvlet run a command.
- **Choice.** `gitWorkflow.projectWorkspaceProviders` maps a project identity (`workspaceIdentity?.trim() ||
  workspacePath`) to a provider id. The Git pane (Worktrees section, or the empty state of a non-Git folder) has a
  provider chooser, **Declare provider…** and **New isolated workspace**.
- **Create** (`IGitService.createProviderWorkspace`, `packages/services/src/git/workspaceProviderService.ts`). The
  Host picks `<dataRoot>/workspace-providers/<sourceHash>/<id>` and writes metadata to `.meta/<id>.json` beside it,
  never inside the folder. After the command it applies the worktree **readiness** rules: the folder exists exactly
  at `{path}`, is a plain directory (not a link elsewhere) and is not empty; otherwise the record is `blocked` with
  the reason and no trust is inherited. A ready workspace inherits the parent project's folder trust through the
  same Host trust store as a worktree, and records a baseline of its contents: the Git status entries when the new
  folder is itself a checkout root, otherwise a size-and-time fingerprint of its files (bounded to 20,000 files).
- **Dirty check and removal** (`removeProviderWorkspace`). Only a workspace this Host created for this exact project
  can be removed. Changes since the baseline (Git status entries not in the baseline, or changed, added or deleted
  files) refuse removal with `dirty`, the count and up to five paths, unless `discardChanges: true`, which the UI
  sends only after a separate confirmation naming what will be lost. The remove command then runs, and the record
  is deleted only when the folder is gone; a failing command or a surviving folder keeps the record and says so.
- **A plain project.** The created folder opens like any worktree project (`requestOpenWorktreeTask`), with its own
  identity (its path); a non-Git folder keeps working with chat, files and terminal, and the Git pane still says
  which Git features are unavailable. Nothing is merged between the provider workspace and its source.

Verification: `packages/services/test/workspaceProvider.row3080.test.ts` (real folders and commands) and
`tests/fixtures/workspace-provider-real-app.row3080.mjs` (a real Electron run).

## Worktree settings

Settings → **Git** (`git`, Basics, after Terminal) holds the worktree preferences, stored in local settings as part of `gitWorkflow` (`packages/shared/src/git-workflow-settings.ts`, read field by field: an invalid field is dropped and its default applies, other settings are kept). The Host that creates a worktree reads them when it creates or cleans up; a remote Host reads its own settings.

| Setting | Key | Default | Rule |
| --- | --- | --- | --- |
| Branch prefix | `worktreeBranchPrefix` | `orvlet/` | 1–40 characters from `A–Z a–z 0–9 . _ / -`; no leading `/`, `-` or `.`; no `..`, `//`, `/.`; must not end in `.` or `.lock`. Every generated branch is still checked with `git check-ref-format --branch`. An unusable stored value falls back to the default. |
| Worktrees folder | `worktreeRootDirectory` | empty: `<dataBaseDir>/.orvlet/worktrees` | An absolute path. New worktrees go to `<folder>/<repoHash>/<taskId>`. The Host refuses (`invalid-request`) a folder inside the repository or its Git directory. Changing it affects new worktrees only; existing ones stay where they are and stay managed. |
| Start new worktrees from | `worktreeBaseRef` | `head` | `head` or `remote-default`. Applies only to a user-created task worktree whose request names no base and that is not a continuation, a carry or a recovery. `remote-default` resolves `refs/remotes/<remote>/HEAD` with `symbolic-ref` for the current branch's upstream remote, then `origin`, then the other remotes (no network: the remote HEAD is what the last clone or `git remote set-head` recorded). With none known the worktree starts at `HEAD` and `baseSelection.message` says so (the dialog shows it as a warning). |
| Sparse checkout paths | `worktreeSparsePaths` | empty | At most 50 repository-relative directories, each at most 300 characters, no `.`/`..`/empty segment, no leading `/` or `-`, no glob characters, not `.git`. An invalid stored list is dropped as a whole. See "Sparse checkout" below. |
| Fetch before creating | `fetchBeforeCreatingWorktree` | off | See below. Off by default because it is a network operation. |
| Fast worktree checkout (macOS APFS) | `fastWorktreeCheckout` | off | Opt-in macOS APFS copy-on-write worktree checkout cache (row 3296). Turning it off deletes the cache directory immediately. |
| Initialize submodules in new worktrees | `submoduleInitForNewWorktrees` (`mode`, `projects`); legacy `initSubmodulesForNewWorktrees` | `skip` | `recursive`, `top-level` or `skip`, with a per-project `inherit` or explicit mode. See below. Off by default because updating submodules can use the network. |
| Offer to clean up worktrees | `autoCleanupWorktrees` | off | See "Cleaning up old worktrees". |
| Unchanged worktrees count as old after | `autoCleanupAfterDays` | 7 | Integer 1–365 (days). |

**Fetch before creating.** When on, a user-created worktree (not a workflow or attempt worktree, and not a continuation, whose base is the task's own `HEAD`) first fetches one remote: the remote named by a `<remote>/<branch>` base when `<remote>` is a configured remote, otherwise the remote of the current branch's upstream. With neither, the fetch is skipped. It runs `git fetch --no-tags --quiet -- <remote>` with the user's own Git configuration and credentials, `GIT_TERMINAL_PROMPT=0` (never an interactive prompt) and a 60-second limit, once, without retry. A failed or timed-out fetch does not stop creation: the create result carries `fetch: { status: "fetched" | "skipped" | "failed", remote?, message }` and the UI shows a warning for `failed`. The base is resolved after the fetch, so an `origin/main` base uses the fetched commit.

**Initialize submodules in new worktrees** (row 3054). Settings → Git offers three modes: **Recursive** runs `git submodule update --init --recursive`, so each submodule's own submodules are initialized too; **Top level only** runs `git submodule update --init` and leaves nested submodules uninitialized; **Skip** runs no submodule command. It applies to a user-created task worktree (the same cases as "Start new worktrees from": not a workflow, attempt, continuation, carry or recovery worktree) whose checkout declares submodules in `.gitmodules`.

The global mode applies to every project. Each project may instead **inherit** it or choose `recursive`, `top-level` or `skip` for itself, keyed by the project identity `workspaceIdentity?.trim() || workspacePath`. `resolveSubmoduleInitMode` is the one resolution: a valid per-project choice wins, otherwise the global mode applies, and, when no new setting object is stored, the legacy boolean `initSubmodulesForNewWorktrees` keeps its meaning (`true` is `recursive`; `false` or absent is `skip`). Other `gitWorkflow` settings are unaffected.

Every URL declared in the worktree's top-level `.gitmodules` is checked first (`validateSubmoduleUrl`: an `ext::` URL refuses the step before any command runs; Git's own protocol rules are never relaxed). The update runs once, as a user action with the user's own Git configuration and credentials, with a 10-minute limit and no retry. A failure does not stop creation: the create result carries `submodules: { status: "initialized" | "failed", mode: "recursive" | "top-level", count, message }` (`count` is the number of submodules `.gitmodules` declares) and the worktree stays usable; the Submodules view can update each submodule later. With no `.gitmodules` entries the step does not run and the result has no `submodules` field. Because the step can fetch from the URLs the repository declares, it is off by default: Orvlet makes no hidden network request for a new worktree.

Executed: `pnpm exec tsx --test packages/services/test/gitWorktreeSettings.test.ts` (real temporary repositories with a nested submodule: Skip leaves both levels empty, Top level only checks out the declared submodule but not its nested one, Recursive checks out both; the legacy boolean and the per-project inherit/override choice resolve through the same function and the create path applies them).

**Sparse checkout.** When `worktreeSparsePaths` is not empty, a user-created task worktree (the same cases as "Start new worktrees from", and not when the request sets `sparseCheckoutDisabled`) is created with `git worktree add --no-checkout`, then `git sparse-checkout set --cone -- <paths>` and `git read-tree -mu HEAD` run in the worktree, so only those directories and the files at the repository root are checked out. Git stores the sparse patterns per worktree and turns on `extensions.worktreeConfig` in the repository's config (Git does this itself); the parent checkout stays full. Metadata records `sparsePaths`; the result reports `sparseCheckout: { status: "applied" | "skipped" | "failed", paths, message }`. `skipped` means the setting had paths but this worktree is full (carry, or the dialog's checkbox off). When `sparse-checkout set` or `read-tree` fails, the Host runs `git sparse-checkout disable` and `git read-tree -mu HEAD`, so the worktree is a full checkout, `status` is `failed` and the dialog shows a warning; the worktree is never left empty. Because `--no-checkout` is used, Git does not run the repository's `post-checkout` hook for a sparse worktree; environment setup still runs. Sparse checkouts mark files outside the cone `skip-worktree`, so **Park** (row 1447) refuses them like any skip-worktree index, and **Repair checkout** recreates a full checkout.

## Worktree branch names (row 3041)

Setting **Branch naming** (`gitWorkflow.worktreeBranchNaming`, Settings → Git) extends the static **Branch prefix**:

| Mode | Branch |
| --- | --- |
| `prefix` (default) | `<prefix><task-title-slug>`, as before. The model is never called. |
| `semantic` | The user's model chooses one name that starts with a semantic prefix (`feat/`, `fix/`, `docs/`, `refactor/`, `perf/`, `test/`, `build/`, `ci/`, `chore/`) and a short kebab-case summary of the task title. |
| `custom` | The model follows the user's instructions (up to 1,000 characters: issue IDs, namespaces, casing) to name the branch. |

Only a user-created task worktree uses a model-assisted mode (not a workflow, attempt, continuation, carry or recovery worktree). The model is the one that writes commit messages (the source-control writer role, else the chosen model). Generation never blocks creation and never guesses: it has a 20-second limit and no retry, the reply must be exactly one line of `A–Z a–z 0–9 . _ / -` (at most 80 characters, one wrapping pair of quotes or backticks tolerated, nothing else repaired), `git check-ref-format --branch` must accept it and no such local branch may exist. Any failure, timeout, invalid reply or taken name uses the `prefix` branch instead, and the create result carries `branchNaming: { mode, source: "generated" | "fallback", message? }` so the reason is visible. `prefix` mode adds no `branchNaming` field.

Executed: `pnpm exec tsx --test packages/services/test/gitWorktreeBranchNaming.row3041.test.ts` (real repositories, scripted model: generated name, instructions in the prompt, fallback on throw / invalid / multi-line / taken / timeout, no model call in prefix mode).

## Keep the default branch current (row 3040)

Setting **Pull the default branch automatically** (`gitWorkflow.autoPullDefaultBranch`, Settings → Git, off by default) and the project menu item **Pull default branch now** call `IGitService.autoPullDefaultBranch`. The Host fast-forwards the project's checkout from its configured upstream only when all of these hold; otherwise it skips, changes nothing and says why in one sentence:

- no task in the project is running (the sidebar passes `taskRunning`), and Work offline is off;
- the checkout is on a branch, and that branch is the default branch of its remote (`refs/remotes/<remote>/HEAD`; a branch with no upstream is judged against `origin`);
- the branch tracks that same default branch on the remote, nothing is uncommitted or untracked, no merge, rebase or cherry-pick is in progress, and there are no local commits (`git rev-list --count <remote>/<default>..HEAD` is 0).

The pull itself is the batch Git service's `git pull --ff-only --no-rebase --no-autostash` (one process, no force, no merge, no retry); a failure (for example a diverged remote) is reported as `failed` and nothing is retried. The automatic run happens once when a local, non-worktree project first appears in the sidebar of a window with the setting on; **Pull default branch now** runs the same check on demand. The result is shown as a toast for `updated`, `failed` and on-demand runs, and the latest message (including skips) appears on the project's hover card as **Default branch**.

Executed: `pnpm exec tsx --test packages/services/test/gitDefaultBranchPull.test.ts` (real repositories: fast-forward then current; skips for a task running, another branch, a dirty tree and a local commit, each leaving HEAD unchanged).

## Shared-checkout active-turn ref-switch admission (row 3291)

Switching branches (`IGitService.switchBranch`, `IGitService.createBranchAndSwitch`) in a shared repository checkout moves `HEAD` for every task using that checkout, including turns currently running. Before running a branch switch or creating and switching to a branch, the Host resolves the underlying checkout root via `realpath` and `git rev-parse --show-toplevel` (so a request issued from a nested subdirectory checks the same root) and inspects active Host tasks scoped by `workspaceIdentity?.trim() || workspacePath` (including archived tasks whose turn is still running and sibling workspaces rooted inside the same checkout, while never conflating two remote workspaces with distinct identities that share a filesystem path string).

- When one or more active tasks are running in that shared checkout, the Host refuses the ref switch without mutating `HEAD`, returning a failure naming the blocking task(s) and suggesting waiting or creating a worktree.
- An approved `app_create_branch` switch excludes only the caller, identified by its Host-bound task ID and exact workspace key. Another active task in the same checkout blocks both creation and switching. Creating a branch without switching leaves HEAD alone and remains available.
- The Host checks the destination of a direct GitHub pull request checkout before running GitHub CLI. A pull request opened as a separate task still goes into a fresh linked worktree. A user-approved shell command is outside the app's branch controls.
- Compare local roots after resolving aliases, even if the caller supplies its path as an explicit local identity. Remote workspaces retain their distinct keys.
- An independent linked worktree resolves to its own checkout root and switches freely even while the parent checkout (or another linked worktree) has an active task.
- All app-issued Git commands across every trust level pass `-c gc.auto=0` and `-c maintenance.auto=false` (`ALWAYS_CONFIG` in `packages/shared/src/node/hardened-git/policy.ts`) so background Git auto-maintenance never locks or stalls active checkouts.

## Continue a task in a new worktree

`/worktree [next step]` in a task's composer (a desktop app command next to `/fresh`, `/clone` and `/handoff`, `specs/session-continuation-commands.md`) continues the task on a new branch in a new worktree.

- **A new linked task, not a moved one.** The source task stays in its project, unchanged, with its history. A new task is started in the worktree project (the worktree directory, its own workspace identity), whose first message carries a summary of the source task. The link is recorded in the worktree's Host metadata as `continuedFrom: { sessionId, title, workspacePath, workspaceIdentity? }` and named in the first message; it is informational only and never merges state. Moving a session between workspaces would break owner/lease routing and the rule that a session belongs to its workspace, so it is not offered.
- **Availability.** Only in an existing task of a **local** project that is a Git repository (a remote workspace is refused with "Continuing in a new worktree is available for local projects only."), not in temporary chats, not while the task has active work ("Wait for this task to finish or stop it before /worktree."), not with attachments, and only when the task has something to summarize.
- **Dialog.** Choosing the command opens **Continue in a new worktree** with: **Branch name** (the slug source, prefilled from the task title; the prefix setting applies), **Bring uncommitted changes** with the number of changed files (checked when there are any; unchecked means the worktree starts clean at `HEAD`), and **Next step** (prefilled from the command's argument). **Continue** runs the steps below; nothing happens before it.
- **Order.** (1) The source task is summarized with its own model exactly as for `/fresh` (same digest, limits, query source and data framing). A failed or empty summary creates nothing. (2) The Host creates the worktree from the source checkout's `HEAD` (`createWorktree` with `carryUncommittedChanges` and `continuedFrom`; `createdBy: "user"`, so folder trust is inherited and environment setup starts as for any user worktree). (3) The worktree project opens and a new task starts there through the suggested-task start path with the first message below. It is sent only when a next step was given; otherwise it is left in the composer.
- **Squash.** `mode: "squash"` runs `git merge --squash <branch>` and commits the staged result as
  one new commit on the current branch with the user's message, or, when it is empty, "Squash
  worktree branch '<branch>'" followed by the subjects of `parentHEAD..branch` (at most 50). The
  message is written to a file in the Git directory and passed with `commit -F`; hooks run as for a
  commit the user makes. When the squash changes nothing the result is `nothing-to-apply` and the
  index is left clean. On conflicts nothing is committed, the result is `conflict` with the unmerged
  paths, and **Abort apply** runs `git reset --merge` (a squash records no `MERGE_HEAD`; `SQUASH_MSG`
  with unmerged paths marks it).
- **Squash and remove.** With `removeAfterApply: true` (the apply dialog's "Remove the worktree and
  its branch afterwards", for a throwaway exploration) and a successful squash commit, the branch
  tip is saved as `refs/orvlet/backups/squashed-<branch>-<UTC time>` (the format of every backup ref), the worktree is removed with the
  normal removal (clean worktree required, environment cleanup), and the branch is deleted with
  `git branch -D` only when Orvlet created it (its metadata, or the Orvlet branch prefix); otherwise
  it is kept and the result says so. `cleanup` in the result reports each step. Nothing happens to
  the worktree when the squash did not commit.
- **Carrying uncommitted changes** happens on the Host and never modifies the source checkout: `git stash create` records the staged and unstaged tracked changes as a commit object without touching the working tree, the index or the stash list; in the new worktree `git stash apply --index <commit>` restores them with the same staged state. Untracked, non-ignored files (`git ls-files --others --exclude-standard`) are copied as regular files only (no symlinks), at most 5 MiB each and 500 files; skipped files are listed. The source must have no merge, rebase or cherry-pick in progress and no conflicted files, and the base must be `HEAD`; otherwise the request is refused before anything is created. When the apply fails in the new worktree, the worktree is kept, the result reports `carriedChanges: { status: "failed", message }` and the source still has its changes; the UI then does not start the task and says so.
- **First message.**

```text
Continuing from the task "<title>" in a new worktree on branch <branch> (from <parent project>, uncommitted changes <brought over | not brought over>). Summary of that task:

<summary>

<next step, when given>
```

## Cleaning up old worktrees

Opt-in (**Offer to clean up worktrees**, off by default). When the setting is on,
the Git pane lists cleanup candidates and shows **Review…**. Both entry points
open with nothing selected and **Remove selected** disabled. Review shows the
branch, reason, age and size. Check individual rows to confirm a selection.
Closing a review clears the selection. A change of project or workspace identity
invalidates it. Automatic cleanup has its own separate opt-in policy below.

- Keep the reviewed set fixed while the dialog is open. The Host compares the
  exact path, branch, head and creation time with each confirmed item. No selection
  can move to another checkout through a symbolic link. Recheck the directory,
  Git ownership, local files and known live activity after environment cleanup
  and before removal. A failed activity check keeps the checkout. Leave branches
  and unrelated Git registrations intact. Older callers without a review snapshot
  still have to supply an exact checkout path and pass the removal checks.
  Automatic cleanup also retains the identity from the policy decision and
  skips a checkout that was opened again during the pass.
- The acceptance fixture uses disposable checkouts. Compare the ignored-file
  inventory before and after review, including a link outside the checkout.
  Verify Cancel, changed and unselected checkouts, retained branches, and removal
  of only a specifically selected unchanged checkout. The earlier 233.6 GB
  across 61 worktrees is a historical observation, never current authorization.

- **Candidates** (`listWorktreeCleanupCandidates({ workspacePath, olderThanDays, excludePaths })`): Orvlet-managed, not the main checkout, not the checkout the request comes from, not locked, directory present, no operation in progress, **no uncommitted, untracked, or ignored paths**, not in `excludePaths` (the UI passes worktrees with a live task known to this window: running in this window, or running, warming up, waiting for the user, or holding a submitted first input in a live sessions index), and one of:
  - **merged**: the worktree's `HEAD` has commits beyond its recorded `baseCommit` and `HEAD` is already contained in the parent checkout's `HEAD`, another local branch, or a remote-tracking branch of another name (branches recorded for other managed worktrees do not count, and neither does a remote-tracking copy of the worktree's own branch);
  - **unchanged**: `HEAD` equals `baseCommit`, the base is contained in one of those refs, and the worktree is older than `autoCleanupAfterDays`.
  Anything else is listed as **kept** with the reason (unmerged commits, uncommitted changes, locked, current, running task, too recent), so the user can see why.
- **Removal** (`cleanupWorktrees({ workspacePath, worktreePaths, olderThanDays, excludePaths })`) re-evaluates every selected path with the same rules at removal time and removes only paths that are still candidates, one at a time through the normal **Remove** path: no `discardChanges`, no `--force`, the environment cleanup script runs first, and the **branch is always kept**. A path that is no longer a candidate (for example it became dirty or got a new commit after the list was shown) is skipped with its reason. The result lists removed, skipped and failed paths; the sidebar entries of removed worktrees close as for **Remove**.
- Unmerged work is therefore never removed: a worktree with commits that no other ref contains, with uncommitted, untracked, or ignored paths, or with a live task known to this window is never a candidate, and even a confirmed candidate is re-checked. The exclusion is what this window knows (its own runtime state and the sessions indexes it subscribes to); a task running only in another window's Host is not visible to it, which is one more reason removal always goes through the confirmed list.

## Automatic worktree cleanup

Row 3053. Opt-in (Settings → Git → **Automatic worktree cleanup**, `gitWorkflow.automaticWorktreeCleanup`, off by
default). Unlike the confirmed list above, the **Local Host** runs it by itself: 45 seconds after start, whenever
`gitWorkflow` changes, and every hour (`worktreeAutoCleanup.ts`; overlapping triggers share one run). **Preview**
(a dry run, removes nothing) and **Run now** in the same section run it on request. It applies to Orvlet-managed task
worktrees (`createdBy: "user"`, not permanent) of local projects; workflow and attempt worktrees are never touched.

**Safe first, then a criterion.** A worktree is removed only when it is *safe* **and** meets an enabled criterion.
Safe is the confirmed list's evaluation (`evaluateWorktreeCleanup`) with these changes:
- clean: no uncommitted change to a tracked file, ever; untracked and ignored files protect it according to the
  **Local files that keep a worktree** choice: `all` (default), `untracked` (ignored build output may go with the
  checkout) or `none`. A removal with a class that may go uses `discardLocalFilesOnly`, which still refuses when any
  tracked file changed since the check;
- its commits are on another branch, or it has none of its own (`HEAD` equals its base), or a **pull request merged
  into the default branch has exactly its `HEAD` as head** (`findMergedPullRequestForBranch`, `gh pr list --state merged`
  or the REST API). A squash or rebase merge counts only through that proof, and only while `HEAD` still equals the
  proven head: the removal re-check (`cleanup` with `verifiedMerged`) keeps it if it moved;
- no live task (a worktree in which a turn is running (the Host's task-index turn transitions, the same source as the quit guard) or whose runtime holds a waiting or paused session is kept; a loaded runtime alone is not a live task, because the runtime process outlives its finished and archived tasks and its own session status reads idle while a turn is held; if the sessions cannot be read the worktree is kept), not locked, not the checkout in use, no
  merge/rebase in progress, and **not shared**: a worktree another managed worktree was continued from is kept.
  Claims are global: every managed worktree on this Host whose folder exists counts, in any project and of any kind
  (permanent, workflow and attempt worktrees are never removed here, but they still claim their source), because
  `/worktree` inside S records S as the child's parent project, so the child is never in the project that owns S. A
  claim is `continuedFrom.workspacePath`, compared by real path, and covers the worktree that contains that path. It
  only keeps a worktree. A `continuedFrom.workspaceIdentity` is not compared, because metadata has no worktree identity
  to compare it with; a path that matches by chance over-keeps and never merges state. A worktree is kept for the run
  in which its last child is removed and can go on a later run. Claims are read again right before each removal.

The hourly timer may be shortened for a test run with `ORVLET_WORKTREE_CLEANUP_INTERVAL_MS` (at least 5000 ms); unset, it is one hour.

Criteria (any one is enough; `criteria` in the policy): **Inactive for some days** (`inactiveDays`, 1-365, from the
later of last opened and created); **All its threads are settled** (the worktree has threads and every one is
archived; the sidebar's Settled shelf lives in the window, so the Host reads archived tasks); **Its pull request was
merged**; **No commits beyond the default branch** (`git rev-list --count <default>..HEAD` is 0). A safe worktree that
meets none is kept and the report says which criteria it missed.

**Per project.** Each project **inherits** the global policy, is **Off**, or is **Custom** with its own criteria, days
and local-files class. A custom policy applies even when the global switch is off; Off never cleans that project.

A worktree belongs to exactly one project: the `parentProjectIdentity` in its metadata. Runs are grouped by that
identity and `parentWorkspacePath`, and each group looks only at its own worktrees. Git lists every worktree of the
repository, so a group discards the rest of the listing: a project's policy, pull request lookups, removals and report
never reach a worktree of another project, including a nested project made by `/worktree`, or one with the same path and
a different identity. A workflow or attempt worktree in the project is reported as kept, never removed.

**Delete with the thread.** Deleting a thread whose workspace is a managed worktree that no other thread uses offers
**Also remove its worktree (branch …) if nothing unsaved is in it** (`getThreadWorktree`). It runs the same re-checked
cleanup; a worktree that is not safe is kept and a toast says why.

**Report.** Every run stores a report (`<data root>/worktree-cleanup/v1/reports.json`, the last 20): each removal (path,
branch, criteria met, size, why it was safe), each kept worktree with its reason, each failure with its message, the
trigger and whether it was a dry run. Settings shows the latest. Branches are always kept. Failures are not retried
before the next trigger. Managed permanent and workflow-only projects still produce keep reports when their policy
is enabled. A listed worktree without readable owning metadata is never admitted for removal. Its keep reason is
retained once in the checking project's report as an observed Git-listing outcome; reporting it does not adopt it into
that project or confer deletion authority. If an ownership-snapshot mismatch instead yields an unattributed candidate,
report it as kept because ownership could not be established; do not perform a forge lookup or removal for it.

**Failure isolation.** A project that cannot be checked (for example its parent folder is gone) reports each of its
worktrees as failed and removes nothing; the other projects run and the report is stored. Each removal is its own
re-checked `cleanup` call, so one that throws is reported as failed and the rest continue.

**Live-owner recheck.** Immediately before each removal, refresh that worktree's live-task ownership and pass the
current exclusions to the existing rechecked cleanup owner. Query both the persisted workspace spelling and Git's
canonical path, since the live runtime may be keyed by a symlink or historical path spelling. Either live spelling
keeps the worktree. A task that became active during a pull request lookup
keeps its worktree. If current ownership cannot be established, keep it with an explicit reason.

**Known limits.** Nothing locks a worktree between the last check and `git worktree remove`. A `/worktree` child created
in that window, or one still being created whose folder does not exist yet, is not seen. Source checks do not establish
atomic exclusion of a task or continuation created after the final owner check.

Verification: `packages/services/test/worktreeAutoCleanup.row3053.test.ts` (real repositories) and
`tests/fixtures/worktree-auto-cleanup-real-app.row3053.mjs` (Electron).

## Archived worktree cleanup

Opt-in (Settings → Git → Worktrees → **Clean up worktrees of archived tasks**, `gitWorkflow.cleanUpArchivedWorktrees`,
off by default; **Clean up after** `archivedWorktreeDays`, 1–365, default 30; **Keep at most**
`worktreeKeepLimit`, 1–200 task worktrees per repository, empty = no limit and independent of the
switch). Applies only to Orvlet-managed task worktrees (`createdBy: "user"`) of local projects on the
Host that owns them; workflow and attempt worktrees are never cleaned up by it.

- **Bookkeeping** (metadata `retention`, in the default bucket like all metadata): the task service of
  the Local Host records `archivedAt` when the user archives a task whose workspace is the worktree
  and clears it on unarchive (not for cascade archives); the task's view records `lastOpenedAt` each
  time the task opens (`IGitService.noteWorktreeUse`). Remote identities never record anything.
- **When.** The Local Host checks a few minutes after it starts and every six hours. A worktree is a
  candidate when `archivedAt` is set, every task of the worktree is archived (task index), and at
  least `archivedWorktreeDays` days passed since the later of archive and last open; or, with a
  limit, when its repository has more task worktrees on disk than the limit and it is among the
  least recently used (`max(lastOpenedAt, archivedAt, createdAt)`).
- **How.** Each candidate goes through **Park** (row 1447, "Explicit Park and original-checkout
  restore") with the same admission, activity and external-use checks: a verified snapshot of its
  staged, unstaged and untracked changes, bytes and modes, and the pinned recovery ref first; only
  then is the checkout removed. The branch, task metadata, transcript and snapshot are kept. Any
  refusal — a running task, open terminal or environment job, ignored or linked files, files over
  the limits, a failed probe — keeps that worktree as it is and is logged; nothing is retried before
  the next check and nothing is force-removed. Metadata records `parkedAt` and `parkReason`
  (`archived` or `keep-limit`).
- **Restore.** Opening a task whose worktree was cleaned up shows "This worktree was cleaned up …
  Its changes were saved; restoring brings the checkout back on <branch> with them." with **Restore
  worktree** (`getParkedWorktree` finds the snapshot through the parking pointer next to the path;
  `restoreParkedWorktree` restores the original path, branch and task identity and verifies the
  content before setup). **Unarchive** of such a task restores it the same way on its Host, so the
  task comes back with its changes. A restore that is refused (path occupied, branch moved) keeps
  the snapshot and says why.

Verification: `packages/services/test/worktreeArchivedCleanup.rows1743-1760.test.ts` (real
repositories): an archived task's worktree with staged, unstaged and untracked changes is kept
before the day limit, parked after it (folder gone, branch kept), found by `getParkedWorktree` and
restored with every change; a worktree opened recently or with an unarchived task is kept; the keep
limit parks the least recently used; a worktree with ignored files is kept with Park's refusal.

## Update from base

A task's branch (a worktree task, or any branch the checkout is on) falls behind its base while the
task runs. **Update from base** in the Git pane brings the base's new commits into the branch. It
never pushes.

- **Ownership.** The Host that owns the workspace runs it (`packages/services/src/git/baseSync.ts`,
  exposed through `IGitService.getBaseSyncState`, `syncWithBase`, `abortBaseSync`), with the same
  Git command provider as other Git operations (argument arrays, no shell) and
  `GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true`, `GIT_SEQUENCE_EDITOR=true`, so nothing waits for a
  prompt or an editor. It acts on the workspace's own checkout: for a worktree task, the worktree
  and its branch. The Git status cache is invalidated after every sync or abort.
- **Base.** The pane proposes a base (`getBaseSyncState`): the remote default branch
  (`refs/remotes/<remote>/HEAD`) of the current branch's remote, then `origin`, then other remotes;
  then `<remote>/main|master|trunk|develop`; then local `main|master|trunk|develop` other than the
  current branch. The user can type any other ref; the field lists the candidates. A ref that is
  empty, longer than 255 characters, starts with `-` or contains control characters is refused, and
  the base is resolved to a commit with `rev-parse --verify --end-of-options <ref>^{commit}`.
- **Fetch.** When "Fetch the base from its remote first" is on (the default) and the base is a
  remote-tracking branch (`origin/main`, resolved through `rev-parse --symbolic-full-name` and the
  configured remotes), the Host runs
  `git fetch --no-tags --end-of-options <remote> +refs/heads/<branch>:refs/remotes/<remote>/<branch>`
  first. A failed fetch refuses with "Could not fetch <branch> from <remote>. Nothing was changed."
  and Git's message; the user can turn fetching off to use the local copy. A local base is not
  fetched. This is the only network access, and only on the user's click.
- **Preconditions** (otherwise `refused` with a plain message and nothing changes): a repository;
  no merge, rebase or cherry-pick in progress (checked first, because a rebase detaches HEAD); HEAD
  on a branch; no uncommitted changes to tracked files ("Commit or stash them before updating from
  the base."); a base other than the current branch. When the branch already has every commit of
  the base the result is `up-to-date`.
- **Merge** runs `git merge --no-edit -m "Merge <base> into <branch>" <baseCommit>` (a fast-forward
  when possible). **Rebase** runs `git rebase --no-autostash <baseCommit>`. The result is `updated`
  with the number of incoming commits.
- **Conflicts.** When Git stops, the result is `conflict` with the operation and the unmerged
  paths; Orvlet never resolves, continues or aborts on its own. The pane then shows "A merge|rebase
  is in progress with conflicts in N files", the files, **Show conflicted files** (switches the
  pane to Changes, where they are listed as conflicted; a dedicated conflict view may replace this
  link) and **Abort merge|rebase**, which runs `git merge --abort` or `git rebase --abort`. The same
  state is shown when the pane opens later during the operation.
- **Not while a task runs.** The button is disabled while any task of the project (identity
  `workspaceIdentity?.trim() || workspacePath`) is running or starting, read from the sessions
  indexes the window already follows ("A task in this project is running. Update from base when it
  has finished."), so the agent's edits and the merge never interleave.
- **Never pushes.** No push, no tag fetch, no change to any remote branch. Pushing stays the
  explicit Push action.

## Folder trust

A worktree is a new folder, so it has its own folder trust entry (`specs/tool-approvals.md`, "Folder trust"), keyed by its path. When the Host creates a worktree (user or workflow) from a **local** parent project whose folder is explicitly `trusted`, it records the worktree path as `trusted` with source `worktree` in the same `folder-trust.json`, before environment setup starts and before the create call returns, so the worktree project opens without a trust prompt. Nothing is copied when the parent has a `workspaceIdentity` (a remote identity is never turned into a path key), when the parent is untrusted or undecided, or when the worktree path already has a decision. The create result reports `folderTrust: { status: "inherited" | "not-inherited" }`, or `{ status: "error", message }` when the file could not be read or written; the worktree is still created and the UI shows a warning that the worktree will be prompted for. Removing a worktree does not remove its trust entry; Settings → Hooks can change it like any other folder.

## Project environment setup and cleanup

The worktree service receives the Local Host's `ProjectEnvironmentWorktreeHooks` (`specs/project-environments.md`) when the Host is assembled (`packages/services/src/node.ts` creates the environment service first and passes it to `createGitWorktreeService`). Because this happens on the Host, it applies to every UI path that creates or removes a worktree.

- **Setup on create.** After `git worktree add`, the metadata write and the optional `.worktreeinclude` copy succeed, a worktree created by the user (`createdBy: "user"`) asks the hooks for `runWorktreeSetup({ project: parent, worktreePath })`. Creation does not wait for the script to finish: the Host starts it and returns. The create result carries `environmentSetup`: the hook's result (`started` with the run snapshot, `not-configured`, `untrusted` with the trust state, `invalid` with the issues) or `{ status: "error", message }` when the hook threw. Nothing runs unless the parent project's environment file is enabled (`trusted`). Workflow and attempt worktrees (`createdBy: "workflow"` or `"attempt"`) do not run setup, because the agent starts working in the directory immediately.
- **Cleanup on remove.** After the dirty check passes (or the user confirmed discarding), and before `git worktree remove`, the Host calls `runWorktreeCleanup` for the parent project recorded in the metadata and, when it started, waits for it with `waitForRun(runId, 120 s)`. A cleanup that fails, is cancelled or whose hook throws is reported in `environmentCleanup` (`{ status, message, runId? }`) and the removal continues; nothing is escalated or retried. A cleanup that is still running after 120 s is not interrupted: the removal is refused (`refused`, with `environmentCleanup.status = "running"`) so no directory is deleted under a running process; removing again waits for the same run. A prunable entry (directory already gone) runs no cleanup.
- **UI feedback.** After creation the UI shows a toast: "Running setup for `<branch>`…" with **Show output**, which opens a dialog with the run's live output (the run belongs to the parent project, so it is also listed in the parent's environment panel). When the run finishes a second toast says it finished or failed (failure is a warning with **Show output**). `untrusted` shows "Setup was skipped because this project's environment is not enabled", `invalid` names the first issue, `not-configured` shows nothing. Cleanup failures are shown as a warning after removal.

## Durable readiness before submitted input (row1443)

The owning Host worktree service persists a compact `readiness` journal in existing metadata, outside the checkout. New user worktrees journal creation, required seed copying, setup, Ready, failure and interruption. The journal stores a generation, Host owner, bounded failure code, optional setup content hash/run id and last verified checkout head/dirty state; it never persists raw setup output, commands, credentials or first-input text. Workflow/attempt and legacy metadata without this journal keep their existing setup exclusions.

Creation returns after starting setup, so the checkout and task UI stay visible. A submitted ordinary input reaches the existing runtime CommandInbox/session_input admission before readiness is read through a validated, workspace-bound stdio request. If readiness is not Ready, the runtime app places that same input id, attachments and full intent in its existing durable queue. It does not call model readiness or start a turn. Execution-specific model contexts that the existing durable queue cannot preserve are refused before deferral, with an instruction to submit again after setup; their provider/model is never silently replaced by the session model. Unsent drafts never enqueue or start setup. No Host or renderer keeps another accepted-input queue.

The held task is listed like any other task. Because no turn has started, its session phase is
still `draft`, which normally means an unsent, memory-only draft that never enters the task index.
The sessions-index summary of a draft whose durable queue holds submitted input therefore carries
`hasQueuedInput: true` (no text or count), and the owning Host's task-index syncer treats such a
summary as a visible task: it writes the task row and broadcasts the task-list change, so the task
appears under its worktree project at once and stays reachable after a restart. An unsent draft
still never appears.

Setup success wakes the existing queue promotion path. Its reservation and foreground lease still control admission; promotion checks readiness again before model readiness/Core input. Concurrent success callbacks cannot create a second input or bypass the original source command id. A user's paused auto-drain, edited input or discarded queue item remains authoritative. Failure, cancellation, changed trust or interrupted Host setup leaves the submitted item held; the normal queue Edit/Remove/Send controls remain available. Cold recovery retains queue state; uncertain started provider execution is not retried automatically.
The runtime otherwise discards admitted inputs when it resumes a session ("restart without
queue"). Never-promoted queue inputs are the exceptions (`restorableQueuedInput` in
`@orvlet/core`): no model has seen them, so a resumed runtime queues them again under their
original ids instead of discarding them — ordinary queued inputs under
`specs/session-auto-reconnect.md` (rows 2555 and 3134), and a held input, admitted with
`holdReason: "worktreeSetup"` stored in its durable record, under this section. Promotion of a held
input still rechecks readiness, so it waits for setup as before. Attachment references are part of
the durable record and are restored with the input; an input whose attachment list cannot be
reproduced exactly keeps the existing restart rule (discarded, with the "confirm before resending"
notice) rather than being restored without them. A full application restart also holds the restored
queue, so after one, a setup-held input waits for both Ready and Resume.

The task shows the durable phase and bounded explanation through the Git service. **Retry setup** requires the generation the user saw, the current owning Host and the exact current enabled environment content. It never enables changed configuration automatically. The environment service continues to own and cancel setup processes and transient output. Run completion writes only if the journal still has the same owner/generation/run id. An unavailable run after Host recovery, including a setup journal without a run id, becomes Interrupted under a new generation and requires an explicit retry; stale completions cannot overwrite a retry. Missing/invalid/untrusted configured setup blocks readiness. A project with no setup is Ready. Requested `.worktreeinclude` omissions/failures, including an existing unreadable include file, block Ready visibly; retry rechecks/copies required entries rather than silently accepting missing configuration. Carry failures likewise block setup/admission.

**Repair checkout** is a separate explicit action for a missing directory. A relaunched window restores a worktree whose folder is gone as an unavailable local directory, which makes that workspace read-only; the readiness banner still offers Repair checkout there (it is the only mutation it keeps), and a successful repair marks the workspace tab available again so its composer returns. The Host must find the original managed metadata and parent repository, match the requested generation, retain the exact workspace path/task id/branch, verify that the branch still points at the last verified head and is not checked out elsewhere, and refuse any occupied destination. Known carried or last-observed dirty work is not repairable through this action. The user confirms that repair restores committed files only and cannot recover any unobserved uncommitted data lost with the directory. Repair never selects another base/branch, deletes an existing directory, resets a branch or merges task identities. It starts a new generation and rechecks seed copy and current setup trust. Local metadata is never looked up for a nonempty remote workspace identity merely because its filesystem path matches.

Ownership decision: `worktreeService` owns the readiness journal; `IEnvironmentService` owns setup execution; the runtime's existing CommandInbox/session_input and queue own submitted input. UI reads readiness and invokes existing service/queue commands through hooks. The new stdio result is runtime-validated. The Host process manager sets the internal spawn marker `ORVLET_HOST_WORKTREE_READINESS=1` only when its readiness callback is installed; its explicit `0` overrides inherited values otherwise. This advertises the stdio capability, not an account or entitlement. Without the marker, standalone CLI behavior stays unchanged. With it, timeout, malformed response or a replaced session owner holds submitted input instead of starting a turn. No user settings or provider configuration enable or bypass the gate. Main acquires no task state. These changes add no model, network retry, remote identity migration or historical readiness assertion.

`packages/ui/test/worktreeReadinessRow1443.test.tsx` covers Repair in a read-only, folder-missing workspace and the tab becoming available. Listing and restart are covered by `packages/services/test/taskIndexHeldInputRow1443.test.ts`
(the syncer indexes a held draft at once, never an unsent draft),
`apps/orvlet-cli/packages/core/test/held-input-restore.row1443.test.ts` (which admitted inputs a
resumed runtime restores), `apps/orvlet-cli/packages/bootstrap/test/v4-worktree-readiness-restart.row1443.test.ts`
(two agent processes on one home: the held input survives the restart and is sent once after
setup) and the source-desktop run `tests/fixtures/worktree-readiness-real-app.row1443.mjs`.

Focused acceptance uses real temporary Git worktrees and the actual environment runner: slow trusted setup cannot start model/Core input; success admits the original input once; failure/restart preserves phase and queue input; changed trust and stale generations refuse retry; seed omissions visibly block; draft/discard do not submit; same-branch repair succeeds only under its checks. Native/model, packaged/offline and remote acceptance are separate and must be reported as unrun when not executed.

## Worktree projects in the sidebar

- A worktree opened as a project is still its own project (its own identity and task list). The sidebar asks its Host with `listWorktrees({ workspacePath, includeDirtyState: false })` only for local project tabs whose path has the managed layout (`…/<16 hex>/<taskId>`, in the default or a chosen Worktrees folder), and treats the tab as a worktree project only when the Host reports the current entry as managed with metadata. The path shape is a prefilter, never an identity.
- It is named `<parent display name> · <branch>`, for example `Orvlet · orvlet/demo-feature`, where the parent display name is the parent project's sidebar label when that project is open and otherwise the last segment of `parentWorkspacePath`. It uses a branch icon. The composer's workspace chip and workspace menu use the same name (`resolveWorktreeProjectLabel`), never the task-id folder name.
- Hovering the worktree's sidebar row, the workspace selector in the header, the branch badge or the header worktree segment names the real checkout path (the worktree folder), not only the branch or display name. The same path is a row in the project hover card.
- In the Folders view a worktree project is listed directly below its parent project and indented, when the parent project is open in the same window and its key (`workspaceIdentity?.trim() || workspacePath`) equals `parentProjectIdentity`. Otherwise it stays at its own position, unindented. Nothing is merged because paths match; a remote project never adopts a local worktree.
- A worktree project's menu has **Apply to local checkout…** and **Remove worktree…**. The Git pane's worktree list, opened inside a worktree project, offers Apply and Remove for that worktree too. Both act on the parent checkout (`workspacePath = metadata.parentWorkspacePath`).
- **Removing a worktree** (from the parent's Git pane, the worktree's Git pane or the worktree project's menu) asks for confirmation that says: the checkout folder is deleted, the branch is kept, a cleanup script runs first when the environment is enabled, and the worktree's tasks are not deleted: their history stays in Orvlet's local task index and session files, but they are no longer listed because the project leaves the sidebar. When the removal succeeds, the worktree's sidebar entry is removed with the same steps as **Remove from sidebar** (close the tab, release the prepared runtime, invalidate cached task lists). A running task in the worktree is named in the confirmation. A failed or refused removal leaves the entry in place.

## Settled shelf

Row 2033. A worktree workspace moves to a per-project **Settled** shelf in the sidebar when its pull request merges or closes, or after a number of idle days. The move deletes nothing: the checkout, branch, tasks and open project all remain, and the row is still selectable. The rule and the facts are pure (`packages/shared/src/workspace-settle.ts`); the facts live in the renderer's `workspaceSettleStore` (browser local storage key `orvlet-workspace-settle`, keyed by `workspaceIdentity?.trim() || workspacePath`, at most 300 records, malformed records dropped). Clean-room from the behaviour described by JetBrains ThinkRail; no upstream code.

- **Rule** (`decideSettle`). A workspace with a running turn is live. An explicit **Settle** shelves it (reason "Settled"); **Keep active** keeps it live. A **permanent** worktree is never shelved by a rule, only by an explicit Settle. Otherwise a merged or closed pull request with no newer activity shelves it ("PR merged" / "PR closed"; a merged or closed fact without its end time settles nothing), then idleness longer than the setting ("Idle"). The default workspace (a project's own checkout) and a worktree whose parent project is not open are never shelved.
- **Activity** is an agent turn (a task of the workspace running, from the sessions indexes), terminal input (the user's own typing in a terminal of the workspace, both terminal input paths) or a move of the worktree's HEAD (the Host's `listWorktrees` HEAD, read every 30 seconds; the first sight only seeds). Stamps are coalesced to one per minute, except a stamp that clears an explicit choice or newer work on a workspace its pull request shelved. **Real work clears an explicit Settle or Keep active.** A workspace first seen without a stamp is backfilled from its newest task's last activity, else now.
- **Pull request.** The watches of the workspace's tasks (`usePullRequestWatchStore`, workspace key rule) give the fact: the newest merged or closed one with its pause time, else open when any watch exists. No watch never clears a stored ended fact. The fact reaches the Host's watch store only through the existing watch features; a pull request that no task of the workspace watches is not noticed.
- **Setting.** Settings → Git → **Settle idle workspaces after**: 1, 3, 7 (default), 14 days or Never (`gitWorkflow.workspaceSettleIdleDays`, stored 1/3/7/14, 0 = Never; an invalid value reads as the default).
- **Sidebar.** Under each project with settled worktrees, after its last live worktree row, a **Settled** header with the count; it expands to the settled rows, each with a reason chip, and collapses without closing anything (`settledShelfLayout.ts`, `SettledShelfHeader.tsx`). A worktree row's menu has **Settle** (live) or **Keep active** (settled). The shelf is re-derived on a 30 second clock so a workspace that crosses the idle limit moves by itself. The first time a workspace moves by itself, a notice says why, that nothing was deleted and how to undo it; it is shown once per profile.
- **Limits.** Facts of workspaces that are not open in this window are not collected; remote workspaces are not shelved (only local worktree projects are); the pull request of a branch that no task watches is not noticed.

Executed (row 2033, 2026-10-26, branch `work/trG`; exact commands and counts in `docs/parity-workstreams/receipts/thinkrail-20261026/row2033/README.md`):
- `packages/shared/test/workspace-settle.row2033.test.ts` 9 of 9; `packages/ui/test/settledShelf.row2033.test.ts` 4 of 4.
- Real Electron run: `lane.sh app tr2033 -- env ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 node --import tsx tests/fixtures/settled-shelf-real-app.row2033.mjs` PASSED, 9 checks (merged pull request through the Host's persisted watch store and the first-move notice, idle, Settings → Git, Settle and Keep active, HEAD move, agent turn, terminal input, collapse, nothing deleted). It found and fixed one defect: the second terminal input path did not record activity.

Not run: a pull request merged by a live GitHub poll (the Host store held a paused-merged watch); a remote workspace; a permanent worktree in the app (unit-tested); several windows sharing the facts.

## Workflow agents

`agent(prompt, { isolation: "worktree" })` in a script workflow sends `interaction/requestWorkflowWorktree` `{ requestId, sessionId, workspace, label? }` to the Host. The Host validates the params and that `workspace` is this runtime's workspace, then creates a managed worktree from the workspace's `HEAD` with `createdBy: "workflow"` and returns `{ ok: true, worktreePath, branch, baseCommit }` or `{ ok: false, errorMessage }`. The child agent runs with that directory as its working directory. The worktree is left in place for the user to review, apply or remove; it is never merged automatically. A runtime without a Host port (plain CLI) fails the activity with an explanatory error instead of running unisolated.

### Dynamic workflow actors (`CreateWorkflow`)

`agent(name, { isolation: "worktree", ... })` gives a dynamic-workflow actor its own worktree
(`AgentPersona.isolation`, the only value is `"worktree"`; any other value fails the run with
`InvalidActorIsolation`).

- **When.** The worktree is created when the actor starts its first task, before its runtime
  exists, through the same Host request as above (`interaction/requestWorkflowWorktree`, label = the
  actor's name). The actor's runtime then has the worktree as its working directory: its file tools,
  shell commands and relative paths act there, not in the task's workspace. Parallel actors each get
  their own worktree. Actors without `isolation` are unchanged.
- **Typed results.** Nothing about results changes: a typed `ask<T>` still ends with a
  `submit_result` validated against the schema synthesized from `T`, whether or not the actor is
  isolated.
- **Persistence and resume.** The actor's worktree (`{ path, branch, baseCommit }`) is written to the
  run journal (`dwf_actor.worktree_json`, migration `0028_dwf_actor_worktree`) before the actor's
  runtime is created, and the engine keeps it when it rewrites the actor record. When a run resumes,
  an isolated actor gets its journaled worktree back if that directory still exists; otherwise a new
  worktree is created and journaled (the actor's earlier uncommitted work is gone with the removed
  directory; its conversation is kept). An amended re-run (`AmendWorkflow`) does not import
  worktrees: imported actors that are isolated get new ones.
- **Failure.** A runtime without a Host that can create worktrees (plain CLI) or a Host that refuses
  fails that actor's task with the Host's message; the actor never falls back to the task's own
  workspace. The run then settles as for any failed task.
- **Ownership.** Worktrees are Host-managed (`createdBy: "workflow"`), listed and removed like
  every other managed worktree, and never merged, removed or pruned by the workflow.
- **No repository code runs.** A workflow worktree is created without a person watching, so its
  `git worktree add` runs with `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c
  hook.post-checkout.enabled=false`, plus `-c hook.<name>.enabled=false` for every config-defined
  hook (`hook.<name>.command`, from any config scope, read with `git config --null
  --get-regexp`): `core.hooksPath` does not cover config-defined hooks, and Git 2.54 runs a
  `hook.marker.event=post-checkout` hook despite `hook.post-checkout.enabled=false` (checked on
  2026-09-30). A hook name that cannot be passed safely as `-c` (it contains `=` or a line break)
  refuses the worktree, and so does a hook listing that Git truncated (the scan reads at most
  256 KiB) or could not produce. So the repository's `post-checkout` hook (from `.git/hooks`, a configured
  hooks path or a config-defined hook) and a configured fsmonitor program do not run.
  (A shared hardened-Git helper for every Host Git call is being built separately; until then this
  applies to `createdBy: "workflow"` worktrees.) Verified by
  `packages/services/test/gitWorktreeWorkflowHooks.test.ts` in a scratch repository with a
  `post-checkout` hook and an fsmonitor program that write marker files.

The legacy script-workflow runtime still implements `isolation: "worktree"` for its own `Workflow`
tool, which is not registered.

Verification: `tests/workflow-actor-worktree.test.ts` runs a
`CreateWorkflow` script through the protocol agent with a fake desktop Host whose worktree requests
go to the real `createGitWorktreeService` on a real repository: two parallel isolated actors write
files and return typed results; each worktree holds only its actor's file, the task's checkout holds
neither, and the journal (session database column `worktree_json`, after migration 0028) records both
worktrees; the actor factory reuses a journaled worktree that
still exists and creates a new one when it was removed.
`apps/orvlet-cli/packages/dynamic-workflow/test/persona-isolation.test.ts` covers the persona
validation and the engine keeping the worktree when it rewrites
an actor record.

## Failure semantics

Errors are returned as structured results (`refused`, `dirty`, `conflict`, `not-repository`, `not-managed`, `invalid-request`) with plain-English messages. Git's stderr is included as detail. No operation retries silently. Paths and branch names may be logged; file contents are not.

## Verification

`packages/services/test/gitWorktreeSquash.test.ts` covers squash with the generated and a given
message, nothing-to-apply, a conflicting squash and its abort, squash and remove with the backup ref,
and an isolated `app_start_task` that creates a real worktree and starts the task inside it (and is
refused for a remote workspace). `packages/services/test/gitWorktree.test.ts` uses real temporary repositories: create/list/remove, `.worktreeinclude` copy, dirty refusal and confirmed discard, apply by merge and cherry-pick, conflict reporting that leaves the merge in progress, abort, prune and orphan reporting, folder trust inherited only from a trusted local parent, and, with a real environment service, setup started on create only for a trusted environment, cleanup awaited before removal, and a failed cleanup reported while the removal succeeds.

`packages/services/test/gitBaseSync.test.ts` covers Update from base with real repositories and a local bare `origin`: the suggested base, fetch then merge, rebase to a linear history, up to date, refusals (uncommitted changes, current branch, option-like refs, a failed fetch, fetch turned off, detached HEAD), merge and rebase conflicts left in progress with their files, a second sync refused during the operation, abort, and that the remote never receives a branch. `packages/ui/test/gitBaseSyncGate.test.ts` covers the running-task gate and the identity rule.

`packages/services/test/gitWorktreeSettings.test.ts` uses real temporary repositories (and a local bare repository as the only remote, so no network): the branch prefix and its fallback, a custom Worktrees folder (managed, listed, removable, metadata in the default bucket, a folder inside the repository refused), fetch before creating (fetched, skipped without an upstream, failed without stopping creation), carrying staged, unstaged and untracked changes without changing the source checkout, a clean continuation, refusals while a merge is in progress or with a non-`HEAD` base, the `continuedFrom` metadata, and cleanup safety: merged and old unchanged worktrees are candidates; unmerged commits, uncommitted, untracked or ignored paths, locked, current, excluded (running) and recent worktrees are not; a candidate that became dirty or got a new commit after listing is skipped at removal; branches are kept.

`packages/ui/test/continueInWorktree.test.ts` covers the `/worktree` flow with fakes: refusals, the summary before the worktree, nothing created when the summary fails, no task started when creation or carrying fails, the new task in the worktree's own workspace, and sending only with a next step.

`packages/ui/test/worktreeProjects.test.ts` covers worktree project naming, grouping under the parent (including the identity rule and remote projects), the setup/cleanup feedback text and which sidebar entries a removal closes.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. Worktree reads run at `read`; creating, applying, removing, fetching and updating from base are `user-action`.

## Verified parking capture (row 1447, first increment)

`GitWorktreeService.prepareParking` is an explicit owning-Host operation, requiring
`confirm: true` for an exact registered, managed, non-main, unlocked checkout with
valid metadata. It captures recoverable work without moving, removing or pruning
anything. Task archival and transcript/workspace identity are unchanged. This
increment does not expose a UI action or enable disk reclamation.

The Host stores a versioned manifest and copied untracked files under the default
repository bucket's `.parking/<recoveryId>`. A unique `refs/orvlet/parking/<recoveryId>`
reference pins the stash commit (or HEAD for a clean checkout), preserving staged
and unstaged tracked data and unmerged commits independently of later branch changes.
The manifest binds the recovery ID to the owning repository, checkout metadata,
workspace identity, branch, HEAD and index tree. The source working bytes, staged content and stash list are preserved. Git
plumbing may refresh index metadata; byte-identical index storage is not promised. All Git calls use the existing provider without hooks,
fsmonitor, external diff or textconv. Files and the manifest are synced before success.

Capture refuses failed operation-state probes, assume-unchanged/skip-worktree
index flags, conflicts/ongoing Git operations, submodules, tracked or untracked
symlinks, any ignored files, nonregular untracked files, files larger than 5 MiB,
more than 500 untracked files, truncated command output, command failure, unsafe
paths and changed HEAD/branch/index/working data during capture. Copying uses open
file descriptors with no-follow and exclusive destination creation. The durable
manifest is published only after source and capture verification. Any failure keeps
the source intact; incomplete capture data and any already pinned ref are retained
for diagnosis. Successful capture has `reclaimAllowed: false`: it is never permission
to use the existing destructive removal API.

`verifyWorktreeParkingCapture` validates the persisted manifest, the pinned object,
its HEAD and index parents, the reachable Git object graph with strict fsck,
and each copied file's hash/mode. Tampered, missing or
incomplete artifacts fail verification. It reads artifacts only; it neither creates
nor restores a checkout. Recovery objects have no automatic expiry.

Follow-up increments must add admission against all active owning-Host readers,
writers and jobs; exclusive park/recover transactions and crash recovery; current
branch/head and content trust checks through the existing creation/setup owner;
a separately confirmed reclaim action and visible recovery UI. Full row acceptance
requires those gates plus restored index/content tests and real desktop acceptance.

## Verified non-destructive recovery (row 1447 successor)

The existing Host worktree owner provides `prepareWorktreeParking`,
`listWorktreeParkingCaptures` and `recoverWorktreeParking` through `IGitService`.
The Git pane offers local-only explicit recovery-copy capture and recovery actions. The
original checkout is retained; the interface does not promise reclaimed space.

Capture and recovery require an authoritative owning-Host activity reader. An
unavailable/erroring reader fails closed. The existing-only runtime API's exact
identity-bound no-live-runtime result counts as an authoritative absence; it does
not start a runtime. Any live agent runtime (including hidden/temporary session activity), environment
jobs and open terminals for the exact checkout identity refuse admission. Detached
terminal-host activity is conservatively checked across this Host. Runtime and
terminal absence require successful read-only probes: unreadable/partial host
artifacts, authentication/handshake errors and malformed session replies refuse
admission. The parking probe never starts a terminal host.
Runtime absence
is queried through its existing-only identity API, never inferred from a task list. Activity is
rechecked at capture completion and immediately before recovery setup. A per-Host,
per-repository admission set rejects overlapping capture/recovery commands without
waiting or queueing. This historical reservation covers capture/recovery commands only. The Park
transaction below adds admission shared by app-owned operation entries.

Recovery verifies the durable capture and creates a deterministic, new managed
checkout at the captured HEAD, on a new branch through the existing creation owner.
Capture also records raw tracked-file hashes/modes and missing tracked paths,
with a 10,000-file bound. Recovery checks these against actual restored bytes and
restores regular-file permissions. Git normalization that cannot reproduce the
raw content refuses success; the original stays intact. Earlier capture-only
version-1 artifacts without those fingerprints stay readable and retained but
require re-capture before product recovery.

Fetch, included-file copying and environment setup are deferred/disabled during
restoration; folder trust and setup run only after tracked content, index and all
copied files verify. The source branch, checkout, task/transcript and capture ref
are retained. The new checkout has its own path identity; no task state is merged.

Before checkout creation, a durable recovery record binds the recovery ID to
the allocated task ID, exact path and branch. Changing the worktree-root setting
cannot allocate a duplicate on retry. A registered directory with missing metadata
is retained and reported for inspection. A completed retry verifies and returns that exact checkout;
a modified checkout refuses and is never overwritten. Interrupted/failed recovery
retains all created data and the capture ref and reports the new path. A retry
of an incomplete restore refuses rather than applying a stash twice; the user can
inspect the preserved partial checkout. A crash before target creation can retry.
No automatic cleanup or recovery artifact expiration is introduced.

Historical capture-only and recovery-copy results continue to report
`reclaimAllowed: false`, including successful complete recovery proof.

## Explicit Park and original-checkout restore

The ordinary-operation admission wrapper preserves synchronous RPC event members
(`on` followed by an uppercase letter), including dynamic event factories. A dynamic
subscription's workspace key is an event scope, not a new filesystem operation: it
must return its Event immediately, never a Promise of an Event. The underlying
service still owns snapshots and subscriptions; watcher and job permits retain
their existing lifetime checks. Filesystem commands continue to acquire their
ordinary-use permit and refuse an exclusive reservation. Opening Run and Debug
must not terminate the Host or strand later file-save requests.

Park is a separately confirmed local command. The same Host worktree owner reserves
the checkout before observing activity. Runtime creation, terminal creation,
environment starts and filesystem operations acquire ordinary-use permits from
that owner; the reservation refuses new entries and refuses existing permits.
Ordinary Host reads of the repository (the open Review pane's Git status polling) hold short
use permits; exclusive admission waits at most 3 s for such permits to settle and then refuses as
before. The refusal log records only counts of blocking permits by kind, never paths. The owning-Host
activity reader must also successfully report no live runtime,
terminal or environment job. There is no second task or worktree state owner.

Before reclaim, the hardened capture must verify Git reachability, HEAD, branch,
index and all bounded tracked/untracked bytes and modes. Unsupported ignored,
linked, orphaned, oversize or incomplete data refuses reclaim. A bounded local
external-use observation refuses reported users, probe errors and uncertainty.
This observation and advisory app admission cannot freeze arbitrary future OS
file access; they are not a universal external-process lock. Final source state
is checked under app admission immediately before Git removes the checkout.
A durable journal is synced before removal, and the branch, original task metadata,
transcript and recovery ref are retained. No implicit expiry or cleanup exists.

Restore reuses the recorded original path, branch and task identity under the same
worktree/readiness owner. Occupied paths, changed branches and incomplete restore
refuse and retain data. Index, tracked/untracked contents and modes verify before
folder trust or setup. Setup is admitted only once through the existing owner;
interrupted restoration never applies saved changes a second time. Reclaim and
restore failures retain the verified capture and journal for inspection.

A crash, or a failed Git step, can stop Park or Restore at any point. The journal phase
and the checkout path decide what Restore does next. Recovery depends only on durable
state; nothing runs automatically at startup:

- `reclaiming` with the checkout present: Git never finished removing it. If it still
  matches the capture exactly (bytes, modes, index, HEAD and branch), the journal
  becomes `retained` and the checkout is usable again with its existing readiness. No
  setup is run again. If it differs, it is retained and refused. Once the user moves it
  aside, Restore recreates the checkout from the capture.
- `reclaiming`, `parked` or `restoring` with the path absent: Restore recreates the
  checkout from the capture. If Git still registers the missing path, Restore first
  clears that one registration (`git worktree remove --force -- <path>`).
- `restoring` with the checkout present: Restore finishes only in two cases: the
  checkout already verifies, or it is exactly what `git worktree add` produced (the
  branch head with no staged, unstaged, untracked or ignored entries). Partly applied
  saved changes are never applied again. They are retained and refused until the
  checkout is moved aside.

The recovery list reports an interrupted Park as `interrupted` and offers Restore. Actual
desktop acceptance remains separate from source and disposable-Git tests.

Recovery checkouts use the same durable setup-readiness owner as ordinary user
checkouts. Allocation journals `creating` before Git creates the directory, then
holds `copying` while captured data is restored. Fetch, seed copying, folder trust
and setup remain deferred until recovery verification. The exact recovery journal
must bind the checkout path, task and branch in `verified` phase before readiness
initialization or explicit setup retry/checkout repair can proceed. An incomplete
or unreadable recovery record holds submitted input and refuses those actions.
Recovery admission and readiness initialization serialize on the existing checkout
readiness lock. The recovery record marks setup admitted before the readiness owner
starts setup; a crash leaves the journal held/interrupted and requires explicit
retry, rather than automatically launching setup twice. Setup completion, changed
trust, cancellation and stale generations retain the ordinary readiness semantics.

**Size and order (row 2569).** Each cleanup candidate carries `sizeBytes`, the disk space its folder uses (apparent file sizes, links not followed; `null` when the folder has more than 200,000 entries, so the list never stalls). The Review list shows it ("1.2 GB, Merged into main, created 9 days ago…") and the Host returns candidates largest first, oldest first among equals. Eligibility is unchanged: a worktree with unmerged commits, uncommitted, untracked or ignored paths, or a live task is never a candidate, so confirming the list cannot lose unmerged work.
## Worktree whose folder was deleted (row 2487)

Git keeps a worktree record (and the branch it holds) after its folder is deleted; a later switch to that
branch fails with "already used by worktree at …". Switch branch checks whether that folder still exists. When it
does not, the result carries the issue `worktree-folder-missing` naming the folder, the branch switcher shows
"The worktree folder <folder> was deleted, so Git still treats this branch as checked out there." with a
**Remove worktree record** action that runs `git worktree prune` (the same call as Git → Worktrees → Prune) and
reloads the branch list. A live worktree keeps the `branch-in-other-worktree` message. The worktree list already
marks such an entry "Missing". Tests: `packages/services/test/gitWorktreeMissingFolder.row2487.test.ts` (real
git), `packages/ui/test/gitBranchWorktreeMissing.row2487.test.ts`.

**Always-available cleanup (row 2569).** The Git pane's worktree section also has **Clean up old worktrees…** (`git-worktree-cleanup-manual`) whenever the opt-in offer is not showing, including when **Offer to clean up worktrees** is off. It asks the Host for the same candidates (same age setting, same exclusions for live tasks) and opens the same confirmation list with sizes; with none it says why the first kept worktree was kept. **Remove selected** remains the only action that removes anything, and the Host re-checks each worktree. Verified by `tests/fixtures/worktreeCleanupManual-real-app.row2569.mjs` (real app, offer off: the old worktree is listed with its size and removed after confirmation).


## Folder name under the branch (row 2562)

In the Worktrees list of the Git pane, a worktree row shows its folder name under the branch name only when the folder
differs from the last segment of the branch (`worktreeFolderLabel`, `git-action-menu/worktreeFolderLabel.ts`); a
detached worktree always shows its folder. The full path is the tooltip. Test:
`packages/ui/test/worktreeFolderLabel.row2562.test.ts`. Not done: the commit graph and its work-in-progress rows.

## Several agents in one worktree (row 2563)

A worktree project can host more than one task, so a user can start a second agent while the first
is still working. Nothing in Orvlet refuses that: the worktree project's **New task** action starts
another task in the same checkout, and each task keeps its own conversation and run.

- **Agent count.** The worktree project's sidebar row shows **N agents in this worktree** while at
  least one task there is working (running, prewarming, or waiting for an approval or an answer),
  with the count from every loaded task of that workspace (`summarizeWorktreeAgents`,
  `packages/ui/src/workspace-grouped-tasks/worktreeAgents.ts`). The count is visible while the
  project is collapsed; it is not a workflow count and it does not include finished tasks.
- **Overlap warning.** The same helper compares the files changed by those working agents: the task
  index's `changeSummary` when present and the Local Host's activity ledger file entries from the
  last 30 minutes (`useRecentAgentFileEdits`). That read repeats every 10 s while a local task's
  turn is running or starting and at the background activity refresh interval otherwise
  (`specs/background-activity.md`); it stops while the window is hidden or background activity is
  paused and reads again as soon as the window is visible. An unchanged result keeps the same
  object, so the sidebar does not re-derive. When two different working tasks changed the same
  file, the worktree row shows a warning role="status" naming the file(s): "Two agents changed
  <path> in this worktree. Stop one or split the work." It is always visible (also when the project
  is collapsed) and is not a dialog that can be dismissed unseen; starting another agent does not
  suppress it.
- **No shared state.** The agents keep separate task state, approvals and history; the worktree is
  only a shared folder. The warning is informational: Orvlet never stops, locks or merges an agent
  because of it.

Verification: `packages/ui/test/worktreeAgents.row2563.test.ts` (count, pending approval, overlap,
repeated writes, duplicate rows, ledger edits) and the real-app run
`tests/fixtures/worktree-second-agent-real-app.row2563.mjs` (two agents in one managed worktree;
both change `shared-2563.txt`; the worktree row shows 2 agents and the overlap warning while both
are working). Not run: two agents in a remote worktree (the ledger is local-only; the count still
works from task summaries).

### Nested transport enforcement (row 3054)

Worktree prevalidation covers top-level declarations. Recursive descendants are enforced by
HardenedGit's inherited command configuration, which always forces `protocol.ext.allow=never`,
even when user Git configuration permits it. A rejected descendant produces the normal failed
submodule result and preserves the created worktree; no hidden retry or protocol relaxation occurs.

## macOS APFS copy-on-write fast worktree checkout cache (row 3296)

`packages/services/src/git/apfsFastWorktreeCache.ts` provides an opt-in macOS APFS copy-on-write
checkout cache (`createApfsFastWorktreeCache`, `enabled: false` by default) owned by the workspace's
Host (Main owns no worktree or repository state):

- Allow up to 120 seconds for Git to materialize files in a full `worktree add` or an updating
  `read-tree -u`, including initial cache population. Metadata checks retain their ordinary timeouts.
  Compare alternating cache and stock checkouts on a committed large tree, excluding the warm-up
  and population from the cached median. Check the commit, index, worktree status, file bytes, modes
  and symbolic link targets for every run. Report population separately.

- **Opt-in & immediate cache deletion**: When disabled, `createWorktree` delegates directly to
  hardened `git worktree add` without reading or populating the cache. Calling `setEnabled(false)`
  or `clear()` synchronously increments the cache generation (so any in-flight background `build`
  discards its staging folder rather than publishing) and immediately deletes `<cacheDir>` by
  renaming it to a `.trash-<uuid>` sibling and removing it recursively, rather than waiting for the
  next worktree creation.
- **Eligibility & fingerprinting**: Caches clean full checkouts on `darwin` when Git is `>= 2.42`,
  the repository uses `sha1` object format, sparse checkout is off, `hooks/post-index-change` is
  absent, and `.gitattributes` declares no `filter` driver (`git check-attr`). Entries live at
  `<cacheDir>/<repoHash>/<treeOid>-<fingerprint>` (up to 3 most-recently-used entries per
  repository), where `fingerprint` hashes checkout-affecting Git config (`core.autocrlf`, `core.eol`,
  `core.symlinks`, `core.ignorecase`, `core.filemode`, `core.precomposeunicode`, `filter.*`, `lfs.*`,
  `extensions.*`) and repository/user/system attributes files.
- **APFS CoW clone & index stat rewrite**: When a compatible entry exists on the same filesystem
  device (`st_dev`) as the destination parent, the Host registers the linked worktree with
  `git worktree add --no-checkout`, verifies the entry's backdated directory `mtimeNs` manifest
  before and after cloning each top-level path in `<entry>/files` with `/bin/cp -cRP` (preserving
  symlinks without following them), rewrites the destination `.git/worktrees/<name>/index` stat
  entries (`ctime`, `mtime`, `dev`, `ino`, `uid`, `gid`, `size` and trailing SHA-1 checksum) so
  `git status` trusts cloned files without re-reading blobs, advances nearby trees (`< 500` changed
  files without `.gitattributes` edits, filter attributes, or case-folding collisions) via hardened
  `git read-tree -m -u`, and runs `post-checkout` when enabled.
- **Clean fallback**: Any miss, non-APFS or cross-volume `cp -cRP` failure, tampered cache entry
  (discarded immediately), `post-index-change` hook, or `read-tree` error rolls back the
  `--no-checkout` registration (and any newly created branch) and falls back cleanly to standard
  `git worktree add`.
- **Settings & worktree creation wiring**:
  - Stored in `gitWorkflow.fastWorktreeCheckout` (`packages/shared/src/git-workflow-settings.ts`,
    default `false`, resolved onto `ResolvedWorktreePreferences.fastWorktreeCheckout`) and toggled
    in Settings → Git → Worktrees (`packages/ui/src/settings/WorktreeFastCheckoutRow.tsx` inside
    `GitSettingsSection.tsx`).
  - `createGitWorktreeService` (`packages/services/src/git/worktreeService.ts`) owns the Host's
    `ApfsFastWorktreeCache` rooted at `<managedRoot>/.apfs-cache` (never inside a repository).
    During `create`, when `fastWorktreeCheckout` is `true` and sparse checkout is inactive, it
    routes checkout creation through the APFS CoW cache (with `runPostCheckoutHook: false` for
    workflow and deferred-setup worktrees) and falls back cleanly to standard hardened
    `git worktree add` on failure or non-APFS platforms.
  - `GitWorktreeService.syncFastWorktreeCheckout(enabled)` synchronizes cache state and, whenever
    toggled from `true` to `false` (both via `settingService.onDidUpdate` in
    `packages/services/src/node.ts` and on preference reads inside `worktreeService`), immediately
    deletes the cache directory via `setEnabled(false)`.

## Forgejo and Gitea pull request template lookup (row 3305)

`packages/services/src/git/gitPullRequestTemplate.ts` (`PULL_REQUEST_TEMPLATE_PATHS`,
`readPullRequestTemplate`) checks Forgejo and Gitea template directories ahead of `.github/`, `docs/`,
repository root, and `.gitlab/merge_request_templates/`:
`.forgejo/PULL_REQUEST_TEMPLATE.md`, `.forgejo/pull_request_template.md`,
`.gitea/PULL_REQUEST_TEMPLATE.md`, `.gitea/pull_request_template.md`, followed by `.github/`,
`docs/`, root, and `.gitlab/merge_request_templates/`, reading only regular committed blobs
(`100644` / `100755`) from `HEAD` via hardened Git so symlinks in the tree are never followed.

Verification: `packages/services/test/apfsFastWorktreeCache.row3296.test.ts` (opt-in default, APFS
CoW clone matching stock `git worktree add` with clean `git status` and matching index `ino`/`size`,
nearby commit advancement, fallback on `cp -c` error / tampered cache / filter attributes /
`post-index-change` hook, and immediate cache deletion when disabled),
`packages/services/test/fastWorktreeWiring.row3296.test.ts` (shared preference defaults/validation,
`worktreeService.create` APFS fast checkout + non-APFS/error fallback, and immediate cache deletion
on `true -> false` toggle), `packages/ui/test/fastWorktreeToggle.row3296.test.ts` (Settings → Git
opt-in toggle UI), and `packages/services/test/gitPullRequestTemplate.test.ts` (`.forgejo/` and
`.gitea/` precedence and symlink refusal).

### Ignored artifact inventory

Before selecting any linked worktree for cleanup, run
`node scripts/inventory-worktree-artifacts.mjs` from its repository. The inventory
reports the Git revision, number of ignored files, and apparent bytes by top-level
entry for each secondary worktree. It reads Git metadata and file sizes and skips
symlink contents. An inaccessible or changing entry makes that result incomplete.
Apparent bytes can exceed reclaimable space on APFS clones and hard links.
The inventory performs no removal. Owners can use the existing reviewed worktree
cleanup flow to select individual eligible worktrees.
