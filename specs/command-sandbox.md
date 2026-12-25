# Command sandbox

## Goal

Shell commands that the agent runs through the Bash tool can be confined by the operating system, so
that a project can let the agent work inside its folder without granting it the whole account. The
sandbox is a local, user-chosen boundary. It never replaces tool approvals, project rules, plan
mode, or the Full access confirmation; it adds a second, OS-enforced layer beneath them.

`orvlet sandbox` also runs an explicit user-selected command through the same OS profile and path
builder (`specs/cli-sandbox.md`). It defaults independently to read-only and network off, accepts
literal executable arguments, and refuses to run when enforcement is unavailable. The saved
agent-policy defaults and unavailable-platform fallback below apply to the agent, not that command.

## Modes

Each project has a mode, and there is a global default for projects without their own choice.

| Mode | id | Writes | Reads | Network |
| --- | --- | --- | --- | --- |
| Read only | `read-only` | Temporary folders only (see below) | Everything the user can read | Per network setting |
| Workspace write | `workspace-write` | The project folder, its Git directories, temporary folders and the tool cache folders listed below | Everything the user can read | Per network setting |
| Full access (no sandbox) | `full-access` | Unrestricted (the behavior before this feature) | Unrestricted | Unrestricted |

- Network is `off`, `allowlist` or `on`. It applies only to `read-only` and `workspace-write`. `off`
  denies every socket, including DNS, loopback and Unix-domain sockets (so a sandboxed command
  cannot reach the Docker socket, `ssh-agent` or a local server). `on` allows all network access.
  `allowlist` sends HTTP and HTTPS through a local filtering proxy and allows only the hosts listed
  for the project (see "Network allowlist" below).
- The default for every project, and the global default, is `full-access`, network `on`, and
  automatic approval off. Existing users therefore see no change until they choose a mode.
- Reads are not restricted. The sandbox protects against unwanted writes and network use; it does
  not make secrets in readable files private from the command.

## Settings storage and ownership

- The settings live in the user-level file `~/.orvlet/cli/command-sandbox.json` on the machine
  where the agent runs (for a remote workspace, the remote host). The file format is defined once,
  with runtime validation, in `packages/shared/src/command-sandbox.ts`:
  `{ "version": 1, "default"?: Policy, "projects"?: { "<project identity>": Policy },
  "permissionProfiles"?: { "<id>": Profile }, "shell"?: { "path": "<absolute path>" } }` with
  `Policy = { mode, network, autoApprove, extraWritableRoots?, allowedDomains?, networkPresets?,
  environment?, profile? }`. `environment` is the shell environment policy
  (`specs/shell-environment-policy.md`); `profile` records the permission profile a project policy
  was applied from, and `permissionProfiles` holds the user's named profiles
  (`specs/permission-profiles.md`).
- VM isolation (`specs/isolated-vm-workspace-v153-row-736.md`): an optional top-level
  `"isolatedVm": { "runnerPath", "kernelPath", "initialRamdiskPath" }` names the user's local VM
  resources, and an optional Policy field `"isolation": "host" | "vm"` moves the project's Bash and
  TerminalStart commands into a local Linux VM. Absent means `host` (the behavior described here);
  a permission profile never changes `isolation`.
- The project key is the project identity `workspaceIdentity?.trim() || workspacePath`. A worktree
  task has its own identity (`specs/worktrees.md`) and therefore uses the global default unless the
  user sets its own mode. A path alone never matches a remote identity.
- Project configuration files inside a repository (`.orvlet/config.json` and the like) cannot set or
  weaken the sandbox. Only this user-level file is read.
- The Host writes the file through `ISystemService.getCommandSandboxSettings` /
  `setCommandSandboxSettings` (workspace-scoped services, so a remote workspace writes the remote
  host's file). Writes are atomic (temporary file + rename). An invalid file is reported and the
  agent falls back to `full-access` with a visible status (it never guesses a weaker or stronger
  mode than the user wrote); the UI shows the error and never overwrites an invalid file silently.
- The agent re-reads the file (asynchronously, keyed by modification time, size and inode) before
  each Bash permission check and each Bash execution, so a change applies to the next command
  without a restart. A task started with a permission profile (`specs/permission-profiles.md`)
  uses that profile's snapshot instead of the project's mode, network, hosts, extra writable
  folders and automatic approval (source `task`); everything else still comes from the file. Inside a sandboxed command the variable `ORVLET_COMMAND_SANDBOX` holds the
  mode.

## Selected shell

Ledger row 1024. The Bash tool normally auto-detects `bash` or `zsh` from `SHELL`, `PATH` and fixed
system folders. The optional `shell` field of the settings file (`{ "shell": { "path": "/bin/zsh" } }`)
selects one explicitly.

- Only an absolute path whose last segment is `bash` or `zsh` is accepted. Anything else (a relative
  name, PowerShell, `wsl`, `fish`, `sh`, a Windows path) makes the file invalid, reported like any
  other schema error; it is never translated into another shell.
- The selection is user-level (this file only; repository configuration cannot set it), is read on
  every Bash command alongside the sandbox policy, and is the only shell state kept across restarts.
  Removing the field returns to auto-detection, including for a resumed session whose snapshot
  carried the earlier selection.
- The selected shell receives the exact command text; argv, exit code, stdout, stderr and the working
  folder pass through it and the sandbox unchanged. The shell environment policy
  (`specs/shell-environment-policy.md`) and the sandbox policy apply to it as to an auto-detected
  shell, and the sandbox wraps the final shell argv.
- If the selected path is missing or not executable, the command is refused with an actionable
  message and nothing runs; Orvlet never falls back to another shell for a user's choice. If the
  sandbox is required but unavailable, the command is refused as before.
- Remote hosts: the file is the remote host's own (see "Settings storage and ownership"), so a remote
  workspace uses the shell, sandbox policy and approval policy stored on that host; nothing is copied
  from the local machine. A policy keyed by the bare path never applies to a remote identity.
  `tests/shell-routing-remote-loopback.row1024.test.ts` checks that a real SSH session to a loopback
  sshd produces results identical to the local run (shell, argv, exit, output, environment policy,
  sandbox denials, auto-approval decisions).
- Not covered: a Settings control for the field (edit the file), and non-POSIX shells.

Executed (2026-10-13, macOS 27, real `/bin/zsh`, `/bin/bash`, `sandbox-exec`):
`apps/orvlet-cli/packages/adapters/test/sandbox/selected-shell-routing-row1024.test.ts` (7 tests) with
`sandbox-macos.test.ts` and `sandbox-units.test.ts` (19 tests). Not run: a remote workspace host
(the approval policy has no shell input, but no SSH host was exercised) and Linux bubblewrap.

## Enforcement

- **macOS**: `/usr/bin/sandbox-exec -p <profile>` with a Seatbelt (SBPL) profile generated per
  command by `apps/orvlet-cli/packages/adapters/src/sandbox/seatbelt-profile.ts`. `sandbox-exec` is
  documented as deprecated but is present and enforcing on macOS 27 (verified on build 26A428);
  Apple's App Sandbox requires signed entitlements per executable and cannot confine arbitrary
  child processes. The profile starts from `(deny default)` and allows: process fork/exec, signals
  and process info inside the same sandbox, all file reads, terminal ioctls and pseudo-terminals,
  `sysctl` reads, POSIX shared memory/semaphores, a short list of Mach services needed by ordinary
  command-line tools (directory services, notifications, logging, preferences, FSEvents), and writes
  to the paths below. It does not allow LaunchServices, Apple Events or `launchctl`, so `open`,
  `osascript` to other applications, and job submission cannot start work outside the sandbox. With
  network on it additionally allows `network*` and the DNS, trust-evaluation and keychain services
  that TLS clients need. Last, in every mode, the profile denies reads, writes and Unix-socket
  connections for the terminal host's private folder (`orvlet-th-<uid>-<hash>` in the temporary
  folder, `specs/persistent-terminals.md`), whose token and socket would otherwise let a
  sandboxed command start an unsandboxed shell, and, just before it, for kept provider hosts'
  folders (`run/provider-hosts` under the settings folder and `orvlet-provider-<16 hex>` in the
  temporary folder, `specs/persistent-provider-hosts.md`), whose attach record and socket hand out
  the Orvlet Engine's token.
- **Linux** (the Linux desktop app and remote workspace hosts reached over SSH): when `bwrap`
  (bubblewrap) is on `PATH`, the command runs under
  `bwrap --ro-bind / / --dev /dev --proc /proc --bind <writable> <writable>… <private state>
  [--unshare-net] --die-with-parent --new-session`. Landlock is not used. Without `bwrap`, commands
  are **not sandboxed** and the status says so. `<private state>`
  (`command-sandbox-spawn/bubblewrap-private-state.ts`) is the Linux counterpart of the Seatbelt
  private-state rules, built from the same `orvletPrivateStateLocations` when the command starts:
  private folders get an empty `tmpfs` and private files (by name prefix, so temporary and backup
  copies too) `/dev/null`; write-protected files, folders and storage areas are bound read-only,
  with the storage subfolders commands may write (or the writable roots inside them, such as a task
  worktree) bound read-write again; folders that may not be replaced are bound onto themselves, so
  renaming or removing them fails. Paths that do not exist when the command starts are not covered.
  The host folders that the Seatbelt profile denies by name get an empty `tmpfs` too, in every mode
  and network setting: every real folder (not a symbolic link) named `orvlet-th-<uid>-<hash>` (the
  terminal host, `specs/persistent-terminals.md`), `orvlet-provider-<hex>` (a kept provider host's
  short socket, `specs/persistent-provider-hosts.md`) or `orvlet-serve-<uid>` (the headless server's
  short socket) directly in `os.tmpdir()`, `/tmp` or `/var/tmp`, and `v2/run/provider-hosts` of
  every storage root, listed asynchronously when the command starts
  (`findBubblewrapHostFolders`). `--unshare-net` does not stop connections to Unix sockets that
  have a file path, so hiding the folder is what keeps their tokens and sockets out of reach. A host
  folder created after the command started (a terminal host first started while a sandboxed
  background command is still running) is not covered.
  On Linux the desktop data folder is `$XDG_CONFIG_HOME` (or `~/.config`)`/Orvlet*`, and the XDG
  autostart and systemd user folders are write-protected like `~/Library/LaunchAgents` on macOS.
  `tests/bubblewrap-private-state.test.ts` runs real bubblewrap when it is installed.
- Any other platform: **not sandboxed**, with a clear status. There is no Windows build.
- When the platform cannot enforce a chosen mode, commands still run (as before), automatic
  approval is disabled, and the status chip and Settings say "Not sandboxed on this system". The
  sandbox is never reported as active when it is not.
- A command that the execution adapter was asked to confine (an enabled sandbox policy that is not
  `dangerouslyDisableSandbox`) whose enforcement is `none` at spawn time is **refused**: the
  execution result fails with "The command sandbox is required for this command but is not available
  on this system; the command was not run." and the command never starts. A confined request is
  never downgraded to an unconfined run at spawn time. Verified by
  `apps/orvlet-cli/packages/adapters/test/sandbox/sandbox-refusal-row-413.test.ts` (platform
  independent; the unavailable case is forced with `commandSandbox.enforcement: "none"`) and by the
  real Seatbelt runs in `sandbox-macos.test.ts`. The bubblewrap containment run in
  `sandbox-linux-runtime-v153-row-558.test.ts` skips without a Linux host with `bwrap` on `PATH`.
- The Bash tool, standalone `orvlet sandbox`, interactive terminal sessions (`specs/interactive-terminals.md`) and
  formatters run after edits (`specs/auto-format.md`) are confined. Stdio MCP servers can be
  sandboxed per server and run under the default-on macOS private-state + `denyRead` guard when
  unsandboxed, and plugin hooks follow the project's sandbox (`specs/mcp-sandbox.md`); editor and
  agent language servers likewise run under the default-on macOS private-state + `denyRead` guard
  (`specs/lsp.md`); the user's own hooks, the Node REPL and plugins' other code are not sandboxed
  by this feature. The shell environment
  policy (`specs/shell-environment-policy.md`), which strips secret-looking inherited variables,
  applies to hooks, stdio MCP servers and language servers as well as to sandboxed commands.

### Writable paths (macOS; Linux uses the same list where the paths exist)

All paths are resolved to their real paths before they are placed in a profile.

- Always (both sandboxed modes): the per-user temporary and cache folders from `os.tmpdir()`
  (`/private/var/folders/…/T` and its sibling `…/C`), `/private/tmp`, `/private/var/tmp`, and the
  device files `/dev/null`, `/dev/zero`, `/dev/tty`, `/dev/ttys*`, `/dev/fd/*`, `/dev/dtracehelper`.
- A request with `privateTemporaryRoot` (a dry run, `specs/command-dry-run.md`; `orvlet sandbox
  --private-tmp`) gets that folder in place of the temporary folders above and of the home tool
  caches below; its `TMPDIR`, `TMP`, `TEMP`, `XDG_CACHE_HOME` and `npm_config_cache` point into it.
- A request with `hiddenPaths` (`orvlet sandbox --hide`, `specs/cli-sandbox.md`) can neither read
  nor write those existing paths: Seatbelt denies `file-read*` and `file-write*` below each, after
  every allow rule; bubblewrap mounts an empty `tmpfs` over a folder and `/dev/null` over a file.
- A multi-folder project's additional folders (`specs/multi-folder-projects.md`) are treated
  exactly like the workspace root in both sandboxed modes: protected in Read only; writable, with
  their Git directories writable and `hooks/` and `config` protected, in Workspace write. They come
  only from the user-level `~/.orvlet/cli/project-folders.json`, re-checked against real paths, and
  never from a repository file.
- Read only additionally protects the workspace root itself, so a project that lives inside a
  temporary folder is still read only.
- Workspace write adds:
  - the workspace root (the task's workspace folder), and any `extraWritableRoots` from the policy;
  - folders outside the project the user allowed for this task or project
    (`specs/tool-approvals.md`, "Files outside the project": task grants and the project's
    `ExternalDirectory` allow rules), read when the command starts;
  - for a Git worktree or a repository whose `.git` is a file, the Git directory it points to and
    its common directory, so `git add`/`commit`/`checkout` work;
  - tool caches under the home folder: `~/.npm`, `~/.cache`, `~/Library/Caches`, `~/Library/pnpm`,
    `~/.local/share/pnpm`, `~/.pnpm-store`, `~/.yarn/berry`, `~/.bun/install/cache`,
    `~/.cargo/registry`, `~/.cargo/git`, `~/go/pkg/mod`, `~/.gradle/caches`, `~/.m2/repository`,
    `~/.node-gyp`, `~/.deno`.
- Protected even in Workspace write (writes denied): `<root>/.git/hooks` and `<root>/.git/config`
  of an existing repository at the workspace root (and of its common Git directory), because a
  sandboxed command could otherwise plant a hook or `core.fsmonitor`/`core.hooksPath` setting that
  later runs outside the sandbox. `git config` and hook installation therefore need an explicit
  re-run without the sandbox. A repository created inside the sandbox (`git init`) is not protected
  until the next command.
- Not writable: the rest of the home folder, including shell start-up files, `~/.ssh`,
  `~/.gitconfig`, `~/.config`, `~/.cargo/bin`, `~/.local/bin`, `~/Library` outside the caches above,
  and every other location.

## Orvlet's private state

Every Seatbelt profile that confines commands (the sandboxed modes and the private-state guard below)
ends with these rules (`packages/shared/src/command-sandbox-spawn/private-state-rules.ts`):

- **Private locations: no read, write or Unix-socket connection.** The headless server folder
  `cli/serve/`; Chronicle's screen memory `chronicle/` (text captured from the screen,
  `specs/chronicle-screen-memory.md`); browser memory `browser-memory/`; the Herd socket folder
  `herd/` (its token and socket can type into the user's terminals, `specs/herd.md`); plugin HTTP
  route discovery folders `v2/run/plugin-routes/` (per-plugin bearer tokens,
  `specs/plugin-surfaces.md`), kept provider host records `v2/run/provider-hosts/` (Orvlet Engine
  attach records and sockets, `specs/persistent-provider-hosts.md`), and kept external-agent keeper
  records `v2/run/agent-keepers/` (leaving `v2/run/ssh-agent/` reachable so Touch ID SSH agent
  forwarding keeps working); in `v2/` every file whose name starts with `credentials.json`,
  `.credentials.json`, `remote-control.json`, `messaging-channels.json` or
  `storage-encryption.json`; every file whose name starts with `cli/command-sandbox.json`,
  `cli/restricted-profile.json` or `cli/security-findings-seal.key` (the security findings ledger's
  seal key and the ledgers' head records, `specs/security-finding-validation.md`); the desktop's MCP
  bridge folder (`<userData>/mcp-bridge`, by default
  `~/Library/Application Support/Orvlet/mcp-bridge`, or the folder of `ORVLET_MCP_BRIDGE_FILE`) and
  its short-socket fallback `orvlet-mcp-<16 hex>`; Apple Foundation Models bridge runtime state
  files (`foundation-models-bridge-*.json` and atomic temporary files in desktop `userData` folders,
  temporary state paths, and any explicit `ORVLET_FOUNDATION_MODELS_STATE_FILE` path, which carry
  the per-process loopback bearer token, `specs/foundation-models-supervision.md`); sensitive
  browser/session state inside desktop `userData` (`~/Library/Application Support/Orvlet*`,
  `$XDG_CONFIG_HOME/Orvlet*`, `ORVLET_DESKTOP_USER_DATA_DIR`) and `sessionData`
  (`<userData>/session`, `ORVLET_DESKTOP_SESSION_DATA_DIR`): `Cookies*`, `Login Data*`,
  `Local State*`, `Network/`, `Partitions/`, `Local Storage/`, `Session Storage/`, `IndexedDB/`,
  `chrome-for-orvlet/`, `browser-password-grants.json*`, `browser-history.json*`, and
  `activity-timeline.json*`; the server's short-socket fallback `orvlet-serve-<uid>`; and kept
  external-agent short-socket folders `orvlet-agent-<16 hex>`. Matching the whole name prefix covers
  the atomic-write temporary files (`.credentials.json.<pid>.….tmp`,
  `command-sandbox.json.<pid>.….tmp`, `foundation-models-bridge-<pid>.json.tmp.…`), lock files and
  `*.corrupt-*.bak` backups, so a command can neither read nor hard-link them. This holds for every
  storage root (`~/.orvlet` and `ORVLET_STORAGE_DIR`).
- **Orvlet's storage areas: readable, never writable.** Every storage root (`~/.orvlet`, the
  `.orvlet` folder of `ORVLET_DATA_BASE_DIR` and of `ORVLET_DESKTOP_HOME_DIR`, and
  `ORVLET_STORAGE_DIR`) and the desktop's data folder (`ORVLET_DESKTOP_USER_DATA_DIR`, and every
  `~/Library/Application Support/Orvlet*` folder, which covers the development and preview builds)
  is denied for write as a whole. This covers, without naming them one by one, every setting that
  starts programs or grants trust later: `cli/config.json` (hooks and MCP servers), `lsp.json`,
  `cli/folder-trust.json`, `cli/project-mcp-approvals.json`, `cli/config-inheritance.json`, the
  approval reviewer's policy (`cli/approval-reviewer.json`, `cli/reviewer-policy.md`), the hardened
  Git repository trust store (`git-repository-trust-v1.json`), hook trust under `cli/security/`, the shell startup scripts and shell snapshots under `cli/exec/` that
  Bash sources, the terminal shell-integration scripts, installed plugins and MCP bundles, the
  refresh lock files of the credential stores, and every temporary, lock and backup file next to
  them. Only these subfolders of a storage root are exempt, each by an explicit exception, because
  commands legitimately write there:
  - `worktrees/`: task worktrees are the agent's project folders (`specs/worktrees.md`); commands run
    and write inside them.
  - `workspace/`: the working folder of conversations without a project
    (`~/.orvlet/workspace/default`); commands run and write inside it.
  - `cli/eval-worktrees/`: the per-run project copies of `orvlet eval`
    (`<cli storage>/eval-worktrees`, `specs/evaluations.md`); the evaluated agent's commands write
    inside them. (`eval-worktrees/` directly in a root covers a storage folder that is itself the CLI
    storage.)
  - `cli/agents/workspaces/`: isolated subagents' disposable project and private Git copies
    (`specs/subagent-isolation.md`). `agents/workspaces/` covers a configured root that is already
    CLI storage. Each child-session container is one task's write unit; sibling agents and the
    parent remain protected by the isolated command's workspace and protected-root rules.
    Isolated commands use a fresh private temporary/cache directory in the child container,
    replacing shared temporary and home cache roots, so later-created siblings remain unwritable.
    This exception does not make the parent `agents/` folder or any other storage writable.
  - `git-checkpoint-index/`: Orvlet's own checkpoint Git, which runs under the guard, writes its
    temporary index there; the files are throwaway index copies that nothing reads as settings or
    code.

  For commands the agent runs, the entries inside them are fixed too: `(deny file-write-unlink …)` on
  `worktrees/<repo>/<task>` and `worktrees/<repo>`, `workspace/<name>`, `cli/eval-worktrees/<run>`
  and `<run>/<n>`, `cli/agents/workspaces/<child>` and `<child>/<project-or-private-git>`
  (also under `agents/workspaces/`), and `git-checkpoint-index/<index>`. A task worktree therefore cannot be renamed,
  removed or replaced by a link (a worktree swapped for a link to the storage root would otherwise
  let file tools write `~/.orvlet/dap.json` through it); files and folders inside a task worktree are
  unaffected. Orvlet creates and removes these entries itself: the checkpoint index and the eval
  copies from its own process outside any sandbox, and task worktrees with its own Git, which runs
  under a guard profile without these entry rules (`createPrivateStateRulesCache({ agentCommands:
  false })`). An agent command cannot remove an Orvlet task worktree; Orvlet's worktree actions do.

  The subfolders themselves get `(deny file-write-create file-write-unlink …)`: a guarded
  command cannot rename, remove or recreate them, so none can be swapped for a symbolic link into
  the protected storage that Orvlet's own writes (a checkout, a checkpoint index) would then follow.
  A link the user set up before (for example `worktrees` on another disk) keeps working. Folders
  inside them (a task worktree, `index-<random>`) are not fixed; Orvlet creates those with fresh
  names.

  Nothing else is needed: Bash and terminal output files under `cli/exec/` are opened by Orvlet and
  handed to the command as open file descriptors, which Seatbelt does not check again. An exception
  is part of the deny rule itself (`(deny file-write* (require-all <area> (require-not
  <exception>) …))`), so it never widens what a sandboxed mode allows. Hook commands and `orvlet`
  commands an agent runs cannot change Orvlet's storage either; a hook that must keep state uses
  another folder.
- **Folders above protected locations cannot be renamed, moved or deleted.** Every folder on the way
  to a private location, a storage area or a write-protected file, up to `/`, gets
  `(deny file-write-unlink …)` for that exact path. Creating a missing folder (`mkdir ~/.config`) and
  writing inside the folders are unaffected; renaming or deleting the folder, or replacing it with
  another folder, is refused. Without this, `mv ~/.orvlet ~/elsewhere` would move the files away
  from every rule. A folder that does not exist yet can be created, including by moving a prepared
  folder or a symbolic link into its place: Seatbelt checks both as the same operation on a path that
  does not exist (measured on macOS 27; a `vnode-type` filter does not tell them apart), and denying
  it would break every tool that creates `~/.config` or `~/.ssh` on first use. See "Limits".
- **Write-protected settings outside the storage areas: readable, never writable.** Files are matched
  by name prefix, with and without a leading dot (`mcp.json*` and `.mcp.json*`), so the atomic-write
  temporary files (`<name>.<pid>.<ts>.<rand>.tmp`), lock files (`.gitconfig.lock`, `config.lock`)
  and backups next to them are covered too; folders are matched with everything inside them:
  - `~/.agents/mcp.json` and the user-level files and folders Orvlet imports from other tools
    (`specs/config-inheritance.md`; the list is kept in step with
    `packages/services/src/config-inheritance/discovery.ts` by a test): `~/.claude/CLAUDE.md`,
    `~/.claude/skills/`, `~/.claude/commands/`, `~/.claude/agents/`, `~/.codex/AGENTS.md`,
    `~/.codex/skills/`, `~/.codex/prompts/`, `~/.cursor/mcp.json`,
    `~/.codeium/windsurf/memories/global_rules.md`, `~/.gemini/GEMINI.md`,
    `~/.config/opencode/AGENTS.md`, `~/.config/opencode/opencode.json` and `opencode.jsonc`, the
    OpenCode `agent/`, `agents/`, `command/` and `commands/` folders, and `~/.agents/skills/`;
  - `~/Library/LaunchAgents/`;
  - the shell startup files (`.zshrc`, `.zprofile`, `.zshenv`, `.zlogin`, `.bashrc`,
    `.bash_profile`, `.profile`, in the home folder and, for the zsh files, in `ZDOTDIR`);
  - the global Git configuration (`~/.gitconfig`; in `~/.config/git` and `$XDG_CONFIG_HOME/git` the
    files `config`, `attributes` and `ignore`), `~/.ssh/config` and `~/.npmrc`. Other files in an
    existing XDG Git folder stay writable; Git reads none of them unless the protected `config`
    names them.
  - The XDG Git folders themselves (`~/.config/git`, and `$XDG_CONFIG_HOME/git` when it is set) get
    `(deny file-write-create file-write-unlink …)`: under the guard they cannot be created, replaced,
    removed, or have a folder or symbolic link moved onto them. Git reads their `config` as the
    user's own global configuration (hardened Git trusts global-scope keys such as
    `hook.<name>.command`), so a folder moved into place would plant a program every later Git run
    starts. Creating `~/.config/git` is therefore refused under the guard; the user creates it in
    their own terminal.

  These run code or grant trust outside the guard later, so a guarded command must not change them.
  What this breaks under the guard: installers that append to a shell startup file (for example
  `brew shellenv >> ~/.zprofile`), `git config --global`, `npm config set` and `npm login` (which
  write `~/.npmrc`), editing `~/.ssh/config`, installing a skill or command for another tool in its
  home folder, installing a LaunchAgent, and `orvlet` commands that change Orvlet's settings. The
  user runs those in their own terminal or turns the guard off for the project.
- Locations are named by their absolute path and by their real path (Seatbelt checks the real path,
  so a symbolic link or another spelling of the same path is covered), plus name-based rules for any
  `.orvlet` folder. SBPL regexes have no case-insensitive flag (`(?i)` is silently not honored,
  measured on macOS 27), so every letter is written as a class (`[oO]`). A location whose path
  contains `"`, `\` or a line break cannot be written into a rule: the command is refused instead of
  running with the rule left out.
- Every profile gets the full list resolved for this user's locations: the sandboxed modes, the
  guard, the desktop's Git verification commands and its Git provider, and workflow children. The
  profile builder has no name-only fallback; a caller that does not pass the list does not compile.
- The rules are computed once and cached until the environment or the settings file changes (the
  real paths are resolved asynchronously), so a command pays only for `sandbox-exec`.
- **Hard links.** A hard link is another name for the same file; the rules cannot recognize a link
  that already existed before or was created outside the guard. Orvlet's own atomic writes create the
  temporary file exclusively (`O_EXCL`), and after the rename check that the file has one link; a file
  with more links is rewritten to a new file and a warning is logged.

### Private-state guard in Full access (macOS)

`full-access` runs commands without the sandbox. The **private-state guard**, on by default, still
runs these under a deny-only profile (`buildPrivateStateSeatbeltProfile`): `(allow default)`,
followed (while working offline) by the offline network rules (`specs/offline-mode.md`), followed by
`PROVIDER_HOST_DENY_RULES`, the resolved private-state and optional `denyRead` rules above, and
`TERMINAL_HOST_DENY_RULES` last. Including `PROVIDER_HOST_DENY_RULES` and `TERMINAL_HOST_DENY_RULES`
in `buildPrivateStateSeatbeltProfile` itself ensures that no guarded process (including Full-Access
commands, default-on guarded stdio MCP servers, editor and agent language servers, workflow
children, desktop Git, and `denyRead`-only guarded processes) can read `$TMPDIR/orvlet-th-*/token`
or kept provider-host attach records (`run/provider-hosts`, `$TMPDIR/orvlet-provider-*`) or connect
to their Unix sockets to spawn unsandboxed shells or hijack the Orvlet Engine:

- the Bash tool in the foreground and in the background, and the terminal tools
  (`TerminalStart`/`TerminalWrite`);
- formatters run after edits (`specs/auto-format.md`) and hook commands (`specs/hooks.md`);
- workflow scripts (`specs/dynamic-workflows.md`), whose Node child runs under the profile with a
  scrubbed environment (`specs/shell-environment-policy.md`), and
  the workflow runtime's `git.*` reads and `world.run` commands, which go through the execution port
  with the guard requested;
- Orvlet's own read-only Git for `security_scan` and `ResolveConflicts`, hardened at `read`
  (`specs/git-hardening.md`) so repository configuration cannot name a program;
- the Git snapshot taken at the start of every session (branch, status and recent commits for the
  model's context), wrapped with the guard (the Git options themselves come from the shared
  hardened Git helper, `specs/git-hardening.md`);
- the desktop's own Git (Git pane, status, diff, commit), hardened as `specs/git-hardening.md`
  describes and also passing `-c core.fsmonitor=false`; a commit runs the repository's hooks only
  after the user trusted the repository, and then under the guard.

These always run under the guard on macOS, whatever the project's opt-out says: they are Orvlet's
own processes, not commands the user chose to trust. Third-party stdio MCP servers without an
explicit sandbox (`specs/mcp-sandbox.md`) and editor and agent language servers (`specs/lsp.md`)
also run under the guard by default, honoring the user-level `privateStateGuard` opt-out while
continuing to enforce workspace `denyRead` rules on macOS.

Nothing else changes: files, network, processes and Apple Events behave as without the sandbox.
Terminal tabs the user opens and Orvlet's built-in MCP servers (`node_repl`, `apple_data`,
`computer-use`) are not wrapped (see "Limits").

- **Per-project opt-out.** Settings → Command sandbox → this project → **Protect Orvlet's
  credentials** (on by default). Turning it off asks for confirmation with this text: "Shell commands
  the agent runs here could then read Orvlet's saved credentials, server tokens and keys whenever the
  command-line check does not recognize the path. Only do this if a tool you need fails under the
  guard: swift build without --disable-sandbox, xcodebuild, and Electron or Chromium test runners,
  which sandbox themselves and cannot run inside another sandbox. The command-line check still refuses
  commands that name those files." The choice is stored only as
  `privateStateGuardOptOuts: { "<project identity>": true }` at the top of the user-level
  `~/.orvlet/cli/command-sandbox.json` (the identity is `workspaceIdentity?.trim() || workspacePath`);
  the project's sandbox policy is not copied or changed. Nothing inside the repository can set it.
- **Global override.** `privateStateGuard: "on" | "off"` at the top of the same file; absent means
  `on`. `off` turns the guard off for every project. An unreadable or invalid file keeps it on.
- **The agent cannot change it.** `command-sandbox.json` (and its temporary and lock files) is
  private state (`specs/tool-approvals.md`), so no agent tool or command can read or write it; only the
  Settings page (through the Host) writes it.
- **Fails closed.** When a command asks for the guard on macOS and Seatbelt is not available, it is
  refused with "The private-state guard is required on this Mac but sandbox-exec is not available; the
  command was not run." It never runs unguarded silently.
- **Nested sandboxes.** A process inside a Seatbelt sandbox cannot apply another sandbox
  (`sandbox_apply: Operation not permitted`, exit 71). Tools that sandbox themselves therefore fail
  under the guard, exactly as in the sandboxed modes: `swift build` cannot compile a package manifest
  ("Invalid manifest") unless it is run with `--disable-sandbox`, and a nested `sandbox-exec` fails;
  `xcodebuild` and Chromium/Electron test runners are expected to fail the same way. When a guarded or
  sandboxed Bash command fails with `sandbox-exec`'s own signature (exit status 71 and the line
  `sandbox-exec: sandbox_apply: Operation not permitted` on standard error, or as the last line of the
  output when the command's streams are merged; or SwiftPM's "Invalid manifest" error carrying that
  line), the result ends with a note that the tool tried to start its own sandbox and that SwiftPM
  takes `swift build --disable-sandbox`. Any command can print that signature, so the note does not
  mention the opt-out or suggest turning protection off: a faked signature can at most produce this
  neutral note. The opt-out and the tools that need it are described only in the Settings row and
  its confirmation, which the user reads in Orvlet's own interface. The command is never retried
  without the guard.
- **Cost.** About 7 ms per command (measured: 100 runs of `/usr/bin/true` took 0.14 s directly and
  0.82 s under the profile).
- Linux has no separate guard for unsandboxed commands (bubblewrap cannot deny single files without
  a mount namespace per command); sandboxed commands get the private-state mounts above, and the
  command-line check of `specs/tool-approvals.md` still applies.

### Limits

The guard stops commands from reading or changing Orvlet's private state and the write-protected
settings. It does not stop work that runs later outside it:

- `launchctl` jobs and login items the agent's command registers directly (only
  `~/Library/LaunchAgents/` is write-protected), and `crontab` entries;
- Apple Events and LaunchServices: `osascript -e 'tell application "Terminal" to do script …'`,
  `open -a …` start programs outside the guard;
- Git hooks and repository configuration (`.git/hooks`, `.git/config`) the agent writes run later
  when the user runs Git in their own terminal (Orvlet's own Git ignores them or runs under the
  guard);
- Orvlet's built-in MCP servers (`node_repl`, `apple_data`, `computer-use`) are exempt from the
  default guard so macOS TCC/AppleEvents work uninterrupted (third-party stdio MCP servers and
  language servers are wrapped by default unless explicitly opted out);
- hard links that existed before, as described above;
- startup files that are not write-protected: `~/.bash_login`, `~/.zlogout`, `~/.inputrc`, Python's
  `usercustomize.py` and `sitecustomize.py` (in the user site-packages folder), `.pth` files, and
  the configuration of other tools that run programs (editors, other agents' hooks and settings files
  that Orvlet does not import);
- a folder above a write-protected file that does not exist yet can be created by moving a prepared
  folder or a symbolic link into its place, which plants the file below it; once the folder exists
  it can no longer be replaced. The XDG Git folders are the exception (they cannot be created at
  all), but on an account without `~/.config` a prepared `~/.config` that already contains
  `git/config` can still be moved into place, because refusing to create `~/.config` would break
  every tool that creates it on first use;
- the desktop's own Git and the other always-guarded processes above run under the guard even when
  the project is opted out, so a Git hook that writes Orvlet's storage fails in the Git pane as it
  would in a guarded Bash command.

## Deny-read rules

A project or default policy (and a permission profile, `specs/permission-profiles.md`) may list
paths nothing may read: `denyRead`, at most 64 entries (ledger row 1739; Settings → Command sandbox →
**Never read these paths**, one per line):

- an absolute path (`/etc/hosts`, or a Windows drive/UNC path such as `C:\Users\alice\secret`) or a
  path below the home folder (`~/.ssh` or `~\.ssh`): the path and everything below it; separators
  are normalized to `/` and Windows drive/UNC paths compare case-insensitively so backslash or
  casing variants cannot bypass deny-read rules;
- otherwise a glob relative to the project (and to each additional folder of a multi-folder
  project): `**` any folders (also none), `*` and `?` inside one name, for example `**/*.env` or
  `secrets/**`. A glob that names a folder covers everything below it. `..` and `~user` are refused
  when the policy is saved (`denyReadEntryProblem`, `packages/shared/src/deny-read-rules.ts`).

They apply even where broader settings allow access (an allow rule, Full access, Turbo, a hook):

- **File tools** (every tool with a file path, `fileToolPathShape`) are refused before the
  secret-file and private-state checks: "Reading <path> is blocked by your deny-read rule <entry>
  (Settings → Command sandbox). Do not try to read it another way." The path as written and its
  resolved target are both checked. A folder Grep leaves matching files out of its results. A hook
  that rewrites the input to such a path is refused too.
- **Shell commands on macOS**: the Bash tool sends the entries with the request
  (`ExecutionSandboxPolicy.denyRead`) and the adapter compiles them with the real paths of the
  project folders and exact paths (`/tmp` is `/private/tmp`) into
  `(deny file-read* (subpath "…") (regex #"…"))`, placed after every allow rule
  (`denyReadSeatbeltRules`). A sandboxed command gets them in its profile; a command that is not
  sandboxed (Full access, an approved `dangerouslyDisableSandbox`) runs under the private-state guard
  profile with them added, also when the project turned the guard off. `cat .env` then fails with
  "Operation not permitted".
- **Merging.** A task's permission profile adds its entries to the project's; it never removes one.
  "Apply to project" keeps the project's entries.
- **Limits.** Linux (bubblewrap) does not apply them to shell commands, unsandboxed stdio MCP
  servers or language servers yet; file tools still refuse. Interactive terminals are not covered.
  On macOS, third-party stdio MCP servers (`specs/mcp-sandbox.md`) and editor and agent language
  servers (`specs/lsp.md`) enforce workspace `denyRead` rules alongside the private-state guard. A
  glob containing a double quote cannot be written as a Seatbelt regex and is enforced by the file
  tools only.
- Verification: `tests/deny-read-rules.test.ts`,
  `apps/orvlet-cli/packages/adapters/test/sandbox/deny-read-seatbelt-v537.test.ts` (real
  `sandbox-exec`), `apps/orvlet-cli/packages/core/test/approval-controls-v537.test.ts`.

Other approval controls in the same policy (reads outside the project, permanent deletions, prompt
kinds declined automatically) are specified in `specs/approval-controls.md`.

## Network allowlist

`network: "allowlist"` lets sandboxed commands reach chosen hosts over HTTP and HTTPS and nothing
else. Only the Bash tool gets the proxy; other users of the sandbox (recipe success checks, the
debug adapter) treat `allowlist` as `off`.

### What is allowed

- `allowedDomains` (at most 256 entries) holds exact host names (`registry.npmjs.org`), IP literals
  (`10.0.0.5`, `::1`), `localhost`, and `*.example.com` wildcards. A wildcard matches every
  subdomain at any depth but not `example.com` itself (list both when both are needed). Entries are
  lower-cased, a trailing dot is removed, and `*`, `*.com`-style entries with a single label after
  the wildcard, ports, paths, schemes and user names are rejected by validation.
- `networkPresets` ticks named sets of registry hosts, defined once in
  `packages/shared/src/command-sandbox.ts` (`COMMAND_SANDBOX_NETWORK_PRESETS`):
  - `npm`: `registry.npmjs.org`, `registry.yarnpkg.com`, `*.npmjs.org`;
  - `pypi`: `pypi.org`, `files.pythonhosted.org`;
  - `crates`: `crates.io`, `index.crates.io`, `static.crates.io`, `static.rust-lang.org`;
  - `github`: `github.com`, `api.github.com`, `codeload.github.com`, `objects.githubusercontent.com`,
    `raw.githubusercontent.com`, `*.githubusercontent.com`;
  - `go`: `proxy.golang.org`, `sum.golang.org`, `storage.googleapis.com`.
- Project permission rules `NetworkAccess(<host or *.pattern>)` created by "Always allow" (below)
  or in Settings → Command sandbox → Permission rules. A `deny` rule for `NetworkAccess` refuses the
  host without asking, even when the allowlist lists it. `ask` rules for `NetworkAccess` are ignored
  (every unlisted host already asks).
- Local and private destinations (loopback, RFC 1918, link-local, unique-local IPv6, CGNAT,
  `localhost`) are refused unless the host is an **exact** entry in `allowedDomains` (not a
  wildcard, preset, rule or prompt answer). The check applies to the address the proxy actually
  connects to, after name resolution, so a public name that resolves to `127.0.0.1` is refused.

### Unix sockets

Row 1898 (extends row 50). The policy fields `allowUnixSockets` and `denyUnixSockets` (at most 32
entries each; exact socket files, an absolute path or `~/...`; no wildcards; settings
Command sandbox shows them under each policy) allow or deny individual Unix-domain sockets, such as
the Docker socket, for **sandboxed** commands (Read only and Workspace write):

- macOS (Seatbelt): an allowed socket gets `(allow network-outbound (remote unix-socket
  (path-literal …)))` even when the network is `off` or `allowlist` (all other Unix sockets stay
  refused); a denied socket gets the matching `deny` rule even with the network `on`. Deny rules
  come after allow rules, so a socket in both lists is denied, and the private-state rules still
  come last. Each entry is matched both as written and by its real path (the Docker socket is often
  a link).
- Linux (bubblewrap): `--unshare-net` does not stop Unix sockets, so allowed sockets stay as
  reachable as they already are and a denied socket is hidden from the command (`hiddenPaths`). Not
  exercised by a test on this Mac.
- Full access has no sandbox, so these lists do not apply to it. A task's permission profile keeps
  the project's lists. Local and private network addresses stay refused unless the exact host or IP
  is in `allowedDomains` (see "What is allowed").

### Credential masking (row 1809, extends rows 901 and 1739)

A project (or default) policy lists `maskedFiles`: up to 16 `{ "path": "<absolute or ~/ file>",
"spans"?: ["<regular expression>", ...] }` entries (at most 8 patterns of 200 characters; no
wildcards; accepts POSIX `/...`, Windows drive `C:\...` / UNC paths, and `~/` / `~\` home paths). Settings → Command sandbox shows them as "Credential files shown masked" (one file per
line, `path :: pattern` for a span).

- **Blocked.** The real file is refused to every sandboxed Bash command (Seatbelt deny rule on the
  path and its real path; bubblewrap hides it) and to the file tools (like a deny-read path: Read is
  refused, a folder Grep leaves it out).
- **Masked copy instead.** Before a sandboxed command starts, the adapter writes a 0600 copy into a
  private 0700 folder under the temporary directory and sets `ORVLET_MASKED_FILES` to a JSON object
  mapping each original path to its copy; the folder is deleted when the command ends. A Read of
  the file returns the same masked text. Without spans the whole file is the sentinel
  `orvlet-masked-credential`; with spans each match is replaced by the sentinel and the rest of the
  file is kept; a file over 1 MiB is masked as a whole. Every JSON Web Token in the file is replaced
  by a sentinel token of the same three-part shape, so a parser still accepts the file.
- **Environment.** Secret-looking variables are removed from agent-started processes by the shell
  environment policy (`specs/shell-environment-policy.md`); `exclude` patterns list more. Orvlet's
  own provider keys (`ORVLET_*` names that say they are secrets, and any value starting with
  `orvlet-agent-`) are removed whatever `include`, `secretAllowlist` or `inherit` say.
- **Limits.** A command that does not use the path reaches no copy; Full access has no sandbox, so
  the real file stays readable there (use a deny-read rule to refuse it in every mode). The copy is
  a point-in-time snapshot made at command start.

### Proxy

- The agent runtime starts one loopback listener (`127.0.0.1`, an ephemeral port) in its own
  process the first time an allowlist command runs, and closes it when the last such command has
  ended or the runtime shuts down. It is part of the agent CLI process, so it ends with it; the
  commands themselves run behind the parent-death watchdog (`specs/process-lifecycle.md`).
- Each command gets its own random credential. The command's environment receives
  `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and their lower-case spellings set to
  `http://orvlet:<credential>@127.0.0.1:<port>`, `NO_PROXY`/`no_proxy` set to an empty
  string so nothing bypasses the proxy, and `NODE_USE_ENV_PROXY=1` so the built-in `fetch` of
  Node.js 24 and later uses it. A request without the credential of a running command is
  refused with `407`; this ties every request to the command (and task) that made it.
- The proxy understands `CONNECT host:port` (HTTPS and any TLS protocol; the tunnel is not
  decrypted) and absolute-form HTTP requests (`GET http://host/path`), which it forwards once with
  `Connection: close` after removing the proxy credential headers. It does not speak SOCKS. It
  connects directly to the destination; an upstream corporate proxy is not used.
- A refused request gets `403` with `X-Orvlet-Proxy-Error` (`blocked-by-allowlist`,
  `denied-by-user`, `denied-by-rule`, `blocked-local-address`) and a one-line text body. Name
  resolution and connection failures get `502`. Nothing is retried.
- Decisions are logged (`command_sandbox.network.decision`) with host, port, decision and source
  only: never the credential, headers, paths or query strings.

### Seatbelt and bubblewrap

- macOS: the profile allows `network-outbound` only to `localhost:<proxy port>` of the running
  proxy (no DNS, no other loopback port, no Unix-domain socket) plus the Mach services TLS
  certificate checks need (`trustd`, `SecurityServer`). A tool that ignores the proxy variables, or
  raw sockets such as `nc`, therefore fail to connect: fail closed.
- Linux: `bwrap --unshare-net` gives the command its own network namespace whose loopback cannot
  reach the proxy, and a bridge into the namespace is not implemented. `allowlist` therefore runs
  with `--unshare-net` like `off` on Linux, and Settings says "On Linux the allowlist blocks all
  network access". This is fail closed, never open.

### Asking

- A host that is neither listed nor denied pauses the request while the command runs and asks
  through the normal approval flow of the task that ran the command: "Allow network access to
  registry.npmjs.org?" naming the **host, port and protocol** (`https` for a CONNECT tunnel, `http`
  for a plain proxied request; row 1817) with the command as context and the choices **Allow
  once**, **Allow registry.npmjs.org for this session**, **Always allow registry.npmjs.org in this
  project** and **Deny**. Full access is not offered.
  - Allow once allows that host for the rest of this command only.
  - Allow for this session grants exactly that host in memory (`NetworkAccess(<host>)` as a session
    rule of the task's permission service, not a project rule): later commands of the same session
    reach it without asking, other hosts still ask, and the grant ends with the session (never
    persisted; a project deny rule still wins).
  - Always stores the project allow rule `NetworkAccess(<host>)` (exact host) with the task's
    project rules and allows it now.
  - Deny refuses that host for the rest of this command, without asking again.
- The ask always asks: permission modes (including Full access), automatic approval, project
  `Bash` allow rules and the approval reviewer never answer it. Touch ID verification applies to
  the "Always" choice like other "always" choices.
- One question per command at a time; requests for a host that is already being asked about wait
  for the same answer.
- When the approved command contains a resolved tool secret (row 3241), the ask's command context,
  reason and suggested-rule display, its event and its action digest use the approved placeholder.
  Host matching, deny precedence, the exact asked host, the session/project grant and the persisted
  `NetworkAccess(<host>)` rule are unchanged; the proxy destination and the executed command keep
  their real bytes.
- When the command is cancelled or times out, pending questions are withdrawn and the requests fail.
- A background command keeps its credential until it exits, but after its Bash call returned it
  can no longer ask: unlisted hosts are refused (`blocked-by-allowlist`).
- After the command finishes, the Bash output gets a note for each refused host, for example
  `[Command sandbox: network allowlist] Blocked network access to example.com:443 (denied by
  the user).` so a failing `curl` or `npm install` is explained in the command output.

## Shell memory limit

Row 1845. Opt-in, in the project (or default) policy and Settings → Command sandbox: `memoryLimitMb`
(256 to 1048576; Settings offers 1, 2, 4, 8 and 16 GB; absent means no limit) and
`reapIdleShells` (default off). Both are ignored by a task's permission profile (the project's
values stay) and apply to Bash commands in every sandbox mode, Full access included.

- **Runaway commands.** The execution adapter samples the memory (resident set) of the command's
  whole process tree with `ps` every 2 seconds. Above the limit it stops the tree like a
  cancellation and the result is `failed` with error type `memory_limit` and the notice "Command
  stopped: its processes used N MB of memory, over the L MB limit set in Settings > Command
  sandbox. Reduce parallelism (for example make -j2) or ask the user to raise the limit." The Bash
  result's return-code interpretation is that notice, so it appears in the transcript. A sample
  that cannot be taken is skipped; the guard never stops a command on a guess.
- **Idle background shells.** A background Bash command that wrote no output for 5 minutes is stopped
  when the machine is under memory pressure (macOS `memory_pressure -Q` reporting under 10 percent
  free, Linux `MemAvailable` under 10 percent of `MemTotal`), checked every 30 seconds while such a
  command runs. Its result carries error type `memory_limit` with the notice "Background command
  stopped: it had written no output for 5 minutes and this Mac is low on memory …", and the
  background-task notification says "Background command … was stopped. <notice>". Commands that
  wrote output recently, and commands started without the setting, are never reaped.
- Not covered: interactive terminals (`TerminalStart`), hooks and MCP servers.

## Approvals

- The sandbox does not change which tools ask. In a sandboxed mode every Bash command, however it
  was approved (prompt, project rule, read-only fast path), runs inside the sandbox.
- **Run sandboxed commands without asking** (`autoApprove`) is an explicit, per-project (or default)
  switch, off by default and never implied by a mode. When it is on, the mode is sandboxed and the
  platform enforces it, a Bash command that does not request `dangerouslyDisableSandbox` is allowed
  with rule `sandbox.autoApprove`. The branch runs after hard denies, project deny/ask rules, plan
  mode and explicit allow lists, so project "ask" rules still ask and plan mode still refuses
  non-read-only commands. It never applies to any other tool.
- When the administrator's requirements do not allow Full access (`specs/managed-policy.md`), a
  Bash call with `dangerouslyDisableSandbox: true` is refused with "Your administrator doesn't allow
  running commands outside the command sandbox on this computer." before anything asks.
- A Bash call with `dangerouslyDisableSandbox: true` while a sandboxed mode is enforced always asks
  (it is treated as `alwaysAsk`, so neither automatic approval, project allow rules nor the Full
  access permission mode skip the prompt). The **Turbo** permission mode (below) is the one
  exception: it allows the escape without asking. Hard denies still deny. When no sandbox is
  enforced the flag has no effect, as before.

## Turbo permission mode

The **Turbo** permission mode (`turbo`) is the most permissive level, above Full access (`yolo`).
It never asks: every permission decision that would otherwise prompt is answered "yes" (allowed).
Full access already bypasses every permission prompt except the command-sandbox escape gate, the
always-ask tools and the full-access-asks tools; Turbo bypasses those too. Selecting Turbo lets the
agent run commands outside the command sandbox (where they can change files anywhere and use the
network), and run always-ask and full-access-ask tools, without a confirmation prompt.

- Turbo is a user-selected permission mode, like Full access; it is not implied by any other mode or
  setting, and it is off unless the user chooses it.
- The rails that run before the mode decision are never bypassed: the read-only profile, plan mode
  and user-interaction tools (for example Touch ID) still deny or ask in Turbo.
- Like Full access, Turbo bypasses project `deny` rules and explicitly disallowed tools for ordinary
  tools (Full access is "trust the agent completely"). For always-ask and sandbox-escape tools the
  hard denies still apply, because they are checked before Turbo's bypass in those gates.
- Turbo is blocked by the restricted profile and by an administrator requirement that excludes Full
  access (`specs/managed-policy.md`, `specs/restricted-profile.md`), exactly like Full access.
- Turbo does not change the command sandbox itself: a Turbo command that does not request
  `dangerouslyDisableSandbox` still runs inside the sandbox (and is refused when the platform cannot
  enforce it); Turbo only removes the *prompt* for a command that asks to leave the sandbox.
- The mode picker lists Turbo after Full access; the status chip and the model are told when it is on.
  Its picker entry carries the never-ask explanation ("Never asks. Runs everything, even outside
  the sandbox."), a distinct rocket icon, and the same high-permission warning treatment as Full
  access on the toolbar trigger.
- If the setting changes between an automatic approval and execution so that the command would no
  longer be sandboxed, the command is not run and the model is told to try again (which asks).

## Denials

- After a sandboxed command exits unsuccessfully, its output is checked for signs of a sandbox
  denial: `Operation not permitted` / `EPERM` (writes), `Read-only file system` (bubblewrap),
  `sandbox-exec:` start-up errors, and, with network off, name-resolution and connection failures
  (`Could not resolve host`, `ENOTFOUND`, `EAI_AGAIN`, `getaddrinfo`, `Network is unreachable`,
  `Couldn't connect`). With network allowlist, hosts the proxy refused are reported exactly (see
  "Asking"); the name-resolution heuristic also applies because tools that ignore the proxy
  variables fail to resolve. This is a heuristic on the command's own output; Seatbelt's kernel log
  is not read.
- On a suspected denial a note is appended to the command's error output, visible to the user and
  the model: which mode blocked it, and that the command can be run again without the sandbox with
  `dangerouslyDisableSandbox: true`, which asks the user first. The tool description tells the
  model the same. Orvlet never re-runs a command outside the sandbox on its own.
- If `sandbox-exec` itself cannot start (for example when Orvlet is already running inside another
  sandbox), the command fails with a note naming that cause; it is never silently re-run
  unsandboxed.

## Asking to run outside the sandbox (on-failure)

Codex's `on-failure` approval policy runs commands in the sandbox and, when the sandbox blocks one,
asks the user whether to run it without the sandbox. Orvlet offers the same as an explicit switch.

- **Offer to run a blocked command outside the sandbox** (`retryOnDenial` in the project or
  default policy) is off by default and never implied by a mode or by automatic approval.
- When it is on and a sandboxed foreground Bash command fails with a suspected denial (the
  heuristic of "Denials", or a sandbox that could not start), the Bash call asks, before it
  returns: "Run this command again without the sandbox?" with the command and the blocked line
  (tool name `SandboxRetry`, options policy `sandbox-escalation`: **Allow once** and **Deny** only;
  modes, rules, hooks and the approval reviewer never answer it).
- Allow runs the same command once more without the sandbox and returns that run's output with
  "[Command sandbox] The sandbox blocked the first run (…). The user allowed running it once without
  the sandbox; this is the output of that run." Deny (or a cancelled question) returns the
  sandboxed output with the denial note and "The user chose not to run this command outside the
  sandbox." Nothing else changes: the next command is sandboxed again. When the command contains a
  resolved tool secret (row 3241), the ask's command context, reason, event and action digest show
  the approved placeholder; both the first run and the allowed retry execute the real command.
- Not offered for background commands, when the administrator does not allow Full access
  (`specs/managed-policy.md`), or when the command carries values the privacy filter restored
  (`specs/privacy-filter.md`), because the retry would have network.
- `dangerouslyDisableSandbox` keeps working as before and still always asks.

## Turn grants (RequestPermissions)

The `RequestPermissions` tool (`specs/request-permissions-tool.md`) lets the model ask for folders
to write and hosts to reach for the rest of the turn. An approved grant adds writable folders in
both sandboxed modes and turns network `off` into an allowlist of the granted hosts; it ends with
the turn.

## Interface

- **Settings → Command sandbox** (`commandSandbox`, Agent capabilities group), rendered by
  `packages/ui/src/settings/CommandSandboxSection.tsx`: for the active project a mode picker
  (Read only / Workspace write / Full access (no sandbox)), a network picker (Off / Allowlist / On)
  and, for Allowlist, the preset checkboxes (npm, PyPI, crates.io, GitHub, Go modules) and an
  editable host list that validates entries before saving, the "Run sandboxed
  commands without asking" switch with a sentence explaining that commands that need to leave the
  sandbox still ask, the platform status, and a "Use the default for this project" action; and the
  same controls for the default. With no project open only the default is shown.
- **Status chip**: `packages/ui/src/components/CommandSandboxStatusChip.tsx`, mounted in the
  composer's leading actions, shows the active project's effective mode ("Sandbox: Workspace
  write · network off", "No sandbox" when Full access was chosen explicitly, "Not sandboxed on this
  system", or "Sandbox settings invalid") and opens the Settings section when clicked. It is hidden
  while nothing is configured, so existing users see no new control until they choose a mode.
- **Escape prompt**: the ask for a `dangerouslyDisableSandbox` command carries the reason "This
  command asks to run outside the command sandbox, where it can change files anywhere and use the
  network.", which the permission panel shows as written (`classifyPermissionReason`). The usual
  choices are offered; a project "always allow" rule never skips this prompt.
- Denial notes are part of the Bash output shown in the tool card.

## Verification

The credential-broker integration fixture explicitly approves its intended Bash call through
the ordinary test permission broker. Sandbox policy alone does not replace tool approval; the
real local request, authorization header and absence of the secret from model-visible output
remain required.

- `apps/orvlet-cli/packages/adapters/test/sandbox/*.test.ts`: settings parsing and resolution,
  Seatbelt profile snapshots per mode, bubblewrap argument generation, denial detection, and — on
  macOS — real `sandbox-exec` runs: a write inside the workspace succeeds, a write to the home
  folder is denied, read-only denies workspace writes, network off denies a request to a local HTTP
  server and to an external host name while network on reaches the local server, `git status` and
  `git commit` work in a workspace-write repository, npm and pnpm cache writes work, `.git/hooks`
  writes are denied.
- `apps/orvlet-cli/packages/adapters/test/sandbox/network-proxy.test.ts`: host normalization,
  exact and wildcard matching, presets, CONNECT and absolute-form parsing, the credential check,
  local-address refusal, pause and resume while a decision is pending, deny, and — on macOS — a
  real `sandbox-exec` run with the allowlist profile in which `curl` through the proxy reaches an
  allowed local test server while a direct connection to another loopback port (a tool ignoring the
  proxy variables) is refused.
- `apps/orvlet-cli/packages/core/test/bash-network-access.test.ts`: the decision order (deny rule,
  allowlist, allow rule, per-command answers), one question per host, "Always" persisting the
  exact host, no asking after the Bash call returned, and the blocked-host note.
- `apps/orvlet-cli/packages/core/test/bash-command-sandbox.test.ts`: automatic approval only
  with the explicit switch, `dangerouslyDisableSandbox` always asks (including Full access),
  plan mode and project ask rules still win, the race refusal, and the denial note.
- `apps/orvlet-cli/packages/bootstrap/test/sandbox-escalation.test.ts` (real `sandbox-exec`): with
  `retryOnDenial` a denied write asks `SandboxRetry`; Deny leaves the file unwritten, Allow writes
  it by running once without the sandbox; without the switch nothing asks; with requirements that
  exclude Full access neither the retry nor `dangerouslyDisableSandbox` runs anything; plus the
  RequestPermissions cases of `specs/request-permissions-tool.md`.
- `tests/private-state-guard.test.ts`, `tests/private-state-guard-hardening.test.ts`,
  `tests/private-state-guard-areas.test.ts` and `tests/private-state-guard-agent.test.ts` (macOS,
  real Seatbelt, scratch home): private reads refused; the storage areas write-protected with their
  four exceptions writable; name-prefix protection of temporary and lock files; a fresh home can
  create `~/.config` while an existing parent cannot be renamed, replaced or removed; Chronicle's
  folder unreadable; every imported user-level configuration file covered (checked against the
  configuration import itself); a sandboxed spawn without explicit rules gets the full list; the
  session's Git snapshot and workflow `git.*`/`world.run` run under the guard; a file that keeps
  gaining links fails after bounded rewrites; the agent's Bash, background and terminal paths.
- Manual check in an isolated profile: choose Workspace write for a temporary Git repository, have
  the agent write a file inside it (runs without a prompt when automatic approval is on) and write to
  the home folder (denied with a note; the retry without the sandbox asks with "Allow once").

## Timeout stops the whole process group (row 2518)

When a command's timeout expires, the adapter signals the command's process group and every descendant
it can see (`signalPosixProcessTree`), so background children a shell started do not outlive the call.
The failed result says so: `Command timed out after <duration>; the command and everything it started were stopped`.

Executed: `pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/timeout-process-group-row2518.test.ts` -> 1 pass
(a real bash starts `sleep 300 &` and records its pid, times out at 1.5 s, the grandchild is gone within 8 s, the message is present).
Not run: Windows (the process-tree path is POSIX; Windows uses the existing taskkill path, untested here).

## Sandbox certificate authority (row 2710)

Orvlet's allowlist proxy checks destinations and tunnels HTTPS without decrypting it, so domain
filtering never needs a certificate authority. Some sandboxes also substitute credentials inside a
TLS connection; that needs a local CA the tools trust. Orvlet keeps a sandbox CA available for that
case and lets the user manage trust explicitly; it is **not** installed by starting the app or by
opening Settings.

- **Files.** `<orvlet data root>/cli/sandbox-ca/` holds `ca.pem`, `ca.key` (mode 0600) and
  `ca.json` (`createdAt`, common name). The CA is an EC P-256 self-signed root valid for 825 days,
  `CN=Orvlet Sandbox CA`, basic constraints CA:TRUE and key usage keyCertSign/cRLSign. It is
  generated on the Host that runs the agent, only when the user installs trust. `ORVLET_SANDBOX_CA_DIR`
  and `ORVLET_SANDBOX_CA_KEYCHAIN` are test seams; they are not offered in Settings.
- **Status.** `ISystemService.getSandboxCertificateAuthority()` (and, for local macOS desktop
  workspaces, `IPlatformService.getSandboxCertificateAuthority()` backed by Electron Main) reports
  `absent`, `present` (files exist, keychain does not trust them), `trusted`, `unsupported`
  (not macOS) or `error`, with the certificate path, SHA-256 fingerprint, expiry, keychain path and
  a one-line message. Trust is read with `security verify-cert -c ca.pem -l -k <keychain> -p basic`;
  storing the certificate is not enough.
- **Process ownership.** On local macOS desktop workspaces, Electron **Main** (the GUI application
  process, reached through `IPlatformService`) executes Sandbox CA Keychain operations (`get`,
  `install`, `rotate`, `remove`) against `<orvlet data root>/cli/sandbox-ca/` so macOS
  `SecurityAgent` / Touch ID authorization dialogs present reliably instead of failing inside a
  non-GUI Local Host utility process. Remote workspaces (`isRemoteTarget === true`) and non-desktop
  clients continue to call the workspace Host's `ISystemService` so remote hosts manage their own
  CA and never touch the desktop Mac's keychain.
- **Install.** `installSandboxCertificateAuthority()` creates the CA when absent and runs
  `security add-trusted-cert -r trustRoot -k <keychain> ca.pem` asynchronously. The keychain is the
  user's login keychain by default; macOS may show its own authorization prompt. The operation
  returns the new status and never claims trust when the keychain did not accept it.
- **Rotate.** `rotateSandboxCertificateAuthority()` removes the old trust, deletes the old key and
  certificate, creates a new pair and, when the old CA was trusted, installs the new one. A failure
  at any step returns the observed status and message; it never silently keeps the old certificate
  trusted as the new one.
- **Remove.** `removeSandboxCertificateTrust()` runs `security remove-trusted-cert ca.pem` and keeps
  `ca.pem` and `ca.key`, so a later Install trusts the same certificate again.
- **UI.** Settings → Command sandbox → **Sandbox certificate authority** shows the state,
  fingerprint, expiry and keychain, with **Install trust…**, **Rotate…** and **Remove trust**.
  Missing trust does not block chat, commands or the sandbox, and no background operation changes
  the keychain.
- **Not built.** A per-session terminal sandbox on/off control (the row's other clause) is not in
  this change: the command sandbox remains a project/global policy plus permission-profile
  snapshots, and there is no session-level bypass toggle in the task permissions menu.

Verification: `tests/sandboxCertificateAuthority.row2710.test.ts` (absent → install in a disposable
keychain → verify trust → rotate to a new key/certificate → remove trust while keeping files →
install again) and `tests/fixtures/sandbox-certificate-authority-real-app.row2710.mjs` (real
Electron Settings card; install, rotate, remove against a disposable keychain, with a real
`openssl`/`security verify-cert` file check).
