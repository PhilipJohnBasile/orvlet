# Approval controls

Settings that tighten when Orvlet asks, without turning approvals off. They extend the permission
flow of `specs/tool-approvals.md` and live with the command sandbox policy of a project or the
default policy (`~/.orvlet/cli/command-sandbox.json`, `specs/command-sandbox.md`), so only the user
sets them: a repository cannot. Settings → Command sandbox shows them under each policy
(`CommandSandboxApprovalControlsRows`). A task's permission profile (`specs/permission-profiles.md`)
never changes them; "Apply to project" keeps them.

Ledger rows 1738, 1739, 1746, 1747, 1751, 1813, 1821, 1835 and 1890 (v537 comparator refresh). They
extend rows 25, 48, 123, 143 and 889; no code was copied from the comparators. Batch D-perms2 adds
rows 1826 and 1904 (below), 1817 and 1898 (`specs/command-sandbox.md`, "Asking" and "Unix sockets").

| Policy field | Values | Default |
| --- | --- | --- |
| `denyRead` | Paths and patterns nothing may read (`specs/command-sandbox.md`, "Deny-read rules") | none |
| `outsideReads` | `ask`, `always-ask`, `block` | `ask` |
| `outsideWrites` | `ask`, `block` | `ask` |
| `deletions` | `ask`, `mode` | `ask` |
| `autoReject` | `network`, `outside-write`, `outside-read`, `mcp`, `sandbox-escalation`, `rule-ask` | none |

One owner: the agent runtime that owns the session reads them through the execution port's
`resolveCommandSandbox` (`resolveApprovalControls`, `core/src/tool/executor/approval-controls.ts`)
for every tool call. A missing port or an unreadable settings file gives the defaults. The order in
the permission flow (`permission-flow.ts`) is: mode and rules → hooks → memory files → files
outside the project (with `outsideReads`) → deny-read → private state → restricted profile → secret
files → … → protected files and permanent deletions → declined automatically → the prompt.

## Files outside the project: ask or block

`outsideReads` decides reads (Read, Grep, Glob, ast_grep, security_scan, ResolveConflicts) of a
folder outside the project that is not yet allowed (`specs/tool-approvals.md`, "Files outside the
project"):

- `ask` (default): the existing prompt with **Allow once** (asks again next time), **Allow <folder>
  for this task** and **Allow <folder> for this project** (always), and Deny. Full access does not
  ask, as before.
- `always-ask`: the same prompt in every mode, Full access included. The approval reviewer (Orvlet's
  auto mode) never answers it (hard limit "outside the project").
- `block`: refused in every mode, Full access and Turbo included, with "Reading files outside this
  project is blocked by the user's settings (<folders>)." Folders the user already allowed for the
  project (`ExternalDirectory` rules) or the task keep working; nothing new can be allowed.

`outsideWrites` decides writes (Write, Edit, MultiEdit, HashlineEdit, NotebookEdit, ApplyPatch and the
other file-changing tools) to a folder outside the project that is not yet allowed:

- `ask` (default): the existing prompt; Full access does not ask.
- `block`: refused in every mode, Full access and Turbo included, with "Changing files outside this
  project is blocked by the user's settings (<folders>). Work with files inside the project." Folders the
  user already allowed for the project (`ExternalDirectory` rules) or the task, and the per-user
  temporary folder, keep working. Reads keep their own `outsideReads` rule.

Shell commands are not inspected (the command sandbox limits them).

## Protected files that can make commands run

A file tool that changes (Write, Edit, MultiEdit, HashlineEdit, NotebookEdit, ApplyPatch, ast_edit
with `apply`, CreateDocument, GenerateImage) a file that can make commands run later asks, naming
why: "Protected file: <path> is a <kind>. Changing it can make commands run later, so Orvlet asks
even when edits are allowed automatically." Kinds (`protectedConfigFileKind`, by the path as
written and its resolved target):

- **shell startup file**: `.bashrc`, `.bash_profile`, `.bash_login`, `.bash_logout`, `.profile`,
  `.zshrc`, `.zprofile`, `.zshenv`, `.zlogin`, `.zlogout`, `.kshrc`, `.mkshrc`, `.cshrc`,
  `.tcshrc`, `.login`, `.logout`, `.inputrc`, anything under `.config/fish/` or `.oh-my-zsh/custom/`;
- **Git configuration file**: `.gitconfig`, `.gitmodules`, `.gitattributes`, `.lfsconfig`,
  `.config/git/`, `.git/config`, `.git/hooks/`, `.git/info/attributes`;
- **Git hook configuration**: `.husky/`, `.githooks/`, `.pre-commit-config.yaml`,
  `.pre-commit-hooks.yaml`, lefthook, simple-git-hooks and lint-staged configuration files;
- **package manager configuration**: `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.pnpmfile.*`,
  `pnpm-workspace.yaml`, `bunfig.toml`, `pip.conf`, `pip.ini`, `.config/pip/`, `.condarc`, `.gemrc`,
  `.cargo/config(.toml)`, `.bundle/config`, `.yarn/plugins/`;
- **build tool configuration**: `.envrc`, `.bazelrc`, `mise.toml`, `.mise.toml`, `.config/mise/`,
  `gradle.properties`, `init.gradle(.kts)`, `.gradle/init.d/`, `.mvn/`;
- **editor task configuration**: `.vscode/`, `.idea/`, `.devcontainer/`.

It asks in Ask before changes, **Edit automatically** and plan mode's allowed writes, after an allow
rule or a PreToolUse hook allowed the call, and the approval reviewer never answers it (options
policy `no-always-allow`, which the reviewer treats as a hard limit). Choices: Allow once and Deny.
Full access and Turbo keep their meaning ("do not ask before changes") and do not ask; a deny stays a
deny. Shell commands that write these files are not inspected here: the command sandbox protects
`.git` and the private-state guard protects the user's startup files (`specs/command-sandbox.md`).

## Permanent deletions

With `deletions: ask` (the default) a call that permanently deletes files asks in every mode except
Turbo, also in Edit automatically, Full access and with automatic approval of sandboxed commands:
"Permanent deletion: this command runs rm, which deletes files without the Trash. Orvlet asks before
every permanent deletion, whatever the mode." Allow once and Deny; no rule, hook or the reviewer
answers it. A deny stays a deny.

- **Which calls** (`permanentDeletionReason`): Bash, TerminalStart and RemoteExec commands that can
  run `rm`, `rmdir`, `unlink`, `shred`, `srm`, `find … -delete` or `git clean` anywhere in the line,
  found by the same helper deny rules use (`reachableCommands`: pipelines, subshells, substitutions
  and wrappers such as `sudo`, `env`, `xargs`, `bash -c`); ApplyPatch patches with a
  `*** Delete File:` section.
- **Limits.** A deletion the line cannot show (an interpreter's `os.remove`, a script file, a name
  built at run time) is not detected; the command sandbox remains the security boundary. `mv` to the
  Trash and `git rm` (recoverable from Git) do not ask.
- `deletions: mode` lets the mode decide as before ("Ask before permanently deleting files" off).

## Declined automatically

`autoReject` lists prompt kinds that are declined without asking; approvals stay on for everything
else (`approvalPromptKinds`):

| Kind | Prompts |
| --- | --- |
| `network` | WebFetch, WebSearch and NetworkAccess prompts, and a sandboxed command's request to a host not in the allowlist |
| `outside-write` | The outside-the-project prompt of a writing tool |
| `outside-read` | The outside-the-project prompt of a reading tool |
| `mcp` | Prompts of MCP tools (`mcp__…`) |
| `sandbox-escalation` | Running a command outside the sandbox (`dangerouslyDisableSandbox`), the on-failure retry and RequestPermissions |
| `rule-ask` | Prompts an Ask permission rule caused |

The check runs just before a prompt would be shown, after every deny (a deny stays a deny) and after
the one-use retry approval. The call is refused with `permission_denied` (rule id
`approval.autoReject`) and the model receives "Declined automatically: the user's approval settings
decline prompts for <kind> without asking. Do not retry this call; continue another way or tell the
user what you need. The prompt would have said: <reason>". The two prompts raised while a command
runs (a host outside the allowlist, the on-failure retry) are answered Deny without a prompt; the
command's own output and the sandbox's denial note tell the model.

## MCP tools: allow for this session (row 1826, extends row 739)

An approval for an MCP tool (`mcp__<server>__<tool>`; not the browser's `node_repl` cell) offers
**Always allow in this session** next to **Always allow in this project**
(`buildMcpSessionOption`, `bootstrap/src/permission-options.ts`). Choosing it approves the call and
adds an in-memory allow rule for exactly that tool to the task's permission service
(`grantSessionPermission`); repeated calls to the same tool then run without asking
(`rule.session.allow`, after hard denies and project ask rules, `permission-evaluation.ts`). Other
tools of the same server still ask. The grant is never persisted: a new task or a restart asks
again. A task that is unloaded and resumed in the same process keeps its in-memory session grants
(`specs/queue-to-unloaded-thread.md`). Tools whose options policy forbids "always allow" never get the option.

## Input to elevated commands (row 1904, extends row 51)

A terminal started with `dangerouslyDisableSandbox` runs outside the command sandbox. The terminal
input tracker records that at start (`elevated`), and a `TerminalWrite` to such a terminal asks
before every input, in every mode except Turbo, including Full access and with an allow rule or
hook: "Elevated input: terminal <id> is running outside the command sandbox, so what is typed into
it runs with your full rights." Choices: Allow once and Deny (options policy `no-always-allow`, so
the approval reviewer never answers it). Terminals started inside the sandbox follow the mode as
before. A terminal the tracker does not know is not treated as elevated.

## Rules on input fields

A permission rule's pattern may name an input field of the tool: `Tool(field:value)`, where
`value` may use `*` for any characters (`specs/tool-approvals.md`, "Rule reasons and the rule
tester"). Examples: deny `Agent(subagent_type:general*)` refuses general-purpose subagents (Orvlet's Agent tool has no `model` field: a subagent's model comes from its profile, so the subagent type is the field that selects it); ask
`WebSearch(query:*password*)`; allow `Read(limit:100)`.

- **Matching** (`core/src/permission/parameter-rules.ts`): the pattern is a field rule for a call
  when it reads `<name>:<value>` with `<name>` a field present in the call's input. The field's
  value (a string, number or boolean) is compared with the wildcard pattern, case-sensitive; any
  other value or a missing field does not match. Field rules work for allow, ask and deny alike, for
  every tool (MCP tools included), before the tool's own rule matching; a reason on the rule is
  reported as for other rules.
- **Existing colon forms are unchanged.** `Bash(npm:*)` is still a command prefix and
  `WebFetch(domain:example.com)` a host, because `npm` and `domain` are not input fields of those
  tools. `Bash(command:git push*)` is a field rule on the raw command text (it does not look into
  wrappers like the Bash rule policy does).
- **Validation.** Settings → Command sandbox → Permission rules saves through
  `permissions/rules/update`, which refuses a `field:value` pattern for a built-in tool whose input
  schema has no such field: "Agent has no input field “model”. Its fields are: description, prompt, subagent_type, run_in_background." (result `ok: false`, reason `invalid`; the page shows the message and saves nothing). Tools
  with their own colon forms (Bash, RemoteExec, TerminalStart, TerminalWrite, WebFetch and the
  internal rule keys) and tools whose schema the agent does not know (MCP tools) are not checked.

## Rule justifications

A rule's `reason` is its justification (`PermissionRuleValue.reason`, at most 300 characters,
`specs/tool-approvals.md`, "Rule reasons and the rule tester"):

- a deny rule's reason reaches the model ("Denied by your rule: <reason>") and the timeline row
  ("Denied", with the reason as its output);
- an ask rule's reason is shown in the prompt ("Your rule asks first: <reason>"), and when the user
  answers Deny the model receives the denial with "(Your rule asks first: <reason>)" appended;
- the rule tester and `orvlet execpolicy check` print it ("Denied by Bash(npm:*): use pnpm instead
  of npm").

## Read-only MCP tools without asking

An MCP server's configuration may set `autoApproveReadOnly: true` (Settings → MCP → the server →
**Run read-only tools without asking**; `packages/shared/src/mcp-server-limits.ts`):

- The adapter marks a tool `autoApproveReadOnly` only when the user's configuration says so and the
  server declares the tool `readOnlyHint: true` without `destructiveHint: true`
  (`withMcpReadOnlyAutoApprove`); the server itself can never set it.
- Such a tool runs without a prompt (rule id `mcp.readOnlyAutoApprove`), after hard denies, project
  deny and ask rules, plan mode and explicit allows, like automatic sandbox approval. Every other
  tool of the server, and any tool it does not declare read-only, asks as before. The browser's
  `node_repl` cell and always-ask connector tools are never covered.
- The approval reviewer is not involved; `autoReject: mcp` still declines the tools that ask.
- Trust: the server's declaration is believed. The setting is off by default and the settings page
  says to use it only for a server the user trusts to declare its tools honestly.

## Verification

- Batch D-perms2: `bootstrap/test/mcp-session-allow-row1826.test.ts`,
  `core/test/elevated-terminal-input-row1904.test.ts`,
  `core/test/network-approval-session-row1817.test.ts`,
  `adapters/test/sandbox/unix-socket-seatbelt-row1898.test.ts` (real `sandbox-exec` and a real Unix
  socket server) and `packages/ui/test/commandSandboxUnixSockets.row1898.test.tsx`.
- `apps/orvlet-cli/packages/core/test/approval-controls-v537.test.ts`: the real tool executor with
  a stub execution port that returns a policy: deny-read refusal of Read and a folder Grep that
  leaves the file out; outside reads ask / always ask / block (Full access included); protected files
  ask in Edit automatically and not in Full access; permanent deletions ask in Edit, Full access and
  with an allow rule, not with `deletions: mode`, not for `ls`; each auto-reject kind declines with
  the reason and other prompts still ask; field rules deny `Agent(subagent_type:general*)` and leave
  `Bash(npm:*)` a prefix; the ask rule's justification reaches the model on Deny; read-only MCP
  tools run without asking only when the server declares them read-only.
- `apps/orvlet-cli/packages/bootstrap/test/permission-field-rules-v537.test.ts`: the rules update
  refuses an unknown field of a built-in tool and saves a valid field rule.
- `tests/deny-read-rules.test.ts`: entry validation, glob compilation, matching and Seatbelt rules.
- `apps/orvlet-cli/packages/adapters/test/sandbox/deny-read-seatbelt-v537.test.ts` (macOS, real
  `sandbox-exec`): a sandboxed command and a Full access command cannot `cat` a file a deny-read
  rule covers, an exact `~/` path and a `**/*.env` glob, and can read other files.
