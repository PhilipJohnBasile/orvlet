# App control tools: the agent operates Orvlet

The agent can operate Orvlet itself on the user's behalf: list the tasks of its project, open or
create a task, rename, pin or archive one, show a pane, open a file at a line, arrange the window,
and read or change a small set of harmless settings. Every change is a normal tool approval with its
own category and a plain prompt ("Allow Orvlet's agent to open a new task in orvlet?"). Nothing here
can change what the agent is allowed to do.

## Tools

All tools are built in (`apps/orvlet-cli/packages/core/src/tool/handlers/app-control.ts`, schemas in
`apps/orvlet-cli/packages/contracts/src/tools/app-control.ts`). They exist only in a **main task of a
desktop Local Host or a remote Host that the desktop attached** (the Host port is present); never in
subagents, workflow actors, automations' own tool lists, the CLI/TUI or headless runs.

| Tool | Group | What it does |
| --- | --- | --- |
| `app_list_tasks` | read | Tasks of this task's project: id, title, pinned, archived, status, updated time, and which one is this task. `query` filters by title, `include_archived` adds archived tasks, `limit` 1–100 (default 30). |
| `app_get_settings` | read | The current values of the settings the agent may change (below), read from this task's window. |
| `app_open_task` | tasks | Opens a task of this project in this task's window. |
| `app_create_task` | tasks | Creates an empty task in this project (in "Ask before changes", never Full access), nested under this task, optionally with a title, and opens it (`open`, default true). It sends no prompt. |
| `app_add_project_folder` | tasks (always asks) | Asks the user to add a folder to this project's additional folders (`specs/multi-folder-projects.md`), with the agent's `reason`. See "Folders and branches". |
| `app_create_branch` | tasks (always asks) | Proposes a Git branch name; after approval creates it from the current commit and switches to it (`switch`, default true). See "Folders and branches". |
| `app_start_task` | tasks (always asks) | Starts a new task in this project with a first message (`prompt`, up to 20,000 characters), optionally with a `title`, nested under this task, and opens it when `open` is true (default false). With `isolation: "worktree"` the task runs in a new throwaway worktree instead. See "Starting a task". |
| `app_list_worker_models` | read | Lists configured provider/model choices currently available to this task and their advertised reasoning levels. |
| `app_list_workers` | read | Lists this task's direct child tasks and indexed status; worker controls can target only those children. |
| `app_start_worker` | tasks (always asks) | Starts a regular, persistent child task with its review gates initialized, using an explicitly selected configured model/reasoning level, and sends the assignment as its first message. See `specs/lead-worker-orchestration.md`. |
| `app_read_worker` | read | Reads a direct child's status and bounded latest assistant text, returned as untrusted content. |
| `app_message_worker` | tasks | Sends a follow-up to one direct child through that worker's existing runtime input admission. |
| `app_stop_worker` | tasks | Requests that one direct child stop through its task owner. Acknowledgement does not prove it has stopped. |
| `app_record_worker_gate` | tasks (always asks) | Records the user-approved result and evidence reference for the next gate on a tracked worker: review, fix, tests, ledger or merge-to-main. |
| `app_complete_worker` | tasks (always asks) | Atomically revalidates the current direct child, workspace identity, unarchived terminal status and resolved gates in the task-index writer before marking it complete. |
| `app_archive_worker` | tasks (always asks) | Archives a direct worker as a separate manual action; gates never trigger it automatically or lock it. |

| `app_update_task` | tasks | Renames (`title`), pins/unpins (`pinned`), archives/unarchives (`archived`) or re-tags (`tags`, replaced outright; empty clears) a task of this project. |
| `app_show_pane` | view | Shows a pane of this task's window: `diff` (review changes), `terminal`, `browser` (the built-in browser tab, no URL), `plan` (the latest plan of the open task, when the task shows one) or `files` (the project's file tree). |
| `app_draft_feedback_report` | view | Opens the local Feedback dialog with an agent-drafted title and description. The dialog redacts and previews them; it never opens the browser or sends the report. |
| `app_open_file` | view | Opens a file of this project in the side pane, at `line` when given. The path must be inside the project. |
| `app_set_layout` | view | `sidebar_visible`, `sidebar_view` (`folders`, `collections`, `timeline`), `sidebar_needs_attention` (the Needs attention filter), `split` (`right`, `down`, `close`, `focus_next`, `focus_previous`; Split View, `specs/desktop-windows.md`) and `focus_window` (brings this task's window forward inside Orvlet). |
| `app_change_setting` | settings | Changes one setting of the safe list. |
| `app_open_in_editor` | view | Opens a file or folder of this project (default: the project folder) in the user's external code editor, or in the installed editor named by `editor`. Local projects only. |
| `app_reveal_path` | view | Shows a file or folder of this project (default: the project folder) in Finder, a file selected in its folder. Local projects only. |
| `app_install_mcp_preset` | settings | Opens the user's saved MCP preset `name` as a prefilled new-server form in Settings → MCP; the user confirms it and enters any secret there (`specs/mcp-presets.md`, "Adding a preset from chat"). |
| `app_storage_usage` | read | Reports how much space Orvlet's data folders use, by category, and the free space of their disks. |
| `app_list_worktrees` | read | Lists the project's Git worktrees: path, branch, whether Orvlet manages it, locked/prunable and uncommitted changes. Needs the worktree tools to be on (see "Worktree tools"). |
| `app_create_worktree` | tasks (always asks) | Creates a managed Git worktree on a new branch for new work (`name`, optional `base_ref`); starts no task and leaves the project folder alone. Needs the worktree tools to be on. |
| `app_start_review_guides` | tasks (always asks) | Writes AI review guides for up to 10 pull requests of the project (`pull_requests`, optional `instructions`), one after another, in temporary checkouts with the repository's hooks off (`specs/review-guide.md`). Posts nothing to GitHub and leaves the project folder alone; the result lists each pull request as written, kept or failed with the reason. |
| `app_worktree_status` | read | Reports where this task runs: main checkout or managed worktree, folder, branch, base ref and commit, whether it started from origin, dirty state and the project's "Start new worktrees from" setting. Needs the worktree tools to be on. |
| `app_worktree_handoff` | tasks (always asks) | Moves work between the checkout and a worktree (`direction` auto/to_worktree/to_checkout, `mode`, `squash_message`, `name`). See "Worktree status and handoff". Needs the worktree tools to be on. |
| `app_clean_worktrees` | tasks (always asks) | Lists the project's secondary worktrees and the stale worktree records Git would prune (`dry_run`, the default), or prunes those records (`dry_run: false`). |

## Feedback reports

`app_draft_feedback_report` opens the existing Feedback dialog for the current task. After several consecutive tool failures, the agent offers to prepare a report and uses the tool after the user agrees. If the user flags an agent mistake, the agent drafts a concise, factual title and description from the current task and calls the tool. The runtime limits the fields and routes the command only through the current task's owning Host to its renderer. The UI re-runs the shared issue redaction before preview. The tool returns only a generic success or failure message; it does not echo the report text in its result or write a separate report record. Its bounded arguments and generic result are part of the normal task transcript.

The user reviews the draft in the dialog. Only clicking **Open issue in browser** opens the prefilled URL. The user reviews and submits the issue in GitHub; Orvlet does not upload it. Closing the dialog discards the transient draft. This operation uses the existing `view` approval group and is available only when the AppControl Host port is attached.

## Starting a task

`app_start_task` lets the agent hand work off to a new task, or split off a separate piece of work,
without the user clicking a suggestion chip. The agent writes the handoff itself: the goal, what is
done, relevant files and decisions, and what to do next, because the new task does not see this
conversation.

- **Approval.** It always asks, in every mode including Full access and Plan mode, never offers
  "always", and an `AppControl` `tasks` allow rule does not skip it; a deny rule still refuses it.
  The approval reviewer never approves it (no "always" choice is a hard limit). The prompt reads
  "Allow Orvlet's agent to start a new task in <project>?", names the title and the first message,
  and says that the new task starts working on its own in Ask before changes. A message longer than
  300 characters is clipped in the prompt with "Show the full message" to read all of it.
- **The new task.** The Host creates it through its own task service in this task's workspace
  (`createTask` with `mode: "build"` (Ask before changes), `parentTaskId` = the asking task, and deferred persistence), then
  sends the message as its first input (`sendPrompt`, `desktop-continuous`), then renames it when a
  title was given. It never inherits Full access, Plan mode, approvals, rules granted in this task,
  or the conversation; it uses the project's default model, and asks for its own approvals.
- **Failure.** If the message cannot be sent, the empty task is removed from the list again
  (`deleteTask`), nothing runs, and the tool fails with the reason. Success is reported only after
  the runtime accepted the message: "Started the task "<title>" in <project> (id …) with your
  message."
- **Nesting.** The new task nests under the asking task in the sidebar and archives with it
  (`specs/nested-sessions-hierarchy.md`). `app_create_task` nests the same way.
- `app_start_task` continues to use the project's default model. Worker-specific model selection and
  controls use the `app_*_worker` tools below.

## Regular worker tasks

Workers are ordinary persistent child tasks, not subagents or workflow actors. The existing task
service stores their parent relationship and first-message assignment, and the task list/sidebar
nests them under the lead. The full behavior and acceptance cases are in
`specs/lead-worker-orchestration.md`.

- `app_list_worker_models` reads the current model options of the lead task from its Host. It reports
  configured provider/model pairs and the reasoning levels advertised for each model.
  `app_start_worker` requires an explicit pair from that list; the Host revalidates it and any
  selected reasoning level immediately before creation. No model or level is silently substituted.
- Starting a worker always asks in every mode, has no remembered "always" choice, and cannot be
  approved by the approval reviewer. The approval shows the assignment, exact selected
  `provider_id`/`model_id`, and the reasoning level; if no reasoning level was selected, it says
  that the provider default will be used.
  The Host creates the child with `mode: "build"` (Ask before changes), its selected model, and
  `parentTaskId` equal to the asking task. It persists the start request id, assignment fingerprint
  and first-message CommandInbox id before sending the assignment as the first user message. Retrying
  the same request recovers that worker and command id; a changed assignment with the same request id
  is refused. If admission is interrupted, the deferred worker remains available for retry.
- Archiving always asks and describes a separate manual archive action; its approval names the direct worker task and never claims that workflow gates or task completion are required or already resolved. The Host still enforces the direct-child and canonical workspace identity boundary.
- Worker list, read, message and stop operations re-read the target from the Host task index and
  require it to be a direct child in the same canonical workspace key
  `workspaceIdentity?.trim() || workspacePath`. Same-path tasks with another remote identity, other
  tasks in the project, missing workers and archived workers for mutations are refused.
- Follow-ups go through the existing task service/runtime input path, preserving CommandInbox
  ordering. Stop requests go through the worker's task owner. Neither changes the worker's mode,
  model, tool permissions or approvals. A stop result is an owner acknowledgement, not a terminal
  status.
- Workflow-enabled workers persist ordered `review`, `fix`, `tests`, `ledger`, and `merge_to_main`
  gates in their existing task-index metadata. Gate updates always ask and require a bounded evidence
  reference; the user verifies the presented claim. Review may request changes; fix may be marked
  not required only after a passing review; tests, ledger and merge-to-main must pass. The
  merge-to-main state records an already user-approved merge/push but never executes it. Completion requires a terminal worker and all gates
  resolved. Archiving stays a separate manual task action, independent of gate progress or completion;
  gate or completion updates never archive a worker automatically. Existing `app_update_task` archive
  behavior remains a manual route and does not write workflow records. See
  `specs/lead-worker-orchestration.md`.
- The lead can read only the direct worker's indexed status and its bounded latest assistant text;
  reasoning, tool arguments/results and file contents are excluded. The text is untrusted model
  output and cannot authorize another worker or privileged action. The product does not merge code
  or change branches as a side effect.
- At most eight unarchived direct children are admitted for one lead. First assignments are limited
  to 20,000 characters; follow-ups and returned assistant text to 8,000 characters; worker listings
  to 100 entries. Archived workers remain visible in normal task history but cannot receive a
  message or stop request.

### Isolated tasks

`app_start_task { …, isolation: "worktree" }` starts the new task in a throwaway worktree instead
of this project folder, for risky or experimental changes (an ephemeral exploration branch).

- The approval card adds "Runs in: A new worktree on its own branch; this project folder is not
  changed". Approval rules are those of `app_start_task` above.
- After approval the Host (local projects only; a workspace with a remote or any other identity is
  refused before anything is created) creates a managed worktree from the project's `HEAD` on a new
  branch with the worktree prefix (`specs/worktrees.md`; `.worktreeinclude` files are copied), then
  creates the task in the worktree's folder (`createTask` with `mode: "build"` (Ask before changes), no parent: the task
  belongs to the worktree project) and sends the first message. The result names the worktree
  folder and branch.
- The project folder, its branch and its uncommitted changes are not touched. Nothing is merged
  automatically: the user reviews the branch and applies it from the Git pane (Worktrees → Apply →
  **Squash**, optionally removing the worktree and its branch; `specs/worktrees.md`), or removes it.
- If the first message cannot be sent, the empty task is removed and the result names the
  worktree so the user can remove it.

## Worktree tools

Row 1783 (extends row 940 and `specs/worktrees.md`). `app_list_worktrees` and `app_create_worktree`
let the agent make a separate checkout for new work without the user clicking through the Git pane.

- **Enabled in a trusted local project.** They work only while **Settings → Git → Agent Git rules →
  Let the agent create and list worktrees** is on (`gitWorkflow.agentWorktreeTools`, off by default,
  read by the Host on every call), only for a local project (any workspace identity other than the
  folder itself is refused, so a remote path never reaches the local Git) and only when the project
  folder is trusted for automation (`specs/tool-approvals.md`, "Folder trust"; Settings → Hooks →
  Folder trust). Otherwise the Host refuses with the reason ("The worktree tools are off…",
  "<project> is not a trusted folder…", "…local projects only") before Git runs. A Host without a
  worktree service (a plain CLI) refuses too; both tools are registered like the rest of app control
  (main tasks of a desktop or attached remote Host).
- **Approval.** Listing is read-only and never asks. `app_create_worktree` always asks, in every mode
  including Full access and Plan mode, never offers "always", an `AppControl` `tasks` allow rule does
  not skip it, the approval reviewer never approves it, and a deny rule still refuses it. The card
  reads "Allow Orvlet's agent to create a Git worktree of <project>?" with the name, the starting point
  and "Creates a managed worktree on a new branch. The project folder is not changed and no task is
  started."
- **Creation.** The Host's worktree service creates it exactly like a worktree the user makes
  (`specs/worktrees.md`): under the managed folder, on `<prefix><slug of name>` (default prefix
  `orvlet/`), from `base_ref` or the project's `HEAD` (any other ref is resolved and verified by the
  service; an unknown one fails and creates nothing), with `.worktreeinclude` files copied, Settings
  → Git preferences (prefix, folder, sparse checkout, fetch) applied, folder trust inherited and the
  project's environment setup started. `createdBy` is `user`. The result names the folder, the branch
  and the base commit and says the project folder was not changed. No task is created; the agent works
  there by using the folder as a command's working directory (the usual outside-the-project approvals
  apply) and the user can open it, apply the branch or remove it from the Git pane.
- **Listing.** `git worktree list` through the worktree service with each worktree's branch, main /
  managed / unmanaged, current project, locked, prunable and clean or uncommitted state, at most 200.

### Worktree status and handoff (row 3213)

Same gates as the other worktree tools (setting, trusted local project, Host worktree service). Both run on
the Host that owns the task and use its worktree service.

- **`app_worktree_status`** (read, never asks) lists the worktrees through the service and reports the entry
  for the task's own folder: kind (main checkout, managed worktree, unmanaged worktree), path, branch, the base
  ref and base commit recorded when a managed worktree was made, whether uncommitted changes exist, how many
  other managed worktrees exist, the project checkout a managed worktree belongs to, and the "Start new
  worktrees from" setting. **Started from origin** is true when the recorded base ref is a remote-tracking
  branch (`refs/remotes/<ref>` exists), false when it is `HEAD` or a local ref. It stays accurate after cleanup
  because it reads the live list and metadata, never a cache.
- **`app_worktree_handoff`** (always asks, like creation) moves the work **following where the task runs**
  (`direction: "auto"`, the default). From a managed worktree it is Apply to local on the parent checkout
  (`mode` merge by default, cherry-pick or squash with an optional `squash_message`) with the Git pane's
  preconditions: a refusal or conflict is returned as not applied with the paths, and nothing is resolved,
  continued or aborted. From the main checkout it creates a managed worktree on a new branch at the checkout's
  `HEAD` with the staged, unstaged and untracked changes carried (`specs/worktrees.md`, "Carrying uncommitted
  changes"); the checkout keeps its own changes. A carried handoff always starts at `HEAD` even when "Start
  new worktrees from" is the remote default branch, because carrying needs the exact commit (the setting
  applies to `app_create_worktree`). `to_worktree` from a worktree, `to_checkout` from the checkout and any
  unmanaged worktree are refused with the reason. Product decision for the row: "following the project
  setting" is read as following the project's current placement plus its worktree settings, not a new
  per-project switch.

Verification: `packages/services/test/appControlWorktrees.row1783.test.ts` (a real repository and the
real worktree service: creation, base refs, list, the project untouched, every refusal),
`apps/orvlet-cli/packages/core/test/app-control-tools.test.ts` (approval behavior, operations),
`packages/ui/test/appControlCommands.test.ts` (the approval card) and
`packages/ui/test/gitAgentRulesSettings.rows1865-1812.test.ts` (the Settings switch).

## Folders and branches

Two approval cards let the agent ask for things only the user may decide: widening the project to
another folder, and starting work on a new branch. Both always ask, in every mode including Full
access and Plan mode, never offer "always", an `AppControl` `tasks` allow rule does not skip them,
the approval reviewer never approves them, and a deny rule still refuses them.

- **`app_add_project_folder { path, reason? }`.** The prompt reads "Allow Orvlet's agent to add a
  folder to <project>?", shows the folder and the agent's reason, and says that the agent and its
  commands may then read and change files there like in the project. After approval the Host (the
  one that runs the task, so the folder is on the same machine) adds the folder through the same
  writer as Settings → Project folders (`createProjectFoldersSettingsAccess().set`, file lock,
  atomic write), with every folder rule of `specs/multi-folder-projects.md` checked as written and
  after resolving links. A refused folder (home, `/`, a secret folder, inside or around the project
  or another folder, missing, not absolute, more than 16) is reported with the rule and nothing is
  written; a folder already in the list is reported as such. The agent's next tool call sees the
  folder (the runtime re-reads the file when it changes), so a Bash `cd` or `/cd` into it is kept.
  Removing a folder stays a Settings action.
- **`app_create_branch { name, switch? }`.** The prompt reads "Allow Orvlet's agent to create the
  branch <name> in <project>?" (or "…create and switch to…") and shows the name. After approval the
  Host runs Git in the project folder (`createGitCommandProvider`, argument arrays, no shell): the
  folder must be a Git work tree; `check-ref-format --branch` must accept the name (a name starting
  with `-` is refused); an existing branch is refused (`show-ref --verify`); then `switch -c <name>`
  (or `branch <name>` with `switch: false`). A switch uses the shared-checkout guard after approval.
  Only the requesting task in its own workspace is exempt. The guard names other active tasks and
  refuses before creating a branch. The result names the previous branch and says that
  uncommitted changes stay in the working tree. A Git failure is reported as a failure. Nothing is
  pushed.

## Host helpers

These four tools do real work on the Host or the platform service and report exactly what happened.
Nothing reports success unless it ran.

- **Open in editor / show in Finder.** The Host resolves the path inside the project (default: the
  project folder; a path outside it is refused, a path that does not exist is `not_found`) and relays
  `open_in_editor { path, editor? }` or `reveal_path { path }` to this task's window. The window
  runs it through `IPlatformService` (`packages/ui/src/app-control/appControlPlatformActions.ts`),
  the same path as the project header's editor button and the task menu's "Open in Finder":
  - the editor is the installed editor named by `editor` (by id or name), else the one the user last
    chose in the project header, else the first installed code editor; file managers are not code
    editors. An unknown name is refused with the list of installed editors; no editor at all is
    refused.
  - Finder is `openInEditor("finder", path)` (selects a file, opens a folder), then
    `openInFileManager(path)` as the fallback.
  - The window answers with the platform's real result ("Opened src/a.ts in Zed.", or "Zed did not
    open …: <error>"), and the tool reports it; a failure is `not_applied`. A remote project is
    refused in the window (its paths are not on this Mac), before anything opens. There is no line
    or column: the platform service opens files, not positions.
- **Storage usage.** The Host runs the same scan as Resource Manager → Storage
  (`runStorageScan` over `resolveStorageRoots`: `~/.orvlet` and the custom data folder when set) and
  returns each root's total, its categories (sessions, tool outputs, logs, backups, exports,
  runtimes, config, …) and the free space of its disk. The scan stops after 20 seconds and then
  says the totals are incomplete. A failed scan is a failure. It never asks.
- **Worktree cleanup.** On the Host, in the project folder, with the Host's Git
  (`createGitCommandProvider`): a folder that is not a Git work tree is refused; the tool lists the
  secondary worktrees (active, locked, prunable) and runs the prune command with `--dry-run
  --verbose` (plus `--expire=<N>.days.ago` for `older_than_days`). `dry_run` defaults to true and
  then changes nothing. With `dry_run: false` it prunes the stale records and reports each one and the
  worktrees that remain. Pruning removes only Git's records of worktrees whose folder is gone; it
  never deletes a folder or a branch. A Git failure is reported as a failure.
- **Approval.** `app_clean_worktrees` always asks, in every mode including Full access and Plan
  mode, never offers "always", and an `AppControl` `tasks` allow rule does not skip it; a deny rule
  still refuses it. The prompt says whether it is a dry run ("check … for stale Git worktree
  records") or a prune ("prune stale Git worktree records", "No folder or branch is deleted.").
  Open in editor and show in Finder are `view` changes; storage usage is read-only.

## Safe settings

The allowlist is one table in `@orvlet/shared` (`APP_CONTROL_SAFE_SETTINGS`,
`packages/shared/src/app-control.ts`), validated at runtime by the agent (before any prompt) and
again by the Host and the renderer:

| Key | Values | Applied through |
| --- | --- | --- |
| `theme` | `system`, `light`, `dark` | the theme store (`setTheme`), saved by the existing settings sync |
| `font_size` | integer 12–20 (px) | `setUiFontSizePx` (Settings → General font size) |
| `task_notifications` | boolean | the master Task notifications switch |
| `notification_sound` | boolean | the notification sound switch |
| `sidebar_sort` | `updated`, `created`, `attention`, `manual` | the sidebar arrangement store |

Every other key is refused before anything is asked, with a message that names what may be
changed. In particular the agent can never change a permission mode or Full access, approval rules,
the approval reviewer or Touch ID setting, credentials or API keys, providers or models, the command
sandbox or network settings (proxy, allowlists), Computer Use, Browser Use, MCP servers, plugins,
hooks, folder trust, privacy, updates or data locations. Known names of such settings
(`permission_mode`, `full_access`, `sandbox`, `api_key`, …) get the message "Orvlet's agent cannot
change <key>. Only you can change it in Settings."

## Task-control tools (row 3176)

- `app_search_tasks` (read, never asks): finds tasks in the caller's exact workspace whose title, git
  branch or last 20 messages contain the text. Archived tasks only when `include_archived` is true.
  Remote identities never merge with a same-path workspace.
- `app_interrupt_task` (tasks group, always asks): stops the current run of another live, unarchived task
  in the same workspace through the task service's `stopGeneration`. A task cannot interrupt itself with
  this tool. The task and its transcript remain. Read-only callers do not see it.
- `app_set_task_config` (tasks group, always asks): changes the model or permission mode of another
  live, unarchived task in the same workspace through the same task-service calls the composer's controls
  use (`setModel`, `setConfigOption` with `configId: "mode"`). The task's **own** config options
  (`getTaskConfigOptions`) are the ceiling: the model must be one the task's model option offers (its
  declared provider and model id both match a listed choice), a `reasoning_level` must be one that model
  declares — a model whose levels are unknown accepts none — and the mode must be one the task's mode
  option offers. Anything outside the ceiling is refused before anything changes. A task cannot change
  its own model or mode with this tool; the user does that from the composer. The answer reports what
  the task has now, read back after the change (`taskModel`, `taskMode`). Read-only callers do not see it.
- Reading pending approvals and questions: every task summary (`app_list_tasks`, `app_search_tasks`,
  `app_open_task`, `app_list_workers` and the task carried in write answers) includes `pending` when
  that task waits on its user — `kind` is a permission approval or a question, with the tool name when the
  sessions index carried one. It is the thin read of the task's own meta: an agent can see who waits
  on what; the user always answers in the task's own window.
- Task tags: `app_update_task` with `tags` replaces the task's organizational tags outright (an empty
  list clears them). Tags are Host-owned task-index metadata written only through the task service's
  `setTaskTags` (the same call path the approval sheet guards): trimmed, deduplicated
  case-insensitively, at most twenty of at most forty characters. They live in the task index
  (`meta_json`), survive runtime snapshot syncs, and appear on every task summary as `tags`.
- Existing tools already cover wait-with-timeout (`app_wait_task_idle`), pin/archive/rename/tag
  (`app_update_task`), queued held messages (`app_list_pending_messages`, `app_resolve_pending_message`).
- `app_read_task_queue` reads another task's live composer queue in the caller's exact workspace.
  The Host validates the task, then relays a bounded read to its owning window. The window borrows
  the existing workspace connection and conversation lease; no queue is stored in the Host. The
  response is the same bounded projection as MCP `read_task_queue` (20 items, 300 characters each,
  total count). A missing window, unavailable snapshot or mismatched identity fails explicitly.
- `app_drain_task_queue` always asks and borrows the same window owner as the read. It sends now
  (Join) or discards at most 20 still-queued messages using the queue panel's CAS commands, stopping
  on rejection and leaving compact intents to the runtime. The held cross-session-message inbox is
  distinct from this composer queue and is not used as a substitute.
- `app_move_task` and MCP `move_task` move a saved, idle task to an already open workspace through
  the task service and the owning runtime. Every move always asks, names both workspace keys, and
  cannot move the caller itself. The source and destination routes retain their full workspace
  identity and remote session id. Workspace-reference validation preserves the filesystem path and
  path-based key byte for byte; only an explicit identity is trimmed. A blank identity falls back
  to that original path. Cross-host moves are refused rather than copying a transcript or
  silently treating a remote path as local.
- The runtime owns the move: acquire the existing session-driver exclusion lease, refuse active
  work, pending interactions, queued commands, temporary tasks and linked session trees, deactivate
  the old resident runtime, then atomically compare and change the persisted workspace binding.
  Other live storage owners refuse the write. Release the exclusion lease on every outcome. A
  stale source binding cannot move or reload the task. The task id, transcript, model and mode are
  preserved; source project allow rules are cleared. The task index is a derived projection,
  relocated through its own transaction with metadata and collection membership preserved.
  The runtime removes the old sessions-index projection explicitly after the durable move, including
  when the resident record has already been deactivated. The destination reads the saved binding.
  No schema migration or user-data migration runs at startup. A projection failure is reported and
  must be repaired against the durable runtime binding before retrying; it is never reported as a
  successful move.

## Approvals

- Rule key `AppControl` (`APP_CONTROL_PERMISSION_RULE_KEY`), with the group as rule content:
  `tasks`, `view` or `settings`. "Always allow in this project" stores
  `{ "toolName": "AppControl", "ruleContent": "tasks" }` (or `view`), which covers exactly that group.
- `app_list_tasks`, `app_get_settings`, `app_list_worker_models`, `app_list_workers` and
  `app_read_worker` are read-only and run without asking in every mode, including Plan mode.
- `tasks` and `view` tools ask like any other change (`needsApproval`); Plan mode refuses them
  (they are not read-only); Full access and an allow rule run them without a prompt. `app_start_task`
  and `app_start_worker` are always-ask exceptions: remembered rules and the approval reviewer
  cannot approve either.
- `app_change_setting` **always asks**, in every mode including Full access and Plan mode
  (`alwaysAsk`), offers no "always" choice (`askOptions.allowAlways: false`), and the approval
  reviewer never approves it (its options policy forbids "always allow", a hard limit of
  `specs/approval-reviewer.md`). A project deny rule for `AppControl` still refuses it.
- Checks run before anything is asked: an unknown or protected setting key, a value outside the
  allowlist, an empty task update or layout change is a tool error (`validateInput`) and no prompt is
  shown.
- Prompts (`packages/ui/src/lib/permissionAppControl.ts`) name the action and the project:
  "Allow Orvlet's agent to open a new task in <project>?", "Allow Orvlet's agent to rename a task
  in <project>?", "Allow Orvlet's agent to show the diff pane?", "Allow Orvlet's agent to change
  the theme to dark?". The project name is added by the runtime (`resolveInput`), never taken from
  the model's input.

## Ownership and routing

```
agent runtime ──interaction/appControl (stdio)──▶ the Host that runs this task
                                                     │ tasks: its own task service
                                                     │ view/settings/read settings:
                                                     ▼ workspace event workspace_app_control_command
                                               this window's renderer (App of that project)
                                                     │ existing hooks and IPlatformService
                                                     └─▶ IOrvletTaskService.completeAppControlCommand
```

- The runtime sends one `interaction/appControl` request per call with its own workspace binding
  (`workspacePath`, `workspaceIdentity`, `remoteSessionId`) and session id. The model never names a
  workspace, a window or a Host.
- The Host refuses a request whose workspace is not the runtime's own
  (`workspaceIdentity?.trim() || workspacePath`; a path alone never matches a remote identity), and
  any task id that is not a task of that workspace in its own task index. Task operations use the
  Host's own `IOrvletTaskService` (`listTasks`, `listPinnedTasks`, `listArchivedTasks`,
  `createTask`, `renameTask`, `setTaskPinned`, `archiveTask`, `unarchiveTask`, and for a started task
  `sendPrompt` and `deleteTask`), so their events,
  guards and sidebar updates are the usual ones. A remote workspace's Host is the one that runs the
  task, so its operations happen on that Host.
- View and settings calls become a `workspace_app_control_command` event on the workspace event
  channel of that workspace. Only the renderer of the window that holds this Host sees it, and only
  the `App` of the same workspace key applies it, through existing hooks (`useAppPanels`, the theme
  and notification stores, the sidebar arrangement store, Split View's window commands). There is no
  new IPC to Main and no new privileged channel; the event carries only validated values.
- The renderer answers with `completeAppControlCommand({ commandId, workspacePath,
  workspaceIdentity, ok, message, settings? })`. The Host accepts an answer only for a pending
  command of the same workspace key; anything else is ignored. With no answer in 5 seconds the tool
  says the window did not apply it ("Open this task's project in its window and try again."): the
  project is not the one shown in the window, or the window is closed. Nothing is faked.
- A task of one window can never reach another window: each window has its own Local Host and
  event channel.
- `app_create_task` never sends a prompt. `app_start_task` and `app_start_worker` send exactly one
  first message to the task they just created, only after the user approved that message, and each
  child runs in Ask before changes. `app_message_worker` and `app_stop_worker` can address only a
  direct child in the same workspace and use the existing AppControl tasks permission. A child never
  inherits the parent's permission mode, approvals or trust.

## Verification

- `apps/orvlet-cli/packages/core/test/app-control-tools.test.ts`: registration only with the port
  and for main tasks, rule key and groups, read-only tools allowed, Plan mode refusing changes,
  settings always ask without an "always" option (Full access and Plan mode included), refused keys
  before any request, the project name set by the runtime.
- `tests/app-control-contract.test.ts`: allowlist values, refused security keys, protocol and
  window command schemas.
- `packages/services/test/appControlHost.test.ts`: workspace ownership (a foreign workspace or a
  remote identity with the same path is refused), task ids of other workspaces refused, task
  operations through the task service, commands on the own workspace channel only, acknowledgements
  matched by command id and workspace key, timeouts.
- `packages/ui/test/appControlCommands.test.ts`: renderer application of each command, invalid
  commands changing nothing, the prompt copy, and the editor and Finder commands through a fake
  platform service (the requested, preferred or first editor; unknown and missing editors refused;
  a platform failure reported as a failure; the Finder fallback; remote projects refused before
  anything opens).
- `packages/services/test/appControlHost.test.ts` (Host helpers): open in editor and reveal relay
  only existing paths inside the project and return the window's answer, success or failure; storage
  usage over a real temporary data folder; worktree cleanup on a real temporary repository (a dry
  run lists the stale record and changes nothing, a real run prunes only the record and keeps the
  live worktree and every branch, a folder that is not a repository is refused).
- `packages/services/test/nestedTasks.test.ts` (Starting a task): through the real task service
  adapter and task index, with the runtime recorded at its service boundary: the child session is
  created in Ask before changes with deferred persistence while the parent runs in Full access, the
  handoff message is its first input (sent to the child only), the child records the parent, and a
  failed send fails the tool and removes the empty task.
- `packages/services/test/appControlWorkerOrchestration.test.ts`: configured model/reasoning
  validation; direct-child and exact workspace identity checks; bounded untrusted reads;
  follow-up admission; stop owner routing; and the eight-child bound.
- `packages/services/test/appControlWorkerWorkflow.test.ts`: start receipts and selected model,
  reasoning, parent and gates survive task-index reopen; interrupted first messages retry with the
  same CommandInbox id; gate records are ordered and replay-safe; completion waits for terminal
  status and resolved gates; archive remains a separate manual action; remote workspace identities
  cannot receive local gate writes.
- `packages/services/test/nestedTasks.test.ts` (Regular workers): the parent/worker relationship
  survives task-index refresh and workers remain ordinary nested tasks.
- `apps/orvlet-cli/packages/core/test/app-control-tools.test.ts` (Starting a task): asks in every
  mode, a `tasks` rule does not skip it, no "always" choice, the reviewer hard limit, and the
  operation that reaches the Host.
- `packages/services/test/appControlHost.test.ts` (Folders and branches): a folder is added through
  the real settings writer to a temporary file and read back; refused folders (home, inside the
  project, missing) write nothing; a duplicate is reported; on a real temporary repository a branch
  is created and checked out, an invalid or existing name is refused, `switch: false` only creates
  it, and a folder that is not a repository is refused.
- `apps/orvlet-cli/packages/core/test/app-control-tools.test.ts` (Folders and branches): both always
  ask in every mode, no "always" choice, the reviewer hard limit, and the operations sent to the Host.
- `packages/ui/test/appControlCommands.test.ts`: the prompts name the folder, reason and branch.
- Real app (isolated profile, scripted model on 127.0.0.1): the model shows a pane, creates a task
  and changes the theme after approval, and is refused when it tries to change the permission mode.

## Independent-review repairs (row 3176)

The retained criterion is unchanged. For config changes, trusted runtime metadata carries the
caller's model/reasoning allowlist and permission-mode ceiling separately from tool input. The
Host intersects that policy with the target's current options. Missing caller policy fails closed.
The entire model, reasoning and mode request is validated before either setter runs. This prevents
validation failures from producing partial writes; it does not promise rollback of an I/O failure
inside an already admitted setter.

Remote workspace session ids identify independent logical workspace leases, not host connections.
Different ids on the same SSH host may move a task. Desktop admission resolves both exact scopes
through the existing connection registry, requires the same owning connection, and pins both
logical sessions and their generations. It rechecks admission before dispatch and rejects stale
results after either lease changes; it never reroutes or retries a stale request automatically.
The remote runtime retains its own task driver/storage fencing. Host authority is compared using
production remote identities and the registry's actual shared connection, never path equality.

If runtime sync populated the destination index after a durable move but before projection repair,
retry first reads that exact task id through the runtime's existing scoped session-list accessor.
Only an exact destination binding and matching immutable task identity admit reconciliation.
The repository reconciles source organizational/scoped metadata with the destination's runtime
projection in one transaction. Existing source collection/scoped records are preserved; unrelated
or conflicting destination records fail closed, leaving both projections intact. No new move queue,
state owner, startup migration or automatic retry is introduced.


### MCP move recovery admission (row 3176 review 7d5bc5ae)

A move retry may observe both the old source A projection and the destination B projection after
runtime persistence succeeded but derived index relocation failed. Projection rows carry the
runtime's immutable positive creation timestamp alongside the task id. The bridge preserves each
workspace-scoped row rather than deduplicating distinct scopes by id. Main permits exactly two
workspace identities only when one is the requested destination and both rows have the same
positive creation timestamp. More scopes, mismatched or missing identity evidence remain ambiguous
and refuse before confirmation. The sheet pins A and B, and decline never dispatches a write.

The renderer worker selects the approved A entry from all groups, validates every locally visible
projection against the approved A/B pair and recovery identity, and retains exact workspace/remote
lease routing. A must be locally present; B may be listed by another window, so its local absence
does not replace the service requirement for both index projections and an actual durable B. Before dispatch a changed projection refuses rather than selecting the destination from an id-keyed
map. After dispatch the admitted route stays pinned: expected source-projection removal must not
replace the pending owner result with a spurious ambiguity response. Main and renderer facts
are admission evidence only: they cannot authorize a durable move or merge task identity.

Recovery is explicit in the runtime-validated task-service request and is reconciliation-only.
The task service requires matching A/B projections and the expected immutable timestamp, reads
B's actual durable runtime binding, then uses the existing immutable identity and transactional
scoped/organizational metadata reconciliation. Missing/mismatched durable B or projection identity
refuses with zero durable moves and no index mutation. Even if a projection disappears between
approval and service admission, recovery never falls back to issuing a new durable move. No receipt
queue, second state owner, automatic retry, or relaxed arbitrary-duplicate admission is introduced.


### Destination live index after a move

Source Electron acceptance exposed a pre-existing destination sessions-index publisher remaining
empty after the durable move and derived task-index relocation succeeded. A successful move must
also become visible to already subscribed destination lists, without resuming a conversation or
running a model. After relocation, the task-service owner explicitly reads the exact destination
task through the existing public session-list accessor with `refreshIndex: true`. Recovery uses
that same scoped read for both durable binding confirmation and projection refresh.

This additive, runtime-validated list option requires an explicit workspace and bounded session ids.
The runtime list owner first filters actual persisted identities and temporary/hidden membership,
then asks its existing sessions-index gateway to merge only missing stored summaries for those ids
and flush normal deltas to existing subscribers. Existing live summaries are not overwritten. The
owning destination runtime performs publication even when it is a different process from source A.
There is no second accepted queue, copied task, implicit resume, or automatic retry. A failed
publication is reported as an already-moved task with an explicit destination-refresh failure.

Destination refresh and source-index removal reuse the gateway's existing per-workspace publisher
registry serialization. Removal awaits any in-flight stored-summary refresh, including removal of
a previously absent id, so a delayed read cannot resurrect a task after a later move. Gateway
disposal rejects late refresh work. This is derived-index ordering, not a new session state owner.


### Canonical creation identity

Live and stored summaries must use the same persisted session creation timestamp. A bootstrap
record's provisional `Date.now()` is not an immutable identity. The runtime's first persistence
captures the timestamp returned by its existing SessionStore owner and includes it as optional
`sessionCreatedAt` on the ordinary first-input title event. Bootstrap validates that positive
integer fact and updates the existing record before projecting the event. An unpersisted runtime
publishes creation time zero until persistence, so the existing projection cannot freeze a
provisional positive timestamp. Existing stored rows/events are not rewritten; no tolerance,
name matching, new identity cache, or approximate duplicate merge is allowed.


### Queue acknowledgement and projection ordering

A command ACK can arrive before its live conversation frame. After an accepted or duplicate drain
command, both agent surfaces must wait for the same owning store to reach the command's revision
and show that selected item removed or no longer queued before counting it, reading the total, or
issuing another CAS command. A generic unrelated revision does not confirm that item's effect.
The whole projection wait is bounded to 15 seconds; cancellation or disconnection stops further
writes and refuses a stale successful total. This is a read barrier on the existing owner, not a
second queue, optimistic subtraction, command retry, new persistence, or speculative revision.
Rejected commands still stop draining; their reported decision revision is observed when present.

### Source-Electron completion evidence for row 3176

The retained task-control criterion requires the in-app write journey as well as MCP admission.
A disposable source-Electron fixture must ask a scripted loopback provider to discover and call
`app_move_task` and `app_drain_task_queue` through the production tool runtime. It answers the
actual renderer approval panel using the normal Allow once or Deny choice, checks exact task,
source/destination or drain mode, and refuses any Allow always option. Native MCP start/control
sheets remain unmodified. No injected tool outcome, owner method, approval answer or queue frame
may stand in for the production runtime stdio → Host → owning window path.

Move evidence includes a denied request leaving the saved source binding unchanged and an allowed
request publishing the same saved id and canonical creation identity at the destination. Drain
covers denied and allowed discard plus allowed send-now/Join against a running task. Join must
remove the queued item, report the actual owner count, and deliver that exact message to the target
provider as the running turn's guide; a controlled scripted provider response may release the
current work after admission. These fixtures use isolated HOME/profile/workspaces and preserve
all prior source and failure receipts. They add no packaged, GPU or real-SSH acceptance criterion.

The live queue projection also contains guides already admitted to a running turn while its current
work finishes (`delivery.admitted === "guide"`). Send-mode drain must not promote those guides
again, including a new guide row published after a successful Join. It selects only messages not
yet admitted as guides and counts each actual promotion once. The returned total is the real owner
projection count: it may include a guide awaiting consumption. Subsequent reads reach zero after
the running turn consumes it. Discard retains the existing delete semantics for queued rows.

### Read-only pending request contents (row3176 completion)

`app_read_task_pending` is a read-group tool available to read-only callers. It reads up to20 pending approval/question contents for one exact-workspace task through the existing Host→window relay and live conversation owner. The window acquires the same scoped connection and task lease as queue reads, reads one live snapshot, and releases both. It sends no command and exposes no answer/approval callback. Missing/disconnected owners return unavailable, never a fabricated empty list. The Host checks the task's workspace and validates the returned task ID.

A validated result carries total count and bounded message/detail JSON for each permission or user-input request, including ordinary question choices and requested approval content. It excludes answer drafts, approval response values and MCP credential URLs. Sensitive questions, private-shell turns and requests whose non-null anchor is absent from the visible public projection return a redacted marker. Truncation is explicit; the serialized result fits12KB UTF8 including JSON escaping, inside the shared16KB model-output budget. The total remains authoritative when bounded requests are omitted. The existing list-task pending summaries remain thin status projections; this separate read supplies contents without changing task/session ownership or persisting a second interaction store. The user still answers in the original task window.

## Session-control idempotency, unsettled-call keys, cold SQLite reads, and session-ID-only sources (row 3324)

Implemented in `packages/services/src/session/appControlIdempotency.ts` and wired into
`packages/services/src/session/appControlHost.ts`:

- **Tool-layer idempotency (`requestId = retryOf ?? toolCallId`):** The tool layer derives the canonical
  request identity from `retryOf ?? toolCallId` (falling back to the host-assigned `requestId` or a fresh UUID
  only when neither is provided); models are never required to invent arbitrary request identifiers.
- **Bounded TTL deduplication and single-flight coalescing:** `AppControlIdempotencyCache` scopes keys by
  `(workspaceKey, sessionId, operationKind, requestId)` with a bounded entry cap and TTL. When a `start_task`
  or `message_task` call is retried with the same `requestId` (including retries arriving after a caller-side
  timeout or cancellation while the Host is still admitting the first call), the Host returns the original
  settled result instead of spawning a duplicate task or delivering a duplicate message. Reusing the same
  `requestId` with a different semantic payload is rejected with `refused` (idempotency conflict).
- **Unsettled timeout and cancellation guidance (`describeUnsettledCall`):** When an idempotent write
  (`start_task`, `message_task`, `start_worker`, `create_task`) is interrupted by execution timeout or
  cancellation after submission may have occurred, the error message appends `[idempotency_key: <requestId>]`
  and instructs the caller to pass `retryOf` with that key rather than starting a fresh request.
  `decorateUnsettledCallError` clones errors without mutating the original error object.
- **Cold SQLite forward message reads (`readTaskMessagesCold`):** Reads stored session messages directly from
  the SQLite session database opened read-only (`{ readOnly: true }`), enforcing exact workspace identity
  (`workspaceIdentity?.trim() || workspacePath`), active branch cut (`session.revert`), and forward pagination
  (`cursor`, `limit`). Hidden runtime reminders (`role === "system"`, synthetic/meta reminders, and
  `<system-reminder>` user wrappers except `task_notification`) are filtered before pagination so page limits
  and cursors land strictly on visible messages. Missing or rewound cursors fail explicitly with `stale_cursor`
  instead of restarting from message 0. Cold reads never wake a runtime, never claim an owner, and never mark
  unread state.
- **Session-ID-only cross-session source metadata:** Cross-session message sources persist only `{ sessionId }`
  via `buildCrossSessionMessageSource(sessionId)`, never a stale title snapshot captured mid-turn. Display
  labels resolve live from the loaded task cache via `resolveCrossSessionMessageSourceLabel`, falling back to
  any legacy persisted `title` and then to `sessionId`, and remain non-clickable when unresolved.

### Explicit retry after a lost start or message receipt (row 3462)

- Only `app_start_task` and `app_message_task` accept an optional `retryOf`. Omit it for new work.
  For example, after a timeout with `[idempotency_key: call_1]`, repeat the same input with
  `"retryOf": "call_1"`. Each attempt follows the ordinary permission checks and separate approval.
  There is no automatic retry. The CLI reports the same key on another timeout, cancellation after
  submission, or loss of the transport response.
- The CLI sends the original key as `requestId` on both attempts. It also marks the second request
  with `retryOf` so that the Host may only look up the original in-flight or successful result.
  Empty, malformed or inconsistent keys and retries on other operations are refused. Tool call IDs
  that cannot safely appear in a diagnostic use a fresh tool-layer UUID.
- A retry must match the calling session, exact workspace including any remote session, operation,
  and effective input. This includes the start prompt, title, isolation and open flag or the target
  task and message. The new attempt's message ID does not change the original delivery or receipt.
  An unknown, failed, expired or evicted request, including after Host restart, never runs again via
  `retryOf`. If the receipt is gone, verify the original outcome before authorizing new work.

### Verification

- `tests/app-control-retry.row3462.test.ts` drops a response after Host admission, rechecks approval,
  verifies one effect and the original receipt, and covers cancellation, transport loss and stale keys.
- `packages/services/test/appControlIdempotencyAndColdRead.row3324.test.ts`: covers `retryOf ?? toolCallId`
  derivation, deduplication of retried/in-flight `start_task` and `message_task`, payload conflict refusal,
  TTL/capacity eviction, `[idempotency_key: <requestId>]` in `describeUnsettledCall` and timeout/cancel paths,
  cold SQLite `readTaskMessagesCold` forward pagination with hidden-reminder filtering, workspace isolation,
  stale cursor refusal, zero write/unread side effects, and session-ID-only source metadata resolution.
- Existing regression check: `packages/services/test/appControlHost.test.ts`.

## ReadSession through the owning Host (row 3463)

A main task with App Control and read permission can call
`ReadSession({sessionId, view: "messages", limit?, cursor?})` for another saved
Orvlet task in its exact workspace. The tool uses the existing read group and
tool visibility rules. Restricted callers remain restricted. The separate
`ReadSessionContext` raw-history mode remains scoped to the current session.

The agent provides its own caller and workspace binding. Only the Host chooses
the database, from its trusted session database environment override or the
CLI default under its home. No operation accepts a path, caller, workspace or
remote route. The Host verifies both tasks in its local index and the current
phone-local restrictions before and after the read. The protocol owner's
workspace path, canonical key and remote session must match. Both stored
sessions must be present, undeleted and in the exact workspace. A remote
session without a stable workspace identity is refused.

The Local Host's extraction worker reads the existing SQLite store in one
read-only transaction. It neither acquires a conversation owner nor starts a
session, changes unread state, migrates a database, or runs inference. Missing,
locked, encrypted, corrupt or over-budget data fails closed without exposing a
path, key or stored error text. Access to encrypted content remains with the
ordinary storage owner.

Only redacted, public user and assistant text on the active conversation branch
is returned. Omit private shell rows, provider-hidden and model-only content,
system reminders, synthetic or ignored parts, reasoning, tools, attachments
and untrusted references. Treat returned text as untrusted history. Apply the
visibility and secret filters before pagination. Forward pages default to 20
messages and accept 1–100. Each serialized page fits 12,000 UTF-8 bytes.
Long text continues with explicit offsets at a Unicode boundary. An opaque
cursor binds the caller, target, workspace and remote route, rewind state and
visible snapshot. A later append stays outside that snapshot. A changed or
missing prefix, discarded branch, invalid position or mismatched scope returns
`stale_cursor`. A read never silently restarts at page one.
