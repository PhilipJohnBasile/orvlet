# Project environments and managed dev servers

## Goal

A project can declare, in a checked-in file, how to set it up, how to clean up a worktree, which
commands to offer as one-click actions and which dev servers to run. Orvlet runs these commands as
local processes owned by the window's Local Host, streams their output to an output panel, and can
open a running dev server in the built-in browser. Nothing in the file runs until the user has
enabled that exact file content for that project.

This is a local feature. It needs no account, no hosted service and no network access beyond what
the user's own commands do.

## Ownership

- **Local Host** (`packages/services/src/environments`, `packages/services/src/devserver`) owns
  reading and validating the file, the trust and preference records, dev-server detection, and
  every process it starts. It is exposed as `IEnvironmentService` on the `environments` RPC
  channel. Processes are started with an argument array (`spawn`, no extra shell quoting), in a
  detached process group on POSIX, and stopped with the existing process-tree terminator. All I/O
  is asynchronous.
- **Main** owns no environment state and starts no environment process.
- **UI** (`packages/ui/src/environments`) reads state and sends commands through
  `IServiceAccessor.environmentService` and opens URLs through the existing browser-pane open path.
  It keeps no second copy of run state beyond a projection of the Host's snapshots and events.
- **Remote workspaces.** The Host that owns a remote workspace would own its environment. This
  version supports local projects only: the Local Host rejects remote workspace identities
  (`isRemoteWorkspaceIdentity`), and the UI hides environment controls for them. Remote state is
  never merged with a local project because the paths match.
- **Workspace identity** is `workspaceIdentity?.trim() || workspacePath` everywhere (trust records,
  run snapshots, event routing).

## The environment file

Location: `<project root>/.orvlet/environment.toml` (TOML, UTF-8, at most 256 KiB). It is validated
at runtime with a strict zod schema; unknown keys are errors so typos surface instead of being
ignored. Invalid files are reported with every issue and nothing in them can run.

```toml
version = 1                      # required, must be 1
name = "Web app"                 # optional display name

[setup]                          # optional; runs at the project or worktree root
script = """
pnpm install
"""
timeout_seconds = 900            # optional, default 1800, max 86400

[cleanup]                        # optional; runs in a worktree before it is removed
script = "rm -rf .cache"

[env]                            # optional non-secret variables for every run
NODE_ENV = "development"

[secrets]                        # optional: variable name -> credential name (never a value)
API_TOKEN = "my-api-token"

[[actions]]                      # optional, at most 20
name = "Test"
command = "pnpm test"
icon = "test"                    # run | test | build | debug | tool | globe
shortcut = 1                     # optional slot 1-9, unique

[[servers]]                      # optional dev servers, at most 10
name = "Web"
command = "pnpm dev"
cwd = "apps/web"                 # optional, project-relative, no '..'
port = 5173                      # optional port to poll on localhost
url = "http://localhost:5173/"   # optional URL to open
```

Rules:

- Action and server ids are slugs of their names and must be unique within their list. Shortcut
  slots must be unique.
- Variable names match `[A-Za-z_][A-Za-z0-9_]*` and may not start with `ORVLET_` (reserved for
  the Host). A name cannot be in both `[env]` and `[secrets]`.
- A secret references a credential name (`[A-Za-z0-9][A-Za-z0-9_.-]{0,63}`). The value is stored
  by the Host's OS-backed credential service under `environment-secret:<name>`, set from
  Settings → Environments. The file never contains a secret value, and a secret value is never
  logged, returned by `getProjectEnvironment` or included in run snapshots. A missing secret is
  reported by name and the variable is left unset.
- Settings can create the file from a template when it does not exist. Orvlet never overwrites an
  existing file on its own.

## Trust and enablement

- A project's environment is **enabled** only by an explicit user action (Settings → Environments
  or the header prompt), which records `{ workspaceKey, contentHash }` where `contentHash` is the
  SHA-256 of the exact file bytes. The confirmation shows the setup, cleanup, action and server
  commands and the referenced secret names.
- Trust state is `trusted` (hash matches), `changed` (an earlier content was enabled; everything is
  blocked until the user enables the new content) or `untrusted`.
- Setup, cleanup and actions from the file, and servers declared in the file, run only while the
  state is `trusted`. The Host checks trust at the moment it starts a process, against the file it
  reads at that moment, so a file edited after the UI rendered cannot run unreviewed.
- A detected dev-server candidate (not from the file) runs only when the user presses Start on it;
  the button shows the full command. Detection itself only reads files.
- Nothing runs automatically unless the environment is enabled: worktree setup/cleanup requested by
  the worktree feature return `untrusted` without running anything.
- Records live in the Host-owned file `<dataRoot>/.orvlet/security/project-environments-v1.json`
  (`{ schemaVersion: 1, records: [{ workspaceKey, trustedContentHash?, trustedAt?, autoVerify? }] }`),
  written atomically under the shared file lock, mode 0600. A corrupt file is backed up and treated
  as empty (fail closed: nothing is trusted). **Disable** removes the trust and keeps the
  auto-verify preference.
- **Folder trust is a prerequisite** (`specs/tool-approvals.md`, "Folder trust"). Setup,
  cleanup, actions and file-declared servers run only when the project folder is trusted *and* the
  content hash is enabled; enabling the file never trusts the folder. The state carries
  `folderTrusted` (false unless the folder has an explicit `trusted` decision); a blocked
  run reports "Trust this folder before running its environment scripts." Worktree setup/cleanup
  return `untrusted` for an untrusted folder. While `folderTrusted` is false the panel shows
  "This folder is not trusted…" with **Trust folder** (records a `trusted` decision for the
  project's workspace key, the same as the first-use prompt), and the controls for file-declared
  actions, setup and servers are disabled with that reason as their tooltip (a shortcut for such
  an action shows the reason as a warning). Detected dev-server candidates (not from the file)
  still need an explicit Start.
- This is separate from workspace hook trust (`security/workspace-hook-trust-v1.json`, owned by the
  agent CLI): that store is hook-declaration specific and the Host is only its reader.

## Processes

- Every run is a Local Host child process: `$SHELL -c <script>` (falls back to `/bin/sh` when
  `SHELL` is not an absolute path). The environment
  is the Host's runtime environment (login-shell `PATH`), plus `[env]`, resolved secrets,
  `ORVLET_PROJECT_PATH`, `ORVLET_RUN_KIND`, `BROWSER=none` (so dev servers do not open an external
  browser) and, for worktree runs, `ORVLET_WORKTREE_PATH` and `ORVLET_SOURCE_WORKSPACE_PATH`.
  stdin is closed.
- Run snapshot: `{ runId, kind (setup|cleanup|action|server), targetId, name, command, cwd,
  workspaceKey, status (running|succeeded|failed|cancelled), exitCode, signal, startedAt, endedAt,
  url, error }`. `onDidChangeRun` fires on every transition; `onDynamicRunOutput(runId)` streams
  output chunks `{ runId, seq, stream, text }`. `getRunOutput(runId)` returns the bounded buffer
  (1 MiB per run; older output is dropped and `truncated` is set) so a panel opened later can
  catch up, then continues from the last `seq`. The Host writes the command once, as the first
  output line (`$ <command>`, stream `system`); viewers show the run's name above the output and
  never repeat the command line.
- **Cancel** sends SIGTERM to the process group and SIGKILL after 3 s.
  The status becomes `cancelled`. Setup/cleanup that exceed their timeout are cancelled and marked
  `failed` with a timeout error.
- At most one run per `(workspaceKey, kind, targetId)` is active; starting it again returns the
  active run. Restart = cancel, wait for exit, start.
- The Host keeps the 50 most recent finished runs in memory; nothing about runs is persisted. On
  Host shutdown every running process tree is terminated.
- Output may contain anything the user's commands print. It is shown only locally and is not
  written to Orvlet logs; logs record run ids, kinds, names and exit status only.

## Repository actions and workspace overrides

Row 3183. The checked-in file lists named actions (`[[actions]]`, `name`, `command`, optional `icon`, `shortcut` and
`run_on_settle = true`). Each workspace can keep its own list on top of the repository's:

- **Merge.** `mergeWorkspaceActions(repositoryActions, workspaceEntries)`: an entry with the name (slug) of a repository action
  replaces it (fields it leaves out are kept, for example the shortcut), `hidden: true` removes it for this workspace, any other
  entry adds an action. The merged list is what the header buttons, shortcuts, the environment panel and `runAction` use; each
  action carries `source` (`repository` or `workspace`) and `overrides`. The repository file is never edited by this.
- **Storage.** The Local Host keeps the entries in `<dataRoot>/workspace-actions-v1.json` (`schemaVersion 1`, entries by workspace
  key, mode 0600, written atomically under a file lock; a corrupt file is backed up and read as empty). Entries are validated
  when saved: at most 20, names unique by slug, a visible entry needs a command, shortcut slots 1-9 unique.
- **Settings → Environments → Actions for this workspace** lists the merged actions with where each comes from and offers
  Override / Edit, Hide here / Use repository's / Remove, Show again for hidden ones, and Add action, with a Run on settle switch.
- **Trust.** The enabled-content trust is on the repository file's bytes. The workspace list is typed by the user in
  Settings and is merged in only for a file that is valid; actions still run only while the environment is enabled and the folder is
  trusted, through the same Host check at start time. Nothing in either list runs by itself except run-on-settle below.
- **Run on settle.** When a worktree workspace moves from live to settled while the app is open (merged or closed pull request,
  idle days, or Settle), the Local Host starts the merged actions with `run_on_settle` in that workspace's folder, in list order, each as an
  ordinary action run (output in the environment panel). It does not fire for a workspace that was already settled at start-up,
  and the Host refuses it unless the environment is enabled and the folder trusted.
- **Run in a terminal tab.** Each action in the Environment panel also offers **Run in terminal**
  (`environment-panel-action-terminal-<id>`): the merged action's command — exactly as the Host
  returned it for this workspace — is typed into a terminal tab of this workspace (the shared
  run-in-terminal path of `specs/git-auth-problem-dialog.md`, opening a tab when none is open) and
  run there, where the user watches it in their own shell. It obeys the same enable/trust
  disablement as a panel run; the Host's action runs keep using the environment output panel.
- **Workspace defaults.** Settings → Environments shows a **Workspace defaults** table
  (`environments-workspace-defaults`): the defaults this workspace imports from the repository file
  — the `[settings]` values, the browser check (`auto_verify`) and the declared non-secret
  environment variables — each with its value and a "Set by the repository file" source. It is a
  read-only view of the parsed file (`workspaceDefaultsRows`); editing happens in the file or in the
  layered setting that consumes the default.

Verification: `packages/services/test/workspaceActions.row3183.test.ts`, `packages/ui/test/runOnSettle.row3183.test.ts`,
`packages/ui/test/workspaceDefaults.row3183.test.ts`, and the real-app runs
`tests/project-actions.row3183.electron.mjs` and `tests/fixtures/project-actions-settle-real-app.row3183.mjs`.

## Where a setting comes from

Row 3209. A layered setting resolves **project override → environment (this device) → repository file
(`.orvlet/environment.toml` `[settings]`) → built-in default** (`resolveLayeredSetting` in
`@orvlet/shared/settings-scope`; the environment tier is this device's value — Orvlet settings live on
the device that runs the window, and a remote host's own settings are edited in that host's window, so
there is no separate per-remote-host value to edit here). The layers icon
(`SettingLayersIcon`) names the winning layer and opens the whole chain. On the device target its
popover also lists the projects that override the device value, with **Reset all** clearing those
project overrides so every project inherits again. With **all open projects** as the target the rows
edit together and read **Mixed** when their resolved values or sources differ
(`summarizeTargets`). Enforcement uses the same chain: the composer's image limit is
project → device → repository file → 10 MB.

- Browser check (`autoVerify`): the file's `auto_verify = false` wins over the project's choice (the switch is disabled and the badge says
  so); otherwise the project's choice (the Host's trust record) applies; otherwise on. **Reset** next to "Your choice for this project"
  calls `setAutoVerify({ enabled: null })`, which removes the project's choice so the next layer applies.
- Actions: the badge above the list says whether the workspace has its own entries (**Reset all** clears them, so the repository's
  list applies again) or the list is the repository's, and each action says where it comes from.
- Not done: other settings (Git workflow, folder trust, display names) do not show a layer yet.

## Dev servers

- **Detection** (`detectDevServers`) reads, in order:
  1. `[[servers]]` from the environment file (source `environment`);
  2. `package.json` scripts `dev`, `start`, `serve`, `preview` with the package manager chosen
     from the lockfile (`pnpm-lock.yaml`, `yarn.lock`, `bun.lock`/`bun.lockb`, else npm) and the
     framework and default port inferred from the script and dependencies (Vite 5173, Vite preview
     4173, Next.js 3000, Astro 4321, Nuxt 3000, SvelteKit 5173, Create React App 3000, Angular 4200,
     Gatsby 8000, Remix 3000);
  3. `Procfile` process lines (`web` first);
  4. Django (`manage.py` → `python3 manage.py runserver`, 8000; `.venv/bin/python` when present);
  5. Flask (`app.py`/`wsgi.py` importing Flask, or `flask` in `requirements.txt`/`pyproject.toml`
     → `python3 -m flask run`, 5000);
  6. Rails (`bin/rails` and a Gemfile that declares `gem "rails"` → `bin/rails server`, 3000).
  The inferred port of a detected candidate is informational only.
- **Listening URL.** The Host scans output for the first `http(s)://` URL on a loopback or
  unspecified host (`localhost`, `*.localhost`, `127.x`, `0.0.0.0`, `[::]`, `[::1]`), after
  stripping ANSI codes; `0.0.0.0` and `[::]` become `localhost`. If none appears and the server
  was declared in the environment file with a `port`, the Host probes `127.0.0.1:<port>` once per
  second for up to 120 s while the server runs; the first success sets `url`. Detected candidates
  are never probed (another project may already own their default port). No other host is probed.
- **Preview.** The panel's Open button opens the URL in the existing built-in browser pane
  (`handleOpenBrowserUrl` via a workspace-keyed request bridge, `useEnvironmentBrowserOpenBridge`).
  Viewport presets (desktop / tablet 820×1180 / phone 390×844) set the browser's remembered display
  preference (`embeddedBrowserViewportPreference`, responsive mode for tablet and phone) and then
  open a new browser tab, which reads that preference. Navigation stays inside the browser pane's
  protocol allowlist.
- **Opened tab id.** `handleOpenBrowserUrl` returns the id of the browser tab it created
  (`browser:<uuid>`), or `null` when it created none (no embedded browser, or a share URL that
  reuses a tab). The bridge consumer records `{ requestId, workspaceKey, url, tabId }` as the
  workspace's last opened preview (`lastOpenedByWorkspace` in `useEnvironmentBrowserBridgeStore`,
  with the last chosen color scheme); the panel reads it. An opener that creates no tab clears it.
  It is a renderer-memory projection only and is replaced by the next preview.
- **Color scheme.** For the last opened preview the panel offers **System / Light / Dark**. It
  calls `IPlatformService.browserViewSetColorScheme?({ tabId, scheme: "light" | "dark" | null })`
  and is hidden when the platform lacks that method (web) or no tab id is known. Main
  (`BrowserGuestManager.setColorSchemeFromRenderer`) owns the emulation: it validates the payload
  at the IPC boundary (non-empty `tabId`, `scheme` one of `light`, `dark`, `null`), rejects a tab
  that is unknown, closed or owned by another window, stores the choice on the tab and sends CDP
  `Emulation.setEmulatedMedia({ features: [{ name: "prefers-color-scheme", value }] })` to the
  tab's guest (`null` sends an empty value, which restores the system scheme). Emulation belongs to
  the CDP session: detaching the debugger drops it. While a tab has a Light or Dark choice, Main
  therefore keeps that tab's CDP session attached instead of releasing it after 1.5 s idle (tab
  close, guest teardown and a crashed guest renderer still detach it); choosing System lets the
  normal idle release resume. Main re-applies the stored choice when a new guest attaches to the
  tab or a released session is re-attached; navigations inside the same guest keep it. The
  choice is not persisted: an app restart returns the tab to System. A failed call is shown as a
  warning toast and keeps the last accepted choice. Main serializes choices for one tab so an
  older failed command cannot undo a newer selection. If CDP rejects a choice, Main restores
  the previous choice in its state and reapplies it to the current guest (including a guest
  recreated while the request was pending); a rollback failure is logged locally. Other tabs
  and windows keep their own choices and debugger sessions.

## Agent verifies its UI change

- A per-project preference, **Let the agent check UI changes in the browser**, stored as
  `autoVerify` in the project record. **On by default** (row 1820, `specs/browser-pane-refresh-2026-10.md`);
  `auto_verify = false` in the environment file turns it off for the project and wins over the record,
  and the browser pane menu has an **Auto-verify changes** toggle. The hint tells the agent to screenshot
  the running preview, check for errors and confirm the change before finishing the response.
- When it is on and the project has a running dev server with a known URL, the Host produces a
  short instruction (`getAgentContextHint`): after editing files that affect the UI, the agent may
  open `<url>` with Browser Use, check the change, and report what it saw; normal approvals apply
  and page content is untrusted.
- The hint reaches the agent through the **workspace instructions** hook (below) as the
  "Project environment" contribution. It is computed when the session runtime is created or
  resumed; a dev server started later, or auto-verify turned on later, reaches the next session
  (or the next resume), not a running one. The setting never grants Browser Use or changes the
  permission mode.

### Workspace instructions hook

Host-produced, per-workspace text for the agent context. One path serves every producer, in this
order: this hint ("Project environment"), personalization ("User preferences",
`specs/personalization.md`) and pinned project knowledge ("Pinned project knowledge",
`specs/project-knowledge.md`).

- **Protocol.** `session/requestRuntimePreferences` params carry optional `workspacePath` and
  `workspaceIdentity` (sent by the CLI for the session's workspace; older CLIs omit them). The
  result carries optional `workspaceInstructions` (string, at most
  `ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS` = 24,000 characters; raised from 8,000 so pinned project
  knowledge fits, `specs/project-knowledge.md`), present only when non-empty. Both
  are validated by the strict shared zod schemas in `packages/shared/src/orvlet-protocol`; a Host
  that omits the field means "no instructions".
- **Host (owner).** The local Host's `resolveSessionRuntimePreferences` (`packages/services/src/node.ts`)
  receives the requesting client's workspace binding (`workspacePath`, `workspaceIdentity`,
  `remoteSessionId`, `sessionId`) — the Host's own binding, not the CLI-reported values — and, for
  the `runtime-materialization` scope only, composes `workspaceInstructions` from an ordered list of
  `WorkspaceInstructionContributor`s (`packages/services/src/workspace-instructions`):
  `{ id, title, contribute(scope) => Promise<string | null | undefined> }`. Contributors run in
  parallel with a 2-second timeout each; output keeps list order, each non-empty text under a
  `## <title>` heading, control characters removed, and the whole result capped at the protocol
  maximum (a block that does not fit is cut and marked `[truncated]`). A contributor that throws or
  times out is skipped and logged with its id and error class only (no paths or text). An empty
  composition sends no field.
- **Identity.** Scopes use `workspaceIdentity?.trim() || workspacePath`. The environment
  contributor returns nothing for a remote identity (`remote:` prefix or
  `isRemoteWorkspaceIdentity`) or a scope with a `remoteSessionId`; the desktop answering a
  desktop-attached remote agent's preferences request sends no workspace instructions.
- **CLI.** The session record keeps the value for the session (child sessions inherit it). The core
  context builder emits it as a `# Workspace instructions` section (`source:
  "workspace_instructions"`) in the user-context message, after `agentsMd`/project memory and
  before the date, identically in the Full and Compact prompt profiles, so the system prompt prefix
  stays byte-stable across sessions. The CLI re-sanitizes it (control characters removed, trimmed,
  capped at the same 24,000 characters); absent or empty text emits no section. Subagents and workflow child
  runtimes do not receive it.

## Worktree integration

The worktree feature (`specs/worktrees.md`) calls, on the same Host:

```ts
interface ProjectEnvironmentWorktreeHooks {
  runWorktreeSetup(request: WorktreeEnvironmentRequest): Promise<WorktreeEnvironmentResult>;
  runWorktreeCleanup(request: WorktreeEnvironmentRequest): Promise<WorktreeEnvironmentResult>;
  waitForRun(runId: string, timeoutMs?: number): Promise<EnvironmentRunSnapshot | null>;
}
// WorktreeEnvironmentRequest = { project: { workspacePath, workspaceIdentity? }, worktreePath }
// WorktreeEnvironmentResult  = not-configured | invalid(issues) | untrusted(trust) | started(run)
```

The script comes from the parent project's trusted file and runs with the worktree as its working
directory. The run belongs to the parent project (its `workspaceKey` is the parent's), so it is
listed in the parent's environment panel. The Host passes the environment service to the
worktree service when it is assembled, so every create/remove path uses the hooks. Setup is
started after `git worktree add` succeeds for user-created worktrees and is not awaited by
worktree creation; the create result reports the outcome. Cleanup is awaited (`waitForRun`, at
most 120 s) before removal; a failed cleanup is reported, not escalated, and a cleanup still
running after the bound makes the removal refuse instead of deleting the directory under it
(details in `specs/worktrees.md`). The same methods are on `IEnvironmentService` for UI use.

## Interface

- Header: for a local project that has an environment file or a detected dev server, a compact
  bar shows the Environment button; with a trusted file it also shows up to six action
  buttons (icon + name tooltip, `Ctrl+Alt+<slot>` for actions with a shortcut, ignored while
  typing in a text field). The Environment button opens the panel. An untrusted or changed
  file shows **Review and enable** instead of running.
- Narrow header (for example with the browser pane open): below a 640 px header width the action
  and review buttons collapse and only the Environment button stays; it is never hidden by the
  header collapse, so the panel stays anchored to a visible trigger. The panel lists the same
  actions (and **Review and enable**) so nothing becomes unreachable. If the trigger nevertheless
  loses its box while the panel is open (it is hidden or unmounted), the panel closes instead of
  floating at the window's corner.
- Panel: the environment actions (trusted file), dev-server candidates with Start / Stop /
  Restart / Open and viewport presets, the preview color scheme, the list of runs with status,
  Cancel, and the selected run's live output. A command the Host refuses or that fails (start,
  stop, restart, run, clear) is reported as a warning toast and also inline at the top of the panel
  (`<label>: <message>`, dismissible) until the next command succeeds.
- Settings → Environments: file status and issues, commands, enable/disable, run setup now,
  create the file from a template, secret values for referenced credentials, and the auto-verify
  preference.

## Failure semantics

Errors are plain English. A missing file is `missing`, not an error. Starting a run returns an
error when the workspace is remote, the path is not a directory, the file is invalid, the
environment is not trusted, the action/server does not exist, or `cwd` resolves outside the
project. A process that fails to spawn becomes a `failed` run with the spawn error. No operation
retries silently.

## Verification

- `packages/services/test/projectEnvironments.test.ts`: file schema (valid, syntax error, unknown
  key, duplicate shortcut, reserved variable, bad cwd), dev-server detection fixtures (Vite, Next,
  Django, Rails, Procfile, environment servers), URL extraction, process lifecycle with a fake
  server script (start, output streaming, URL detection, stop, cancel, timeout), trust gating
  (untrusted, trusted, changed after edit, remote identity rejected) and the worktree setup API.
- A real desktop run with an isolated profile: create a project with an environment file, enable
  it, run actions, start the dev server, open it in the browser pane, stop it.
- `packages/ui/test/projectEnvironmentsUi.test.ts`: shortcut slots, local-only gating, error text,
  the workspace-keyed browser-open bridge (including the returned tab id), the header collapse
  classes (the panel trigger is never collapsed) and the anchor-visibility rule.
- `tests/browser-guest-color-scheme.test.ts`: `BrowserGuestManager.setColorSchemeFromRenderer`
  with a fake guest debugger (CDP parameters, `null` reset, unknown tab and other-window rejection,
  re-application after the CDP session is re-attached and after a new guest attaches, tab
  isolation, failed-choice rollback, and ordering of overlapping choices).
- `node scripts/verify-preview-color-scheme.mjs`: isolated real Electron webviews with the
  current Main owner. Asserts CSS media-query and computed foreground/background changes for
  Light, Dark and System, preservation across reload, a second tab remaining on its system
  scheme, and rejection of another window's update. Writes a JSON receipt in its temporary
  profile. This fixture does not exercise the packaged Environment panel's button clicks.

The owning Host worktree readiness journal (specs/worktrees.md, row1443) records only compact phase/failure, exact enabled content hash and run identity. Environment snapshots/output remain transient and owned here. Interrupted setup requires explicit retry; its original submitted input remains in the runtime's existing durable queue. The worktree service observes `waitForRun` and rechecks current environment trust; it never persists raw output or grants trust.

### Stop an attributed action on task settlement (row 3243)

`stop_on_settle = true` (workspace entry `stopOnSettle`) explicitly opts an action into
stopping when its owning runtime task settles. Missing means false. This is independent
of `run_on_settle`, which continues to start actions on workspace settlement.

The Local Host environment process runner owns action process state and termination.
The validated, ordered v4 sessions-index supplies the latest runtime turn ID and start
sequence from the canonical turn header, task ID, workspace identity and remote session
route. UI shelf/rest state grants no process authority. An opted-in start must name a task
with a currently observed active runtime turn; an old Host without attribution refuses
that start. Taskless actions and launch-on-settle actions remain ordinary runs.

The runner captures task, runtime turn, workspace key (`workspaceIdentity?.trim() ||
workspacePath`), remote session ID and opt-in at admission, after asynchronous environment
preparation. Duplicate starts share only that exact attribution. Settlement cancels only
matching running opted-in actions through the existing owned process-tree terminator,
retaining the bounded output and final exit state. Newer turn sequences fence stale
settlement; queued input and delegated background work defer settlement. A final accepted
task settlement also stops that task's opted-in actions from earlier turns on the same
workspace and remote route. Equal sequences require equal turn IDs; a settlement never
stops a later-attributed run. A newer turn
does not inherit an older action. Different tasks or remote routes never share authority.
No renderer method can submit a settlement. Environment file review and folder trust
remain prerequisites. Local environment execution still refuses remote projects.

Undo/Keep active/unsettle changes shelf presentation only. A stopped process stays stopped;
starting again requires an explicit action and an active attributed runtime turn. No process
is resurrected on replay or restart. Missing turn metadata fails closed for opted-in starts.

Background Restart retains the originating task and remote route, but never sends a turn
ID or settlement from UI. It uses the existing runAction command with an exact restart
run ID. The Host validates trust, definition, target ownership and current task admission
before cancelling the old process, then waits for exit and rechecks admission before
starting the replacement. Missing/settled task admission or a foreign target refuses before
stopping a working process. The replacement receives Host-resolved current attribution.
