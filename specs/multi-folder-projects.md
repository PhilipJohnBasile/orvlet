# Multi-folder projects

## Goal

A project (workspace) can include additional folders, for example an app and the shared library
next to it. The agent works in all of them as one project: file tools, containment checks, search,
the Git panel (one repository at a time) and the command sandbox treat every folder of the project
like its main folder. A path outside all of the project's folders stays outside.

Reference: Antigravity's multi-folder workspaces.

## Identity and ownership

- **Identity does not change.** A project is still identified by
  `workspaceIdentity?.trim() || workspacePath`, where the path is the main (primary) folder. Adding
  or removing folders never changes the identity, the tasks index, session storage, permission
  rules, the sandbox policy key or any routing (owner/lease, remote session ids).
- **One owner.** The list lives in the user-level file `~/.orvlet/cli/project-folders.json` on the
  machine where the project's agent runs, next to the command sandbox settings:

  ```json
  { "version": 1, "projects": { "<project identity>": { "folders": ["/abs/path", "..."] } } }
  ```

  Runtime validation: `packages/shared/src/project-folders.ts`. At most 16 additional folders.
- **Writers and readers.** The Host writes the file through `ISystemService.getProjectFolders` /
  `setProjectFolders` (workspace-scoped services, `packages/services/src/system/projectFoldersSettings.ts`),
  atomically under the file lock. The agent reads it (`ProjectFoldersStore`,
  `apps/orvlet-cli/packages/adapters/src/sandbox/project-folders-store.ts`) through
  `ExecutionPort.resolveProjectFolders`, re-reading when the file's modification time, size or inode
  changes, so a change applies to the next tool call without a restart. The renderer only reads and
  writes through the system service (`useProjectFolders`).
- **Repository files cannot add folders.** No `.orvlet/*` project file, `AGENTS.md`, plugin or MCP
  server can set or widen the list; only this user-level file is read. A cloned repository can
  therefore never grant itself access to the home folder or another project.

## Keys and remote workspaces

- The key is the project identity. For a local project the agent also tries its path (and the
  identity when it equals the path), exactly like the command sandbox. A remote identity
  (`remote:ssh:…`, `remote:docker:…`) is matched only by itself: a path key never matches a remote
  project, and a remote key never matches a local path, even when the text of the path is equal.
  Remote state is never merged because paths match.
- **Same host only.** The file is on the machine that runs the agent, and the Host that writes it is
  the one that runs there (for a remote project, the remote Host). Every additional folder is
  therefore a path on the same host as the main folder; a folder on another machine cannot be added.
  For a remote project, Settings takes a typed path (it offers no local folder picker) and the
  remote Host checks it.

## Folder rules (security)

A folder widens what a sandboxed command may write and what counts as "inside the project", so
every folder is checked twice: when saved (Host) and when used (agent), both as written and after
resolving symbolic links (`realpath`). Refused, with the reason shown:

- not an absolute path (or a path with a NUL byte);
- `/`;
- the home folder, or any folder that contains it;
- inside `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.orvlet` or `~/Library/Keychains`;
- the main folder itself, a folder inside it (already part of the project), or a folder that
  contains it (open that folder as its own project instead);
- a duplicate, or a folder inside (or containing) another additional folder;
- at save time: a folder that does not exist or is not a folder.

At use time the agent ignores (and reports in `ProjectFoldersState.ignored`) a stored folder that is
missing, is not a folder, or resolves through a link to a refused place; an ignored folder widens
nothing. An unreadable or invalid file widens nothing and is reported (`settingsError`); the Host
never overwrites a file it cannot read back.

## What the folders change

| Area | Behavior |
| --- | --- |
| Command sandbox (`specs/command-sandbox.md`) | Workspace write: each folder is writable like the root, and its Git directories are writable with `hooks/` and `config` protected, exactly as for the root. Read only: each folder is protected like the root (even inside a temporary folder). Full access: unchanged. Applies to Bash, interactive terminals, formatters and the debugger, through `CommandSandboxState.projectFolders` → `ExecutionSandboxEnforcement.additionalWorkspaceRoots`. |
| Bash working folder | A `cd` into any project folder is kept; a `cd` outside all of them is reset to the main folder, as before. |
| Multi-file changes (ApplyPatch, `ast_edit`) | A path is accepted when it is inside any project folder, both lexically and after following links; otherwise "is outside the project folders (…)". A single-folder project keeps its message ("is outside the workspace"). |
| Files outside the project (`specs/tool-approvals.md`) | A path inside any project folder is inside the project and never asks as outside; a folder the user allowed outside the project is accepted by the multi-file check too. |
| Approval reviewer | A path inside any project folder is not "outside the workspace"; relative paths still resolve against the main folder. |
| Environment prompt | "Additional project folders" lists them with a note to use absolute paths; the git status describes only the main folder. |
| Search | Grep and Glob accept a path in any project folder (they accept any path, as before); the prompt tells the agent the folders exist. The desktop file search and file tree still show only the main folder. |
| Git panel | A **Folder** picker appears when the project has usable additional folders; the panel (and the header's change summary, which reads the same state) shows one repository at a time. Each folder in the picker shows the added and removed lines of its uncommitted (staged and unstaged) changes, read with one status per folder through the workspace's Git service and again when the panel refreshes; a folder whose status cannot be read shows no counts. The **Last turn** source lists the agent's last-turn changes of every folder at once (files outside the main folder are named `<folder name>/<path>`), whichever folder is picked (`specs/review-and-diff.md`, "Scopes"). The choice is per project key and kept in the window's memory; a folder that is no longer usable falls back to the main folder. |
| File tools (Read, Write, Edit) | Unchanged: they never hard-blocked paths outside the root (`tool/path-policy.ts`), and the permission modes, rules and secret-file prompts apply to every path as before. |

Not changed: workspace identity, task storage, permission rules and their keys, project memory,
AGENTS.md discovery (main folder only), single-repository worktrees (a single-checkout worktree task
has its own identity and starts with no unrequested additional folders; multi-repository worktree
task folders follow the coordinated lifecycle below), LSP (edits outside the main folder are still
skipped), and workflow `world-read` (main folder only).

## Settings

Settings → **Project folders** (`projectFolders`, agent capabilities, before Environments): the
main folder, each additional folder with its status (used, or "Not used: <reason>"), **Remove**, and
**Add** with a path field plus **Choose…** (local projects only). Save errors name the folder and the
rule. The page says where the list is stored and that project files cannot add folders.

## Coordinated multi-repository task-folder worktrees (row 3289)

A multi-repository project (a plain wrapper folder holding several Git repositories, or a primary
repository working alongside nested or sibling repositories) can run an isolated worktree task in a
coordinated **task folder** (`packages/shared/src/task-folders.ts`,
`packages/services/src/workspace/`).

### Child and sibling repository discovery (`workspaceFolderDiscovery.ts`)

- **Bounded scan (`discoverProjectRepositories`).** Discovery performs a breadth-first directory walk
  from `rootPath` up to `maxDepth` (default `3`, capped at `8`) and `maxVisited` directories, plus
  immediate sibling repositories under `dirname(realpath(rootPath))` when enabled (enabled by default
  outside `/`, the user's home root, and the OS temporary root, and configurable via
  `includeSiblings`).
- **Exclusions and normalization.** Every candidate path is resolved through `realpath` and
  deduplicated. Discovery skips hidden, dependency, and build directories (`.git`, `node_modules`,
  `dist`, `build`, `target`, `out`, `coverage`, `.next`, `.nuxt`, `.turbo`, `.cache`, `Pods`),
  excludes Git submodules declared in ancestor `.gitmodules` files, excludes linked Git worktrees
  (`.git` file pointing to `worktrees/`), and honors explicit user exclusion paths and glob patterns.
- **`.code-workspace` suggestions (`parseCodeWorkspaceSuggestions`).** VS Code `.code-workspace`
  files are parsed as lenient JSONC (stripping `//` and `/* ... */` comments and trailing commas
  outside string literals without executing code). Folder entries are resolved relative to the
  `.code-workspace` file, probed for existence, directory status, Git repository status, and
  linked-worktree status, and returned as explicit `CodeWorkspaceSuggestion` candidates. Parsing a
  `.code-workspace` file never mutates `~/.orvlet/cli/project-folders.json` or `TaskFolderStore`;
  adding any folder requires an explicit user choice.

### Identity and persistence (`taskFolderStore.ts`)

- **Single Host owner.** `TaskFolderStore` persists per-project `trackedRepositories`, `exclusions`,
  and per-task `TaskFolderManifest` records in a private file (`0o600` exclusive temporary file plus
  atomic rename and single-link verification under `withFileLock`). An unreadable or corrupt store
  file fails closed and is never silently overwritten.
- **Strict workspace identity isolation.** Every project entry is keyed strictly by
  `projectKey = workspaceIdentity?.trim() || workspacePath`, and every task folder is keyed by
  `(projectKey, taskId)`. Two remote workspaces (`remote:ssh:...`, `remote:docker:...`) or a remote
  workspace and a local workspace that share the same filesystem `workspacePath` text never merge
  tracked repositories, exclusions, or task folders. Every `TaskFolderRepoMember` carries its own
  `repositoryIdentity` scoped to the owning `workspaceIdentity` when remote (or normalized
  `repositoryPath` when local).

### Coordinated task-folder lifecycle (`taskFolders.ts`)

- **Hardened Git only.** All Git reads and worktree plumbing execute through Orvlet's hardened Git
  layer (`@orvlet/shared/node/hardened-git` / `GitCommandProvider`) with argument arrays, zero shell
  interpolation, `gc.auto=0`, and `maintenance.auto=false`.
- **Launch contracts (`trackedFolders` and `repositories`).** `TaskFolderLaunchRequest` accepts
  `trackedFolders?: string[]` (tracked repository paths available to the project) and
  `repositories?: string[]` (explicit subset of tracked repositories to check out at launch; omitting
  `repositories` selects all tracked repositories of the project).
- **Atomic creation (`createTaskFolder`).** Computes a common layout anchor across the project root
  and tracked repositories, chooses a single coordinated branch name across participating
  repositories, creates linked Git worktrees recording each member's `baseRef` and `baseCommit`
  checkpoint, symlinks non-repository wrapper entries when the project root is a plain folder, and
  persists `TaskFolderManifest`. If any repository fails validation or `git worktree add`, creation
  rolls back all partial worktrees, newly created branches, directories, and store entries.
- **Post-launch attachment (`attachRepositoryToTaskFolder`).** Attaches another tracked repository's
  linked worktree into an existing task folder on the task folder's coordinated branch, recording its
  `baseRef` and `baseCommit` in `TaskFolderManifest`.
- **Missing checkout recovery (`restoreMissingTaskFolderWorktrees`).** Inspects every member recorded
  in `TaskFolderManifest`; when a member's worktree directory is missing on disk, removes only its own stale
  worktree registration in its source repository and recreates the linked worktree from its existing
  task branch (or recorded `baseCommit` / `baseRef` when the branch is absent) while leaving intact
  sibling worktrees untouched.
- **Safe per-repository rewind (`rewindTaskFolder`).** Rewinds each member worktree to its target
  checkpoint (`targetRefs` override or recorded `baseCommit` / `baseRef`). Before resetting a
  worktree, checks `git status --porcelain` and verifies the target commit. Any repository with
  uncommitted or untracked changes, a missing checkout, or an unresolvable ref is skipped without
  discarding user edits and reported in `TaskFolderRewindResult.skipped` (with `reasonCode` and
  plain-English `reason`) alongside `TaskFolderRewindResult.rewound`.

### Task-folder workbench surfaces

- **Launch picker.** The caller supplies the project's current tracked repository choices, including
  the primary repository when applicable, with canonical paths from the owning Host. All choices are
  selected by default. Choosing a subset sends its exact paths in `repositories`. Choosing all
  omits `repositories`. The picker sends the current tracked choices in `trackedFolders`, and
  disables launch when no repository is selected. Discovery candidates appear with their root,
  child, or sibling relation. Only an explicit **Add** asks the caller to track one.
- **Workspace import banner.** Group `.code-workspace` suggestions by source file. Show the resolved
  folder and why any missing folder, non-repository, or linked worktree is unavailable for tracking.
  **Add** requests tracking of a single eligible repository. **Dismiss** hides that file's banner
  for the current picker. Rendering, discovery, dismissal, and launch do not save any suggestion.
  Added repositories enter the picker after the caller publishes the updated tracked choices.
- **Repository sections.** Render each manifest member with its branch and checkout path, its own
  changed files and line counts, and the pull requests the caller resolved for that repository.
  Route diff and PR actions through callbacks for the exact member. Distinguish unavailable status
  from a successful read with no changes or PRs. Offer **Attach repository** for tracked candidates
  outside the manifest and **Restore missing checkouts** when a member checkout is missing. Both
  actions address the manifest's project and task. When the Host reports a rewind, show each rewound
  member's target commit and each skipped member's reason in its own section. Dirty skips explicitly
  say the changes were kept.
- **Ownership.** The caller provides snapshots and callback outcomes scoped to the active
  `(projectKey, taskId)` and rejects stale asynchronous responses. The UI keeps only transient
  selection and dismissal state. It calls no store, Git, or forge implementation, and refreshes
  neither status nor checkout state on its own. The caller reports pending operations and failures,
  refreshes from the Host after mutations, and keeps Host authorization and runtime admission in the
  existing paths. Existing manifests need no migration.

- **GitPane mount.** `GitPane` accepts an optional multi-repository `taskFolder` descriptor. When
  omitted, the existing single-repository panel is rendered unchanged. When supplied, a compact
  `GitPaneTaskFolderSection` mounts the launch picker and repository sections using caller-owned
  snapshots and callbacks; the UI does not discover, persist, create, attach, restore, rewind, or
  authorize worktrees itself. Callback requests preserve exact selected repository paths and
  `(projectKey, taskId)` scope, and the caller remains responsible for rejecting stale results.

### Desktop wiring (Git pane **Task folders** section)

- **Host access.** The workspace-scoped system service of the Host that owns the project
  (`ISystemService`, `packages/services/src/workspace/taskFolderHostAccess.ts`) offers
  `getTaskFolders`, `updateTaskFolderProject`, `createTaskFolder`, `attachTaskFolderRepository`,
  `restoreTaskFolder`, `rewindTaskFolder` and `removeTaskFolder`. Every request is validated at
  runtime (`packages/shared/src/task-folder-view.ts`) and carries `workspacePath` plus the optional
  `workspaceIdentity`; the store key stays `workspaceIdentity?.trim() || workspacePath`. All methods
  are optional so an older Host hides the section. A task window's read-only lease admits only
  `getTaskFolders`, and only for its own leased project; every mutation is denied there.
- **View (`getTaskFolders`).** Returns the project key; the launch choices (the project root when it
  is a repository, then every tracked repository, by real path); stored exclusions; the bounded
  discovery result (`discoverProjectRepositories` with the stored exclusions) together with the
  number of folders scanned and whether a limit stopped the scan; the `.code-workspace` suggestions of
  every `*.code-workspace` file directly in the project root (at most 8 files, read-only); and each
  task folder of the project with, per member, whether its checkout exists and its uncommitted
  changes (path, kind, added and removed lines from `git status` and `git diff --numstat`; untracked
  files count their lines up to 1 MiB). A member whose status cannot be read reports no changes, so
  the panel says "Diff unavailable". Pull requests are looked up per member by the panel through the
  same Host's existing Git service (`getPullRequest` with the member's checkout as `workspacePath`,
  which reads the pull request of the checkout's current branch with GitHub CLI or the stored token,
  exactly like the Git pane's own pull request); a member without one says "No pull requests", a
  member whose lookup fails (no forge remote, no CLI or token, a forge error) says "Pull request
  status unavailable". A listed pull request opens its forge page through the platform's external
  link handler. Lookups run once per view refresh, never on a timer.
- **Tracking and exclusions (`updateTaskFolderProject`).** `track` adds one repository (it must be an
  existing, non-linked Git repository; the project root is never stored because it is always a
  choice), `untrack` removes one, `exclude` adds a discovery exclusion and `include` removes one.
  Nothing is tracked or excluded without one of these explicit requests. The user-level
  `project-folders.json` is never changed.
- **Panel.** The Git pane shows **Task folders** when the Host offers the methods, the project is
  local or remote with a path, and the project has at least two launch choices or discovered
  repositories, or already has task folders. It lists discovered repositories with **Add** and
  **Exclude**, excluded paths with **Include**, `.code-workspace` banners, the launch picker with a
  **Branch** field (default `task-folder/<n>`; the task ID is derived from it), and every existing
  task folder with its repository sections. **Open** opens the task folder's project path as its own
  project (local projects only, like a worktree task; it is a new workspace identity and never merges
  state with the source project). Reopening the app lists the same task folders from the Host store
  (resume). Responses are versioned per `(projectKey)` and a response for a superseded request or
  another project is dropped.
- **Removal (`removeTaskFolder`, owner-selected only).** Nothing removes a task folder or any member
  worktree automatically, on a timer, on task deletion or on app start. **Remove…** opens a
  confirmation that lists every member; only **Remove task folder** sends `confirm: true`. The Host
  then re-checks each member: a member with uncommitted, untracked or ignored files, or whose checkout
  is not a registered linked worktree of its repository, is kept with its reason; a clean member is
  removed with `git worktree remove` without force. A missing checkout loses only its own stale registration. Branches are always
  kept. The manifest is deleted, and the task folder directory removed when only verified wrapper links and
  empty folders remain in it, only when every member was removed; otherwise the manifest keeps the
  remaining members. A request without
  `confirm: true` and the displayed manifest revision is refused before anything is touched.

### Ownership and failure handling for task-folder operations

- The Host serializes mutations by project key across windows. A launch refuses a duplicate task
  ID and rechecks the supplied launch choices. The Host binds each stored manifest to the same
  workspace path and identity, checks the managed task root, and recalculates each member path.
  A changed symlink, foreign worktree or changed branch cannot authorize a rewind or removal.
  Restore and attach refuse redirected parents. A failed attach restores any wrapper link it
  temporarily replaced. Rollback removes only verified, clean checkouts and branches created
  by that attempt. Reserve a new branch only if it is absent. If adding a worktree fails, remove
  only a reservation still at its original commit and unused by other worktrees. Unexpected files,
  changed branches and other worktree registrations are kept. A redirected source Git directory
  and a store record whose key disagrees with its owner or task ID are refused.
- Rewind and removal keep ignored files and nested checkouts. Removal requires the same manifest
  revision displayed for confirmation. The Host never recursively deletes a task folder. It removes
  only verified wrapper links and empty folders. Untracked line counts skip linked and special files.
  Agent file tools may not edit the Host store, its layout approvals or their temporary files.
- A task-window lease has to match the path as well as the identity. A disconnected remote
  workspace cannot fall back to local services. The panel drops stale reads and actions when
  the project, session or Host changes. Canceling a confirmation or losing its owner before
  dispatch sends no write. Once the Host admits a write it completes independently of the
  requesting window. A client that loses its answer should refresh the list before retrying.
- Layout files and approvals must be regular single-link files. A linked layout directory cannot
  redirect a command. The Host writes approvals privately and atomically under a file lock.
  A damaged approval file authorizes nothing and is preserved. Only the local desktop Host
  may approve a layout. An invalid or failed remove command leaves the checkouts in place.

### CLI and MCP command contracts

- **CLI (`orvlet task-folder <action> '<json>' [--bridge-file <path>]`).** A top-level light command
  (`runTaskFolderCliCommand`) with the actions `discover`, `list`, `create`, `attach`, `restore` and `rewind`. It
  never reads or writes the task-folder store and never runs Git: every action goes over the local MCP
  bridge (`taskFolders.list|create|attach|restore|rewind`) to the running app, whose window that has the
  project open answers through the project's own Host with the same checks as the Git pane (launch
  choices, tracked repositories, and a custom worktree layout only when the owner approved it in the
  app). The JSON names the project by an absolute `workspacePath`; the bridge key is
  `workspaceIdentity?.trim() || workspacePath` (a local path in its canonical real form). A
  `workspaceIdentity` other than the local path must be a remote identity (`remote:…`), which the app answers through that remote
  project's own Host; any other identity is refused before anything is sent. A project that is not open
  in the app answers `not_found` ("No open project has this id."). `create` accepts `repositories` (a
  subset of the launch choices `list` reports as `trackedFolders`); the Host always uses the project's
  own launch choices. The CLI is the user's own command, so it does not set `viaAgent`; an agent's MCP
  tool does. The result is the bridge result as JSON; a refusal exits 1 with the English error.
  Existing `orvlet project` commands keep their contracts. `list` shows the approved launch choices.
  `discover` requests the owning Host's existing read-only discovery view via `taskFolders.list`.
  It returns `repositories` and `suggestions`. An optional absolute `codeWorkspaceFile` selects
  suggestions from a workspace file already examined by that Host. The bridge never opens a
  caller-supplied file. Ordinary list calls omit discovery details. Discovering a repository does
  not authorize launching it, changing exclusions or running a layout. If the Host lacks this
  capability the CLI reports it instead of falling back to the local filesystem.
- **MCP tools (`orvlet mcp serve`).** `list_task_folders({ workspace })` returns the project's launch
  choices (`trackedFolders`), tracked repositories and every task folder with its `repositories`
  (name, repository path, checkout path); `create_task_folder({ workspace, taskId, branch, baseBranch?,
  startFromOrigin?, trackedFolders?, repositories? })` launches one. They travel over the MCP bridge as
  `taskFolders.list` and `taskFolders.create`: Main finds the open project with that exact workspace key
  and relays to its window, whose Host (`getTaskFolders` / `createTaskFolder`, the same validated Host
  access as the Git pane) answers. `create_task_folder` is agent-originated, so Main first asks the user
  in the native project sheet ("Allow <client> to create a task folder?" with the branch and
  repositories, the base and whether Git will fetch from origin). A declined or unanswered sheet changes nothing. The approved request is still checked by
  the Host (only launch choices, the custom layout's own approval). A project that is not open answers
  `not_found`.
- The MCP project launch adapter validates the same optional launch fields and forwards them to a
  Host launch handler with the exact `workspace` key and MCP client identity. Launch/update
  descriptors accept bounded absolute path arrays for optional `trackedFolders` and `repositories`.
  The Host resolves the project, checks authorization for requested repository paths, and admits the
  launch. The bridge preserves native user confirmation and approval for agent-originated project
  changes and does not mutate files for an MCP client. Existing create,
  clone, and rename project tools keep their current contracts.

### Host approval gate for `worktreeLayout` (`WorktreeLayoutConfig` and `runWorktreeLayout`)

- **Fail-closed approval contract.** A custom `WorktreeLayoutConfig` declares argv-based `create`
  (and optional `remove`) commands (`executable` plus `args`, executed with `shell: false` and zero
  shell interpolation). `runWorktreeLayout` is fail-closed by default: it refuses to run unless the
  caller supplies an explicit Host approval grant (`approved: true`) whose `commandHash` matches the
  SHA-256 digest of the canonical `WorktreeLayoutConfig` in constant time. Missing approval,
  `approved: false`, or any command/argument mismatch is rejected before spawning a child process.
- **Environment and serialization.** Approved layout commands run one at a time per project root with
  inherited `GIT_DIR` / `GIT_WORK_TREE` / `GIT_COMMON_DIR` / `GIT_INDEX_FILE` variables scrubbed and
  explicit `ORVLET_PROJECT_ROOT`, `ORVLET_WORKTREE_ROOT`, `ORVLET_WORKTREE_PROJECT_PATH`,
  `ORVLET_WORKTREE_BRANCH`, `ORVLET_WORKTREE_BASE`, and `ORVLET_WORKTREE_REPOSITORIES` (plus `T3_*`
  equivalents) provided.

### Configuring and approving a custom `worktreeLayout` (desktop)

- **Where it is configured.** A project declares its custom layout in `.orvlet/worktree-layout.json`
  at the project root: `{ "create": { "executable", "args" }, "remove"?: {...}, "timeoutMs"? }`
  (the `WorktreeLayoutConfig` shape without `approval`; at most 64 KiB). The project file can never
  approve itself: a file that contains `approval` is rejected and shown as an error, and nothing runs.
- **Who approves.** Only the Host that owns the project stores approvals, in its own
  `task-folder-layout-approvals.json` (next to `task-folders.json`), keyed by the project key
  (`workspaceIdentity?.trim() || workspacePath`) with the approved `commandHash` (SHA-256 of the
  canonical create/remove argv) and the time. `getTaskFolders` reports the layout (file, create and
  remove argv, `commandHash`, `approved`, or the parse error). The Git pane's **Task folders** section
  shows **Custom worktree layout** with the exact argv and **Approve…**; the confirmation lists every
  command and only **Approve layout** sends `approveTaskFolderLayout({ ..., commandHash, confirm:
  true })`. The Host re-reads the file and stores the approval only when the hash still matches.
  **Revoke** (`revokeTaskFolderLayout`) deletes it. A changed file no longer matches its approval, so it
  shows as not approved until approved again.
- **When it runs.** After `createTaskFolder` created the coordinated checkouts, the Host runs the
  approved `create` command through `runWorktreeLayout` (the approval grant is rebuilt from the stored
  hash, so the existing hash check still applies). Without a matching approval nothing runs and the
  result says "Custom worktree layout not run: it is not approved." An approved `remove` command runs
  before an owner-confirmed `removeTaskFolder` touches any checkout; if it fails, nothing is removed and
  the error is shown. A task window's read-only lease admits neither method.
- **Approval happens on the machine itself.** Only a Host that serves its own machine's desktop window
  (the window's Local Host) stores an approval. A Host that serves a desktop window from another
  machine (an SSH or WSL remote workspace Host, `desktop-attached-remote` or `remote_workspace_host`)
  refuses `approveTaskFolderLayout` with "A custom worktree layout must be approved on the machine it
  runs on." and stores nothing; it still runs a layout that was approved there.
- **Web and phone clients.** The replayable web RPC connection (`webRpcAdmission`, also used by phone
  remote control) carries no task-operation authority, so every task-folder write on the System
  service fails there before the service runs: `updateTaskFolderProject`, `createTaskFolder`,
  `attachTaskFolderRepository`, `restoreTaskFolder`, `rewindTaskFolder`, `removeTaskFolder`,
  `approveTaskFolderLayout` and `revokeTaskFolderLayout` ("This operation requires task-operation
  access."). The check fails closed: any System method whose name contains `TaskFolder` other than
  `getTaskFolders` is refused the same way, so a later write cannot slip through unlisted. A verified
  OrvletMac loopback session is refused too. Test: `packages/server/test/taskFolderWebAdmission.row3289.test.ts`.

## Verification

- `apps/orvlet-cli/packages/adapters/test/sandbox/project-folders.test.ts`: folder rules; project
  keys (remote identity never matched by path); the store (real paths, a link to home ignored,
  missing folder and file ignored, unreadable file widens nothing); the sandbox path plan; and real
  `sandbox-exec` runs where a write in an additional folder succeeds, a write outside every project
  folder is denied, the additional folder's Git hooks stay protected, and Read only denies writes to
  it. The fixture lives outside temporary folders (which are always writable).
- `apps/orvlet-cli/packages/core/test/multi-folder-containment.test.ts`: ApplyPatch accepts an
  additional folder and refuses a path outside every folder and a link escaping one; the Bash `cd`
  policy; the reviewer hard limit (name prefixes and `..` are outside); the environment prompt.
- `packages/services/test/projectFoldersSettings.test.ts`: save and read back per key, refusals
  write nothing, a remote identity and a same-text local path are different projects, an
  unreadable file is never replaced.
- `packages/services/test/taskFolders.row3289.test.ts`: bounded-depth child and sibling repository
  discovery (excluding linked worktrees and user exclusions), `.code-workspace` JSONC suggestion
  extraction without mutating config, coordinated `createTaskFolder` (subset, full set, and atomic
  rollback on failure), post-launch `attachRepositoryToTaskFolder`, `restoreMissingTaskFolderWorktrees`
  after deleting a checkout, `rewindTaskFolder` reporting rewound versus skipped dirty repositories,
  strict `workspaceIdentity?.trim() || workspacePath` isolation in `TaskFolderStore`, and fail-closed
  Host approval gating on `runWorktreeLayout`.
- `packages/ui/test/macIntegration.test.ts`: the Git panel's folder options.
- `packages/ui/test/multiFolderReview.row1767.test.tsx`: per-folder line counts from real
  repositories, and Last turn across folders.
- `packages/ui/test/taskFolderWorkbench.row3289.test.tsx`: launch selection, explicit discovery
  and import actions, repository status and action routing, and partial rewind presentation.
- `apps/orvlet-cli/packages/cli/test/task-folder-cli.row3289.test.ts`: task-folder command dispatch
  and runtime validation, plus MCP project launch schema and Host handler forwarding.
- `packages/services/test/taskFolderHostAccess.row3289.test.ts`: the Host access on real
  repositories: view, tracking, exclusions, `.code-workspace` suggestions, per-member changes,
  confirmed removal keeping a dirty member and every branch, refusal without `confirm`.
- `packages/ui/test/gitPaneTaskFolderPanel.row3289.test.tsx`: the mounted panel against a scripted
  system service, including stale-response rejection.
- `tests/fixtures/ui-live-task-folders.row3289.mjs`: source Electron on a disposable profile and
  disposable repositories (discovery limits and exclusions, `.code-workspace` import, launch with a
  subset, attach, restore, relaunch and resume, confirmed removal).
- `tests/fixtures/ui-live-task-folders-ssh.row3289.mjs` exercises remote project identity and
  task-folder operations on a temporary SSH workspace. It records the running app identity
  and verifies the executable and archive before launching a selected Mac package.
- `tests/fixtures/ui-live-task-folders-pr-layout.row3289.mjs` exercises per-repository pull
  requests with a scripted forge CLI and the layout approval workflow.
- `tests/fixtures/ui-live-task-folders-cli-mcp.row3289.mjs` exercises the CLI and MCP bridge.
