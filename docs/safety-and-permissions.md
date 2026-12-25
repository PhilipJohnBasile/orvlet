# Safety and permissions

Orvlet gives an AI model tools that act on your Mac: it can read and write files, run commands,
drive a browser and, if you allow it, operate other apps. This page explains the risks and the
controls. The authoritative behavior is in the specs linked from each section.

## AI output can be wrong

Models make mistakes. Generated code, commands and explanations can be incorrect, insecure or
infringe someone else's rights. A model saying that something is done, safe or allowed is not
evidence that it is. Check results against the actual files, command exit codes, tool output and
tests, and keep backups you can restore. Task checkpoints and Git history are not a backup of
everything a command can touch.

Web pages, repositories, documents, tool results and MCP servers can contain text written to steer
the model ("prompt injection"). Treat any project or site you do not trust accordingly: keep the
command sandbox on, keep approvals on, and do not give the task credentials it does not need.

## Where commands run

Tools run with the permissions of the operating-system account that runs the agent. For a local
project that is your macOS user. For an SSH or Docker workspace it is the account on that
host, not the Mac showing the window. A working directory, a Git worktree or a browser tab is not an
isolation boundary; the [command sandbox](#command-sandbox) is.

## Permission modes

Each task has a mode, shown in the composer as **Permission mode**:

| Mode | Behavior |
| --- | --- |
| Ask before changes | Asks before edits, shell commands and other tools with side effects. The default. |
| Edit automatically | Applies file edits without asking; still asks for commands and other side effects. |
| Plan mode | Read-only planning; tools that change things are denied. |
| Full access | Runs tools without asking. |

- Full access is never inherited. A task gets it only when you choose it for that task, and it is
  kept behind **Other options…** in the approval panel with an explicit confirmation.
  (`specs/standalone-desktop.md`)
- Some requests always ask, whatever the mode, such as high-risk Computer Use key combinations.
- Project rules ("Always allow in this project") and per-task grants are remembered only where you
  chose them.
- **CLI:** `orvlet --prompt "…"` and `orvlet exec` without `--mode` run non-interactively in
  `build` (Ask before changes); anything that would ask is denied, CreateWorkflow included. Pass
  `--mode edit` to let file edits run, `plan` for read-only, or `--mode yolo` for Full access, which
  is used only when given on the command line and is announced on standard error.
  (`specs/headless-cli.md`)

Approval prompts say in plain English what the tool wants to do and show the exact command, URL,
file or diff. Notifications name the waiting task, and the sidebar lists every task waiting for an
answer. (`specs/tool-approvals.md`)

**Touch ID (optional).** Settings → Privacy & network → Approvals can require Touch ID (or a native
confirmation) before any "always allow" choice, Full access, leaving the sandbox or a high-risk
approval. Off by default.

## Command sandbox

Settings → Command sandbox can confine shell commands the agent runs, per project or as a default:

- **Read only**: commands can write only to temporary folders.
- **Workspace write**: commands can write to the project folder, its Git directories, temporary
  folders and tool caches.
- **Full access (no sandbox)**: unrestricted. This is the default, so nothing changes until you
  choose a mode.

Network can be **off** (no sockets at all, including loopback) or **on** for the two sandboxed
modes. Reads are not restricted, so secrets in readable files are still readable by commands.

On macOS the sandbox uses `sandbox-exec` with a generated Seatbelt profile. On Linux remote hosts it uses
`bubblewrap` when installed; otherwise commands are not sandboxed and the status says so. Project
files in a repository cannot set or weaken the sandbox. A command that asks to run outside the
sandbox always asks you, even in Full access. **Run sandboxed commands without asking** is a
separate switch, off by default, that lets sandboxed shell commands skip the prompt; project "ask"
rules and plan mode still apply. Orvlet never re-runs a failed command outside the sandbox on its
own. (`specs/command-sandbox.md`)

**Environment variables.** Commands, hooks, formatters, agent terminals and stdio MCP servers that
the agent starts do not inherit environment variables whose names look like secrets (ending in
`TOKEN`, `SECRET`, `PASSWORD`, `API_KEY` and similar), whatever the sandbox mode. This is the
default. A project or the default policy can list names to pass anyway (`secretAllowlist`), and
values you set on purpose (an MCP server's `env`, project environment variables) are kept. Your own
integrated terminal is not affected. (`specs/shell-environment-policy.md`)

## Approval reviewer (optional)

Settings → Model settings can assign a model to review approval requests. **Suggest** shows the reviewer's
recommendation in the prompt; **Auto-approve low risk** lets it approve requests it rates low risk.
It is **Off** by default. Whatever the mode, the reviewer never approves Full access, leaving the
sandbox, credential or secret access, network egress, destructive Git or shell commands, writes
outside the workspace, plugin or MCP installation, or anything rated critical; those always go to
you. The reviewer receives the tool request (with secrets redacted), the task goal, your last message
and the workspace path, and sends them only to the model you chose for it.
(`specs/approval-reviewer.md`)

## Folder trust, hooks and project environments

The first time you open a folder as a project, Orvlet asks whether to trust it. Untrusted folders
run no project hooks and no environment scripts. Trust is only a prerequisite: each project hook
declaration still needs its own review, and `.orvlet/environment.toml` setup, action and dev-server
commands run only after you enable that exact file content. Trust can be changed in Settings → Hooks.
(`specs/tool-approvals.md`, `specs/project-environments.md`)

Lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`,
`PostToolUse`, `PostToolUseFailure`, `Stop`, `SubagentStop`, `PreCompact`, `SessionEnd`,
`Notification`) run commands and receive prompts, paths, tool input and tool output. They can add
context, change tool input or take part in permission decisions; the last four only observe.
(`specs/hooks.md`)
Plugin hooks are admitted with their plugin, not through the project hook review.

Starting the app or a terminal can also run your login shell's startup files to read your shell
environment, and installing dependencies can run package lifecycle scripts. These run outside task
approvals.

## Plugins, skills and MCP servers

Plugins can bring skills, commands, subagents, hooks and MCP servers. Skills and instructions shape
what the model plans; reading or installing them does not make them trustworthy. MCP servers run
local programs or connect to remote services with the commands, environment variables, headers or
OAuth you configure, and may start when a task starts. Their tools then run under your permission
settings.

- Suggested sources in Settings → Plugins are a static list shipped with the app. Nothing is fetched
  or installed until you press **Add**, and Orvlet does not review third-party content.
  (`specs/plugin-sources.md`)
- MCP bundles (`.mcpb`) show their contents and settings before install; nothing is updated or
  downloaded automatically. (`specs/mcp-bundles.md`)
- The MCP Registry browser only searches when you ask and saves nothing until you review it.
- **Orvlet as an MCP server** is off by default. When on, other apps on this Mac can connect through
  a private socket and token to list tasks and search knowledge; starting a task always asks you and
  never runs in more than Ask mode. (`specs/mcp-server-mode.md`)

## Browser Use

The built-in browser lets the agent open, read and operate web pages. It is on by default and
works with any model that can call tools. Each browser step is a tool call that follows your
permission mode; in **Ask before changes** you can allow browser steps on one site for the current
task. Visiting
a page talks to that site and everything it loads. If you import your Chrome sign-in state (behind a
confirmation; passwords are never imported), the agent can act as you on those sites: submit forms,
change settings or buy things. Turn it off in Settings → Browser Use. (`specs/browser-use.md`)

## Computer Use

Off until you turn it on in Settings → Computer Use (desktop app, local workspace). A helper bundled with Orvlet reads the focused window's controls, takes window
screenshots and sends clicks and keystrokes. It makes no network requests of its own.

- Every action on an app needs approval unless you allowed that app for the project or listed it
  under **Allowed apps**. Quit, close, delete, force-quit and similar key combos always ask.
- Orvlet refuses to control itself, Keychain Access, Passwords, 1Password, Bitwarden, the system
  authentication dialog and the login window.
- While it acts, a menu-bar item and an on-screen pill name the app. **Control-Option-Command-.**
  stops it immediately.
- Screenshots and window text are sent to your chosen model provider. When that provider is not on
  this Mac or your local network, Settings and the composer warn you.
  (`specs/computer-use.md`)

## Automations, subagents and background work

Automations, subagents, workflows and loops keep calling models and running tools, which can cost
money and change external state. Stopping a task does not undo files already written, messages
already sent or anything already published.

- Workflow and helper agents (`/research`, `/teamwork`, the Explore subagent) follow the parent
  task's permission mode. They get Full access only when you tick it for that run, their approvals
  appear in the parent task, and web content they read is marked as untrusted.
  (`specs/dynamic-workflows.md`, `specs/multi-agent-commands.md`)
- `/loop`, `/heartbeat` and `/ralph` repeat a task within budgets and stop conditions. They never
  answer approvals or change permissions, and they pause while an approval waits.
  (`specs/task-loops.md`)
- Scheduled automations run only while the Mac is awake and Orvlet is open; Orvlet cannot wake a
  sleeping Mac. Each schedule chooses what happens to a run missed during sleep: run once, skip, or
  ask. While a run is active Orvlet keeps the Mac awake. (`specs/scheduled-tasks.md`)
- Profiles cannot grant more permission than the task already has. (`specs/agent-profiles.md`)

## Your data and credentials

- **Local by default.** Projects, tasks, settings and approvals live under `~/.orvlet` (or your
  chosen data folder). Orvlet sends no telemetry, analytics or crash reports and has no product
  account. Settings → Privacy & network shows which host each enabled provider connects to.
- **Model requests** contain whatever the task needs: prompts, history, code, diffs, tool results,
  attachments and, for Computer Use and Browser Use, screenshots. They go only to the provider you
  selected. Auxiliary requests (titles, compaction, memory, commit messages) use your configured
  models too.
- **API keys** are stored with the operating system's credential protection; the provider file keeps
  only a reference. Saving a key fails rather than falling back to weaker storage.
  (`specs/provider-credentials.md`)
- **Privacy filter** *(off by default)*. Per cloud provider, Orvlet can
  replace secrets, personal data and terms you name with placeholders such as `[EMAIL_1]` before a
  request leaves the Mac, and put the real values back in the answer and tool calls. Providers on
  this Mac or your local network are never filtered. It is a safeguard, not a guarantee: detectors
  can miss things. (`specs/privacy-filter.md`)
- **Encrypted storage** *(off by default)*. Task transcripts and attachments
  can be encrypted at rest with a key kept in Orvlet's credential store. If that key is lost, the
  encrypted data cannot be read. (`specs/encrypted-storage.md`)
- **Logs.** Model request/response logs are kept locally and trimmed automatically. **Keep complete
  model input/output** (Privacy & network) keeps everything, which can use a lot of disk. Logs can
  contain your code and prompts; nothing is uploaded, but review them before sharing.
- **Memory** is off by default in the desktop app. When on, it reads past sessions and stores notes
  for later tasks.
- **Remote workspaces** receive prompts, files, tool results and any configuration you sync to them.
- **Self-hosted web UI** (`pnpm dev:web`) listens on `127.0.0.1` unless you set
  `ORVLET_SERVER_HOST`/`HOST`, and requires a token only when `ORVLET_SERVER_AUTH_TOKEN` is set. Set
  a token before exposing it to other devices.

Never paste API keys, tokens or private code into issue reports, and review exported logs before
attaching them.
