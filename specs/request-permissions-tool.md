# RequestPermissions tool

## Goal

Codex's `request_permissions` lets the agent ask, mid-turn, for more sandbox access instead of
failing or escaping the sandbox altogether. Orvlet's `RequestPermissions` tool does the same for the
command sandbox (`specs/command-sandbox.md`): the model names folders that sandboxed shell commands
need to write and hosts they need to reach, says why, and the user answers. Nothing is granted
without that answer, and a grant ends with the turn.

A work-in-progress `request_permissions` handler once reported every request as granted without
asking or changing anything; it was removed and this tool replaces it.

## Input and output

```json
{ "reason": "The build writes its output to ../dist.",
  "writableFolders": ["/Users/me/src/dist"],
  "networkHosts": ["registry.npmjs.org", "*.example.com"] }
```

- `reason` (1–500 characters) is shown to the user. At least one folder or host is required; at most
  8 folders and 16 hosts.
- Folders must be absolute paths of existing folders. Their real path (symbolic links resolved) is
  granted. Refused without asking, by rule rather than a list of tools (`forbiddenFolderReason`),
  because a file written there could change what confines a command or run later outside the
  sandbox:
  - `/` and any folder that contains the home folder (shell start-up files such as `~/.zshrc` are
    in the home folder itself);
  - every dot-folder in the home folder and anything inside one (`~/.orvlet`, where the sandbox
    settings live, `~/.ssh`, `~/.config`, `~/.local`, `~/.cargo`, `~/.bun`, `~/.claude`, `~/.codex`,
    `~/.oh-my-zsh`, `~/.kube`, `~/.docker`, …);
  - `~/Library` (LaunchAgents, Application Support with other apps' and editors' settings,
    Keychains, `~/Library/pnpm`) and `~/Applications`;
  - any folder named `bin` or `sbin`, or inside one (`~/go/bin`, `~/bin`);
  - any folder on the agent's `PATH`, inside one, or containing one;
  - `/Applications`, `/Library`, `/System`, `/usr` (with `/usr/local`), `/bin`, `/sbin`, `/etc`,
    `/opt/homebrew` (with `Cellar`), `/opt/local`, `/nix`, and folders that contain them (`/opt`).
- Hosts use the allowlist syntax of `specs/command-sandbox.md` (exact names, IP literals,
  `*.example.com`); anything else is refused.
- Output `{ status, writableFolders, networkHosts, message }` with `status`:
  - `granted`: the user chose Allow; the listed folders and hosts are granted for this turn;
  - `denied`: the user chose Deny (or the question was cancelled or timed out); nothing changed;
  - `not-needed`: commands are not sandboxed here, or the sandbox already allows everything asked;
  - `refused`: invalid input, a forbidden folder, the administrator does not allow it, or this task
    cannot ask; the user was not asked.

## The question

- Asked through the approval broker of the task that called the tool (the same path as tool
  approvals and network allowlist asks, so it appears as an approval card, in notifications and in
  the Agents page) with tool name `RequestPermissions` and options policy `sandbox-escalation`.
- Title "Give sandboxed commands more access for this turn?", the reason as the step description,
  and each folder ("Writable folder") and host as a subject.
- Choices: **Allow once** and **Deny** only. No "always" rule, no Full access, no "Other options…".
  Permission modes (Full access included), project rules, `PreToolUse`/`PermissionRequest` hooks
  and the approval reviewer never answer it (reviewer hard limit **outside workspace**). The tool
  call itself needs no approval: the handler asks, so an approval can never be granted by a rule.
- Only what the sandbox does not already allow is asked for: folders inside the workspace (in
  Workspace write), its project folders, its extra writable folders and folders granted earlier in
  the turn are dropped; hosts are dropped when network is on or they are already listed.

## What a grant changes

- The grant is kept in memory by the task's permission service (`PermissionService.grantTurnSandbox`),
  keyed by the turn id. `turnSandboxGrants(turnId)` returns it only for that turn: the next turn,
  a resumed or restarted task, a subagent and a workflow actor start without it.
- **Folders** become writable for Bash commands of the turn in both sandboxed modes
  (`ExecutionSandboxEnforcement.grantedWritableRoots` → `planCommandSandboxPaths`). In Read only, a
  granted folder inside the project stays protected (the project root protection comes last).
- **Hosts**: with network `allowlist` they are added to the allowed hosts; with network `off` the
  command runs with `allowlist` and only the granted hosts (presets are not added), through the
  proxy of `specs/command-sandbox.md`; with `on` nothing is needed. Local addresses need the exact
  host, as for the allowlist.
- Only foreground Bash commands of the turn get the grant. A Bash command with `run_in_background`,
  and an agent terminal (`TerminalStart`), can outlive the turn, so they start without it. A
  foreground command that uses a grant is not moved to the background when it runs long; it ends
  by its timeout, which stops its process group. A running process's OS sandbox cannot be narrowed
  afterwards, and a process that detaches from the command's process group (`setsid`, `nohup … &`
  in a new session, a double fork) is not stopped with it: such a process keeps the granted folders
  and hosts in its sandbox until it exits, also after the turn. The grant therefore limits which
  commands start with more access, not how long a process the user let start with it can run.
- Formatters and `orvlet sandbox` are not affected.
- The privacy filter (`specs/privacy-filter.md`, "Tool egress") counts a turn whose grants add
  network as egress, so restored values are replaced by placeholders before such a command runs.

## Administrator requirements

`specs/managed-policy.md`: when `allowedSandboxModes` does not include `workspace-write`, folder
grants are refused; when `allowedSandboxNetwork` does not include `allowlist`, host grants that would
add network are refused. The user is not asked in either case.

## Prompt profiles

Offered in the Full and Compact profiles (`COMPACT_PROFILE_TOOL_NAMES`), not in Minimal.

## Verification

`apps/orvlet-cli/packages/bootstrap/test/sandbox-escalation.test.ts` (a real app, a scripted
loopback model, a test broker, real `sandbox-exec` on macOS; the "outside" folder is inside the
checkout because temporary folders are always writable):

- Deny: the broker was asked once with `sandbox-escalation`, and a sandboxed write to the folder is
  still denied.
- Allow: the folder is writable by a sandboxed command in the same turn; in the next turn the same
  write is denied again ("operation not permitted").
- A host grant with network off: `curl` to a local server fails before the grant and succeeds after
  it, through the allowlist proxy.
- A `run_in_background` command started after the grant in the same turn cannot write the folder,
  while a foreground command in that turn can.
- `/` is refused without asking.

`apps/orvlet-cli/packages/core/test/request-permissions-denylist.test.ts`: dot-folders of many tools,
`~/Library` folders, `bin` folders, folders on, inside or containing a `PATH` entry, system folders
and folders that contain them (`/opt`, `/usr/local`) are refused; ordinary folders are not.

`apps/orvlet-cli/packages/core/test/present-tool.test.ts` checks that `RequestPermissions` is
registered and the old `request_permissions` is not.
