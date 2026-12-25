# Headless CLI: `orvlet exec`, `orvlet review`, MCP configuration and `orvlet send`

The `orvlet` command can run the agent without the terminal UI, check the final answer against a
JSON schema, review local changes, manage the MCP servers the app uses, and post a message to a task
that is open in the running app. Everything runs on this Mac against the provider the user chose;
nothing adds a network listener, telemetry or a hosted service.

This extends the CLI section of the root `README.md`, `specs/change-review.md` (the reviewer),
`specs/mcp-server-mode.md` (the bridge `orvlet send` uses) and `specs/tool-approvals.md` (folder
trust).

Scripts that need more than one message use `orvlet rpc` (`specs/script-rpc.md`): JSON-RPC 2.0 on
standard input and output over the same bridge, with the same confirmations.

## Ownership

- The CLI process (`apps/orvlet-cli/packages/cli`) owns argument parsing, reading the prompt and
  schema files, writing the output file, and the exit code. The agent runtime it starts in-process
  owns the session, tools, permissions and model calls, exactly as for `orvlet -p`.
- The bundled **managing-mcp-servers** skill (guide plugin, `skills/managing-mcp-servers/SKILL.md`,
  ledger row 2260) teaches the agent this surface: prefer `orvlet mcp` over hand-editing, pin package
  versions, keep secrets out of the shareable project file, and name the steps only the user can do
  (trust the folder, sign in). It describes only behavior implemented here.
- `orvlet mcp add|remove|list|get` edit the same MCP configuration files the desktop Settings page
  reads and writes (below). The CLI is the only writer during one command; it keeps every key it
  does not own.
- `orvlet send` never owns task state: it sends one bridge request to the running app, and the
  window that holds the task sends the message through its own conversation (CommandInbox
  admission order unchanged).

## `orvlet exec`

```text
orvlet exec [options] <prompt | ->
```

- **Local startup.** `exec` prepares the same local built-in and personal provider-configuration
  paths as `-p` before starting its in-process runtime. A fresh shell does not need inherited
  provider-path environment variables. Existing explicit paths are preserved; otherwise the CLI
  resolves its bundled catalog and the user's existing configuration location. This preparation
  supplies no provider credentials, selects no model, and performs no download. `exec --help` and
  `exec --version` continue to skip provider preparation. A TUI-only command such as `exec /title`
  can therefore return its local refusal without a configured model or a model request.
- **Prompt.** The single positional argument. `-` reads the prompt from standard input until EOF
  (UTF-8, at most 1 MiB; an empty or whitespace-only prompt is refused with "exec needs a prompt:
  pass text or - to read it from standard input."). `orvlet -p -` reads standard input the same
  way. Standard input is read only when `-` is given.
- **Approval policy.** `--approval-policy deny` is the only policy and the default: any tool call
  that would ask the user is denied, and the model sees the denial as the tool result. Nothing is
  ever approved on the user's behalf, CreateWorkflow and AmendWorkflow included (they always ask,
  so they are denied). Any other `--approval-policy` value is refused.
- **Mode.** `--mode build|plan|edit|yolo`, default `build` (Ask before changes: reading tools run,
  everything that asks is denied). `plan` is read-only. `edit` lets file edits in the workspace run
  without asking (the mode's own rule, not an approval). `yolo` (Full access) must be given
  explicitly on the command line and prints "Full access: tools run without asking for this run."
  on standard error; files that may contain secrets still ask and are therefore denied
  (`specs/tool-approvals.md`). A mode is never inherited from a previous run. The explicit flag is
  the person's choice for this run, so the rule that keeps schedules and remote messages out of
  Full access does not apply to it; the push, merge and tag lock of unattended runs does
  (`specs/dec-2026-audit-council-upgrades.md`).
- **`--output-schema <file>`.** A JSON file (at most 256 KiB) containing a JSON Schema object. The
  prompt sent to the model gets an instruction to answer with one JSON value that matches the
  schema, followed by the schema. After the run, the final assistant message is parsed as JSON (a
  single surrounding Markdown code fence is removed first) and validated with the runtime's JSON
  Schema validator (`validateJsonSchemaValue`, the one tool contracts use). A message that is not
  JSON or does not match exits with code 3 and prints "The final message does not match the output
  schema:" and at most 10 validation errors on standard error. Nothing is retried. The schema is not
  sent as a provider response format, because not every provider supports it; the local check is
  what callers can rely on. An unreadable file, invalid JSON or a schema that is not an object is
  refused before the run starts (exit code 1).
- **`-o, --output-last-message <file>`.** After the run, the final assistant message is written to
  the file (UTF-8, created or replaced atomically through a temporary file in the same folder and a
  rename). It is written even when the schema check fails, so the caller can inspect it; it is not
  written when the run itself failed. A relative path is resolved against `--cwd` (or the current
  directory).
- **`--json`.** Writes one JSON line per session event on standard output, followed by a final
  `{ "type": "result", ... }` line (the existing `--output-format stream-json` format). Without it,
  only the final message is printed.
- **`--base-url <url>`.** Runs this process against one OpenAI-compatible endpoint (`http://` or
  `https://`), with `--model <id>` naming the model it serves (required; refused otherwise). The CLI
  writes a one-run personal provider file (mode 0600, provider id `cli-endpoint`, no credential) in a
  fresh temporary folder and points `ORVLET_PERSONAL_PROVIDER_CONFIG_FILE` at it; the user's own
  provider file is never read or changed. No network call is made by the flag itself (row 1727).
- Other options behave as for `orvlet -p`: `--cwd`, `--model`, `--agent-profile`, `--attach`,
  `--resume`/`--continue`, `--disallowed-tools`.
- **Exit codes.** 0 success; 1 invalid arguments or a failed run; 3 the final message does not
  match `--output-schema`.
- **Failure message.** A failed run prints `Error: <reason> (traceId: <id>)` on standard error
  (`exec` and `-p` alike). The reason is the user-readable root cause recorded for the failed turn
  (the `turn.failed` event's `error.message`, which the desktop shows too), for example a provider
  refusal with the action that fixes it, rather than only the generic "Turn execution failed".

`--output-schema`, `-o` and `--approval-policy` are accepted only by `exec`.

**Fork, standard input, verbatim prompts and usage** (rows 1926, 1863, 1930;
[client-protocol-extensions.md](client-protocol-extensions.md)):

- `--fork <session id>` (exec only) runs the prompt in a new session that starts as a copy of a stored
  session; the source is unchanged. It conflicts with `--resume`, `--continue`, `--model` and
  `--agent-profile`.
- A prompt argument takes standard input as extra input: `exec "<prompt>" -`, or a pipe or file on standard
  input (`producer | orvlet exec "<prompt>"`). The input is appended as `<stdin>` ... `</stdin>`; a
  terminal or socket is never read unasked.
- `--verbatim` (exec and `-p`) delivers the prompt exactly as written: no slash-command dispatch, no
  `!`/`@` expansion; it refuses `--attach` (and `--output-schema`, `-o` for exec).
- The JSON result's `usage` always has `reasoningTokens` next to `inputTokens` and `outputTokens`; with
  `stream-json` each `turn.completed` event reports its own usage.

## `orvlet -p` and `--target`

`orvlet -p <prompt | ->` (`--prompt`) and `orvlet --target <objective>` run with the same strict
defaults as `exec` (owner decision, wave 8):

- **Default mode `build`** (Ask before changes). `plan` and `edit` behave as for `exec`.
- **Deny.** Anything that would ask the user is denied and the model sees the denial as the tool
  result; nothing is auto-approved, CreateWorkflow and AmendWorkflow included. (Before wave 8, `-p`
  defaulted to `yolo` and approved CreateWorkflow and AmendWorkflow headlessly; that is gone.)
- **Full access** only with an explicit `--mode yolo`, which prints the same notice as `exec`
  ("Full access: tools run without asking for this run.") on standard error. Files that may contain
  secrets still ask and are therefore denied.
- Callers that need edits pass `--mode edit` (for example `orvlet eval`, `specs/evaluations.md`);
  tests with scripted models that need Full access pass `--mode yolo` explicitly.

### Configured tool approvals

`permission.allowedTools` in `~/.orvlet/cli/config.json` (or from the environment or `--config`)
names tools that run without asking in `exec`, `-p` and `--target`, MCP tools included (by their
model-visible name, `mcp__<server>__<tool>`). Names match exactly; a server prefix such as
`mcp__writer` does not allow that server's tools. The allow list applies after hard denies,
`permission.disallowedTools`, project deny and ask rules and plan mode, so a listed tool still
cannot run where those forbid it; always-ask tools, the command-sandbox escape and a read-only
profile are not bypassed either. A project file cannot set it (`specs/project-config-trust.md`),
and `--restricted` empties it.

Configuration layers merge per key within each section: a higher layer that sets only
`permission.mode` (the CLI layer always does) keeps the user's `allowedTools`, `disallowedTools` and
other permission keys, and the same holds for every other section. Lists are replaced by the higher
layer, not unioned, except the project deny lists. (Before 2026-10-17 each section merge read the
layer it had just assigned, so the CLI's mode erased the user's `allowedTools` and an allowed MCP
tool was denied in `-p` unless the run used `--mode yolo`.)

## Restricted mode (`--restricted`)

One switch for unattended runs (CI, evaluations, scripts) that must not reach the shell, the
network or the rest of the Mac, whatever the user's or the project's settings say. Accepted by
`orvlet exec`, `orvlet -p`, `orvlet --target` and `orvlet eval` (which passes it to every case run);
any other command refuses it ("--restricted can only be used with exec, --prompt, --target or
eval.").

- **No asks.** Every tool call that would ask the user is denied (the `exec` deny broker, also for
  `-p` and `--target`); nothing is approved on the user's behalf.
- **Risky tools removed.** These tools are not offered to the model and are refused if called
  (they join `--disallowed-tools`; the list lives in `@orvlet/shared/restricted-mode`,
  `RESTRICTED_MODE_DISALLOWED_TOOLS`): shell and code (`Bash`, `TerminalStart`, `TerminalWrite`,
  `TerminalRead`, `TerminalClose`, `UserTerminalRead`, `RunCode`, `js`, `Monitor`, `Debug`,
  `RunRoutine`, `security_scan`, `security_baseline`, `security_trace`, `security_history`,
  `security_finding`, `security_validate`, `security_review`, `CreateWorkflow`, `AmendWorkflow`,
  `ResumeWorkflowRun`, `EvalWorkflowSnippet`, `TeamDispatch`, `TeamElect`), network (`WebFetch`,
  `WebSearch`), the Mac and devices (every Computer Use and app control tool, `IosSimulator`,
  `AndroidEmulator`), and changes that outlive the run (`PluginManager`, `RequestPermissions`,
  `CronCreate`, `CronUpdate`, `CronDelete`). Subagents inherit the list.
- **User and project runtime settings are skipped.** Restricted runs do not parse or merge user or
  project runtime config files, including user/project `.agents/mcp.json`. Their application config
  starts from system defaults, followed by environment settings and explicit CLI `--config`
  overrides. The separate Provider Registry remains available for the user's selected provider,
  model, credentials and endpoint so inference can run without fabricated authorization. Consequently
  MCP servers and configured hooks are not started, and no user/project plugin, feature or permission
  setting changes the run. `permission.allowedTools`, `permission.autoApproveHighRisk` and
  `permission.allowMediumRiskInAuto` from explicit CLI/environment settings are still forced to the
  restricted values; the project's saved "always allow" rules are not consulted (deny rules still
  apply, and anything that would ask is denied). `--enable mcp` together with `--restricted` is
  refused. The same skip applies to every lookup a restricted run makes before startup: the
  storage root of `orvlet eval --restricted`, the storage root of a requested `--agent-profile`,
  and the one-time import of the old CLI provider config, which a restricted run never performs.
  Agent profile definitions themselves (user `agents/` and project `.orvlet/agents/` files) still
  load because they are chosen explicitly or by delegation, and subagents inherit the restricted
  deny list.
- **No Full access.** `--mode yolo` (or a `permission.mode` of `yolo` from `--config`) is refused
  with "--restricted cannot be combined with Full access (--mode yolo)." and exit code 1. `build`
  (the default), `plan` and `edit` are allowed; in `edit` the only writes that run without asking
  are file edits inside the workspace, because anything else asks and is denied.
- **Announced.** Standard error gets "Restricted mode: shell, code, network and device tools are
  off; anything that would ask is denied." before the run.
- **`orvlet eval --restricted`** adds `--restricted` to each case's agent command (a case's mode is
  `build`, `edit` or `plan`; evaluation cases never use Full access).

## `orvlet execpolicy check`

```text
orvlet execpolicy check [--cwd <dir>] -- <command>
```

- **What it checks.** Reads the active local project's permission rules from the same local session
  store used by the Orvlet app and evaluates the supplied command with the core Bash rule evaluator
  (`specs/tool-approvals.md`, “Rule reasons and the rule tester”). The result follows the runtime's
  deny, ask, allow order and includes the deciding rule and its reason when present. It prints the
  same decision wording as Settings, such as `Denied by Bash(npm:*): use pnpm instead of npm`,
  `Asks: Bash(git push*)`, `Allowed by Bash(pnpm test:*)`, or
  `No rule matches: the task's permission mode decides.` A deny or ask result for a line the rules
  cannot follow, such as a shell script file (`sh plan.sh`), adds the same fail-closed sentence as
  Settings (`specs/tool-approvals.md`, "Shell scripts are opaque").
- **Scope.** Without `--cwd`, the current directory is used. `--cwd` must appear before `--`; the
  command after `--` is passed as text and is never interpreted as CLI options. Quote shell
  operators in the caller's shell, for example
  `orvlet execpolicy check --cwd ./repo -- 'npm install && git push'`. This command checks the
  local host's project rules only; a filesystem path is not treated as a remote workspace identity.
- **Safety.** The command is never run. The rule test does not include permission mode, the command
  sandbox or secret-file checks. It loads no model, provider or network service. It reads the local
  configuration needed to locate the session database. If the database does not exist, it checks
  against an empty ruleset without creating it. An existing database is opened through Orvlet's
  normal SQLite startup path, so pending storage migrations may run; the command does not change
  rules, configuration or project files.
- **Exit codes.** 0 when the check completed, including when no rule matched; 1 for invalid syntax
  or when the local rules could not be read.

## `orvlet trust`

```text
orvlet trust [path] [--yes]
orvlet trust --revoke [path]
orvlet trust --list [--json]
```

Folder trust from a terminal (`specs/tool-approvals.md`, "Folder trust"), so CLI-only users can turn
on what trust unlocks without the app.

- **Folder.** `path` defaults to the current directory. The folder must exist; it is recorded by its
  real path (symbolic links resolved), which is what language servers look up (`specs/lsp.md`,
  "Folder trust"), and the command prints that path. A remote workspace identity is not a path and
  cannot be trusted here.
- **Trust.** Prints the real path and what trust unlocks on this machine: the editor's and the
  agent's language servers (`lsp_*` tools), environment setup scripts and servers, recipe success
  checks, project hooks (each still needs its own review) and project MCP servers (each still needs
  its approval); and that none of these approves agent commands. On a terminal it asks "Trust this
  folder? [y/N]" and records nothing unless the answer is `y` or `yes`. Without a terminal it
  refuses unless `--yes` is given ("Pass --yes to trust without a prompt.").
- **Revoke.** Records `untrusted` for the folder (no prompt: it only turns things off). Running
  language servers of that folder stop (they watch the file).
- **List.** Prints every recorded folder with its decision, source and date; `--json` prints the
  entries as JSON, with whether the desktop migrated the file. Every gate needs an explicit
  `trusted` decision, so on a CLI-only install a folder is untrusted until this command trusts it
  (`specs/project-config-trust.md`).
- **File.** The same `~/.orvlet/cli/folder-trust.json` the app writes, with the same record shape
  (`{ decision, decidedAt, source: "cli" }`), under the same file lock, written atomically with mode
  0600. The `migrated` flag and unknown entries are kept. A file that cannot be read or parsed is
  never rewritten: the command fails with the reason.
- **Exit codes.** 0 when recorded (or listed); 1 for an invalid argument, a missing folder, a
  declined prompt, a refused non-interactive run or an unreadable file.

## `orvlet review`

```text
orvlet review [--uncommitted | --staged | --base <ref> | --commit <sha> | <from>..<to>] [--json]
```

### Local Git review, pre-commit hook and pre-push (pull request) hook

```text
orvlet review (--staged | --branch <ref>) --local-model <id> --base-url http://127.0.0.1:<port>/v1 [--fail-on P0|P1|P2|P3] [--json] [--cwd <dir>]
orvlet review --pre-push --local-model <id> --base-url <url> [--fail-on P0|P1|P2|P3] [--cwd <dir>]   (run by Git; reads ref updates on stdin)
orvlet review hook show|install|remove [--pre-push] [--local-model <id> --base-url <url> [--fail-on P0|P1|P2|P3]] [--yes] [--cwd <dir>]
```

For example, `orvlet review --staged --local-model local-coder --base-url http://127.0.0.1:1234/v1 --fail-on P1`
reviews the index with a running, keyless OpenAI-compatible server you trust. The server
receives the patch and controls its own retention and forwarding. A loopback connection
alone cannot establish where that server runs inference.

The CLI owns this single review. It reads the staged diff or `<ref>...HEAD` through hardened
Git, checks the complete input, then sends one nonstreaming Chat Completions request to the
named model. It accepts only literal HTTP loopback at `127.0.0.1` or `[::1]` with an explicit
port and `/v1`. It never follows redirects, uses inherited proxies, reads provider secrets,
starts a model, invokes a tool, loads repository instructions, or retries. The patch is
untrusted data. The request excludes unstaged edits, untracked files and absolute workspace
paths added by the CLI. If Git supplies a temporary index, it must belong to the worktree.
The CLI checks the diff again before reporting a result and rejects a changed diff. Each
invocation stands alone without a session, replay or stored result.

The review refuses secret file paths and detected credentials, including deleted lines,
context and filenames. Detection is heuristic. Inspect sensitive changes before use.
A skipped or clipped patch, ambiguous path, or input over the review limits below stops the
review before the request. Empty input makes no request. Invalid options, incomplete Git
output, a timeout (10 minutes), redirects, replies over 1 MiB, tool calls, malformed findings
or findings outside the supplied files fail with status 1. The answer must be a single JSON
object with a findings array and optional text summary. Errors omit patches, response
bodies and credentials. The CLI renders validated, ranked findings as text or `--json` and
returns 2 if a priority is at least as urgent as `--fail-on` (P0 is most urgent), otherwise 0.

The optional hook runs the staged check with the same explicit endpoint and model, defaulting
to P1. Without model flags it runs `orvlet review --staged --offline` using only CPU rules.
`show` previews the script and reports installation status. `install` shows the script and asks
for confirmation (`--yes` for noninteractive use). It pins the installing executable and
stores no credentials. Installation is limited to the default Git hooks directory and
refuses existing hooks, custom hook paths or symlinks. Linked worktrees share the hook.
`remove` deletes only an unchanged Orvlet review hook of the selected kind.
`git commit --no-verify` skips it once. No hooks are installed automatically.

**Pull request hook (`--pre-push`).** `hook install --pre-push` installs a separate, opt-in Git
`pre-push` hook (row 3411) with the same rules as the pre-commit hook: shown and confirmed
first, written with an exclusive link, never over an existing hook, custom `core.hooksPath` or
symlink, and removed only while unchanged (`hook remove --pre-push`; `hook show --pre-push`
previews and reports status). The two hooks are independent and can coexist, and each command
touches only its own hook file. The pre-push hook always reviews with a local model, so
`install --pre-push` requires `--local-model` and `--base-url` (default `--fail-on P1`); it has no
CPU-only form. Nothing is installed automatically.

When Git runs it, `orvlet review --pre-push` reads Git's ref-update lines from standard input
(at most 20 lines and 64 KiB; a terminal on standard input is refused). Each update reviews exactly
the commits being pushed: the net diff from the merge base to the pushed commit, which is
the diff a pull request for that branch would show. For an existing remote branch the base is
`git merge-base <remote tip> <pushed commit>`, and a remote tip missing locally stops the check
(fetch first). For a new remote branch the base is the single boundary commit of
`git rev-list --boundary <pushed commit> --not --remotes`; no boundary means a new history
(compared with the empty tree), no commits means nothing to review, and several boundaries stop
the check as ambiguous. Deletions, and pushed objects that are not commits, are skipped. Each
review uses the same complete-diff, secret-refusal, loopback-only, single-request rules as the
staged review, and a skipped, clipped or oversized patch stops the push. A finding at or above
`--fail-on` exits 2, and any review error exits 1; both make `git push` refuse. Review
results go to standard error so Git shows them. No ref is read from the network, nothing is
fetched, and only the selected patches go to the loopback server.

The documented bypass is `git push --no-verify`, which skips only that push; removing the
hook with `hook remove --pre-push` disables it permanently. The bypass cannot be set from
the review text.

Plain `--staged`, `--branch` and `--offline` retain the rule checks described in
`specs/council-r2-wave-b1-cli-wiring.md`. The existing `--model` option selects the general
agent reviewer, which can use a remote provider and read other files. Local review requires
`--local-model`. Verify both modes, refusals and hook behavior with
`apps/orvlet-cli/packages/cli/test/review-local-model.row3411.test.ts`,
`review-push-hook.row3411.test.ts` and the corresponding `review-local-model-built.row3411.test.ts`
fixture. Scripted responses do not qualify a resident model; the app-served model check is
recorded under `docs/parity-workstreams/receipts/launch-fixes-20261218/row3411/`.

### Agent review

- **Local startup.** Like `exec` and `-p`, `review` prepares its local provider configuration paths
  at the CLI entrypoint; it does not require those paths to be inherited from a desktop process.
  Existing explicit paths and provider/model choices are preserved. Help and version skip this
  preparation, and an empty diff still avoids creating an agent runtime or calling a model.
- **What is reviewed.** Default and `--uncommitted`: everything not committed (the working tree and
  the index compared with `HEAD`, plus untracked files that Git does not ignore, shown as added
  files). `--staged`: the index compared with `HEAD`. `--base <ref>`: the commits of the current
  branch since it left `<ref>` (`git diff <ref>...HEAD`). `--commit <sha>`: that commit's changes.
  `<from>..<to>` or `<from>...<to>`: that range. A repository without commits is compared with the
  empty tree. Only one source may be given.
- **Refs.** A ref must match `[A-Za-z0-9._/~^@{}:+-]`, may not start with `-` and is at most 200
  characters, so it can never be read as a Git option. Git runs with an argument array (no shell),
  `--no-color`, `--no-ext-diff` and `core.quotePath=false`, in `--cwd`.
- **Limits.** The same as the Review pane (`specs/change-review.md`): at most 40 files and 200,000
  characters of patch, a file's patch cut at 40,000 characters; binary, deleted and oversized files
  are skipped and listed ("3 files were not reviewed: …"). Untracked files larger than 256 KiB or
  containing NUL bytes are skipped as binary or too large.
- **The reviewer.** `app.reviewChanges` of the agent runtime: read-only tools only, a broker that
  denies every prompt, at most 12 model requests, the Subagent/Approval-reviewer role model or the
  session model (`--model` sets the session model). The CLI adds a 10-minute limit. Progress goes to
  standard error as "Reviewing…" / "Reading <path>" lines (text mode only).
- **Output.** Text: the verdict line (`formatChangeReviewVerdict`), then the findings ranked by
  priority and severity, each as `[P1] path:12-14 Title` followed by the body indented, the
  summary, the skipped files, and the model and token usage. `--json`: one JSON object
  `{ source, verdict, findings, summary?, skipped, model, usage, costUsd?, requestCount }`.
- **Exit codes.** 0 when the review completed (whatever it found) or there was nothing to review
  ("No changes to review."); 1 when Git failed, the directory is not a repository, the arguments are
  invalid, or the review failed.

## MCP configuration

```text
orvlet mcp add <name> [--scope user|project] [--env KEY=VALUE]... [--header "Name: value"]...
                      (--url <url> [--transport http|sse] | -- <command> [args...])
orvlet mcp remove <name> [--scope user|project]
orvlet mcp list [--scope user|project] [--json]
orvlet mcp get <name> [--scope user|project] [--json]
orvlet mcp login <name> [--scope user|project] [--no-browser]
orvlet mcp logout <name> [--scope user|project]
orvlet mcp cost <name> [--scope user|project] [--cli <command>] [--json]
```

`cost` reports a server's tool-schema context tokens against an installed CLI's help text and
suggests disabling a redundant server (`specs/mcp-cli-token-cost.md`).

- **Sign-in storage.** `login` keeps the sign-in in OS-backed storage (`specs/mcp-oauth-storage.md`):
  the shared credential file encrypted with a key in the macOS login Keychain, or, for an agent
  under the desktop, the Host's store. `logout` removes every sign-in record of that server, so
  the next connection or `login` signs in again. Without OS credential storage (Linux) `login`
  stops before registering a client.

- **Files.** User scope (the default): `~/.orvlet/cli/config.json`, key `mcp.servers`. Project
  scope: `<cwd>/.orvlet/config.json`, key `mcp.servers`. These are the files Settings → MCP and the
  agent runtime read (`packages/desktop/src/main/mcpUserDirectory/`). When the `.orvlet` file of a
  scope has no servers, the app reads `.agents/mcp.json` of that scope instead; `list` and `get`
  show that effective view and say which file each server comes from. `add` always writes the
  `.orvlet` file; when that makes `.agents/mcp.json` servers of the same scope stop being read, it
  names them on standard error.
- **Project scope requires folder trust.** `--scope project` writes, removes or logs in only when
  the folder (key `workspaceIdentity?.trim() || workspacePath`, here the resolved `--cwd`) is
  recorded as trusted in `~/.orvlet/cli/folder-trust.json` (`specs/tool-approvals.md`, "Folder
  trust"). Otherwise: "This folder is not trusted. Open it in Orvlet and choose Trust, then try
  again." and exit code 1. Reading (`list`, `get`) needs no trust.
- **Validation.** Names match `^[A-Za-z0-9_-]{1,64}$`. The new entry is validated with the agent's
  configuration schema (`OrvletConfigFileSchema`) before anything is written. `add` refuses an
  existing name ("A server named “x” already exists in … Remove it first."). A URL must be `http:`
  or `https:`. `--env` is only for command servers and `--header` only for URL servers.
- **Writes.** Read, change one key, write through a temporary file with mode 0600 and a rename.
  A file that exists but is not valid JSON, or whose `mcp.servers` is not an object, is never
  overwritten: the command stops and names the file. All other keys and servers are kept byte for
  byte in value (the file is re-serialized with two-space indentation).
- **Secrets.** `list` and `get` never print environment values or header values, only their names
  (`env: API_KEY=…`). Nothing is logged.
- **`login`.** Only for `http`/`sse` servers. Runs the agent's MCP OAuth authorization
  (`runMcpInteractiveAuthorization` through the MCP adapter, the same flow and credential store the
  app uses) by connecting the one server: the authorization URL is printed on standard error and
  opened in the default browser unless `--no-browser`; the local callback listener is the adapter's
  loopback listener. The connection is closed afterwards. It reports "Signed in to “x”." or the
  failure. It is the only subcommand that uses the network, and only towards the server's own URL
  and its authorization server.
- The running app notices changes the next time it reloads MCP settings (Settings → MCP refresh or
  a new task); the CLI does not signal it.

## MCP setup wizard

Row 2672. `/mcp add` (no arguments) in the terminal agent starts a guided wizard, one answer per step in the
composer input: server name, transport (`stdio`, `http`, `sse`), command with arguments or URL, scope
(`user` or `project`; `project` is refused while the folder is not trusted), optional environment variables
(command servers) or headers (URL servers), then a review of the exact entry and a `yes` to write. Env and
header values are secrets: their steps use the masked input, the answers are sent as `/mcp wizard-secret`
(transcript shows `<redacted>`, kept out of input history) and the review shows `KEY = ****`. `cancel` at
any step, `Esc`, or anything but `yes` at the review writes nothing. The wizard is a pure state machine
(`mcp-config/wizard.ts`); the write runs `orvlet mcp add` code (`runMcpConfigCommand`), so parsing,
validation, trust and duplicate checks are identical to the command line.
Tests: `apps/orvlet-cli/packages/cli/test/mcp-wizard-row2672.test.ts`.
Executed: that test (state machine, masking, write in an isolated HOME, duplicate refusal). Not run: a
real terminal session of the wizard.

## `orvlet send`

```text
orvlet send <task-id> <message | ->
```

- Posts `message` (or standard input with `-`, at most 20,000 characters, not empty) to an existing
  task open in the running app, through the MCP bridge (`specs/mcp-server-mode.md`, method
  `tasks.send`). The bridge rules apply unchanged: the app must be running with “Use Orvlet from
  other apps” on, the bridge file and socket must be private, and the user confirms the message in
  Orvlet before it is sent (“orvlet send” wants to send a message to “<task>”). The message is
  delivered like a composer message (the task's current mode, model and follow-up setting;
  CommandInbox ordering). A bridge client cannot answer approvals, change the mode or model, or stop
  the task.
- Refusals exit 1 with the bridge's message: app not running or switch off ("Orvlet is not running,
  or “Use Orvlet from other apps” is off (Settings → MCP). Nothing was done."), unsafe files, unknown
  task (`not_found`), the user declined or nobody answered within 50 seconds (`refused`), busy.
  Nothing is retried or queued for later.
- Success prints "Sent to <task-id>." (exit 0).

## `orvlet read-state`

```text
orvlet read-state <task-id> [--set read|unread --revision <revision>] [--json] [--bridge-file <path>]
```

- Reads the read/unread receipt of a task open in the running app through the MCP bridge (methods
  `tasks.readReceipt`, `tasks.setReadReceipt`; `specs/mcp-server-mode.md`): the state, when the first
  unread result arrived, and the opaque revision (`specs/task-quick-actions.md`, "Read-state receipts").
  No runtime is loaded and nothing is retried.
- `--set read|unread` changes the receipt and requires `--revision` (the revision of the last read).
  When the revision is no longer current the task is not changed, the current receipt is printed, a
  note goes to standard error and the exit code is 2. `--json` prints the receipt (and the `status`) as
  one JSON line. Other failures (app not running, switch off, unknown task) exit 1 with the bridge's
  message.

## `orvlet cards`

```text
orvlet cards schema
orvlet cards guidance [--profile full|compact]
```

- Prints the answer-card contract for external agents and MCP servers (ledger row 1956), so they
  can be prompted to emit valid `orvlet-ui` records. It is a light command: no runtime, provider
  or storage is loaded, and nothing is written.
- `schema` prints one JSON document — `kind: "orvlet-answer-card-schema"`, `schemaVersion`
  (currently 1), the CLI version, and the AnswerCard tool's name, description, card types and
  `inputSchema` — taken unchanged from `@orvlet/shared` (`answer-card-tool`), the same schema the
  desktop agent's constrained decoders use. The renderer's strict parser remains the only
  authority on what is shown.
- `guidance` prints the interactive-answers prompt text the desktop defaults carry: the Full text
  by default, the Compact text with `--profile compact`, both unchanged from
  `@orvlet/shared` (`prompt-templates`).
- Usage errors (an unknown subcommand or profile) print the usage to standard error and exit 1;
  `--help` prints it to standard output and exits 0.

## Verification

- `apps/orvlet-cli/packages/cli/test/provider-runtime-env.test.ts`: `exec` and `review` resolve the same local
  paths as `-p` using an empty fixture catalog; explicit paths are retained; help, version and
  unrelated utility commands skip preparation. The built CLI is also exercised in a fresh HOME
  and working directory with no provider-path variables or credentials: `exec /title` and its
  field-setting variant return the TUI-only response without selecting or calling a model.
- `apps/orvlet-cli/packages/cli/test/headless-exec.test.ts`: the built CLI against a scripted
  OpenAI-compatible model on 127.0.0.1 in an isolated home: prompt from standard input, empty
  standard input refused, `-o` written atomically, `--output-schema` pass (exit 0) and mismatch
  (exit 3, file still written), invalid schema file refused before any model request, `--json`
  event lines ending in a result line, a Write tool call denied in the default mode (the file is
  not created), `--approval-policy allow` refused, exec-only flags refused elsewhere; for `-p`: the
  headless broker denies CreateWorkflow and AmendWorkflow, a Write is denied in the default mode,
  and runs with an explicit `--mode yolo`, which prints the Full access notice.
- `apps/orvlet-cli/packages/cli/test/restricted-mode.test.ts` and
  `apps/orvlet-cli/packages/adapters/test/config-restricted-settings-v153-row1384.test.ts`:
  `--restricted` scope checks, source skipping before user/project config parsing, ordinary config
  loading unchanged, explicit CLI overrides retained, saved allow rules ignored while deny rules
  apply, risky tools/MCP/hooks off, Full access refused, and the built CLI against a scripted model
  on 127.0.0.1 in an isolated home. `orvlet eval --restricted` runs each case agent restricted.
- `apps/orvlet-cli/packages/bootstrap/test/evaluation-restricted-storage-root.v153-row-1384.test.ts`:
  the eval storage-root and `--agent-profile` storage-root lookups do not parse malformed user or
  project config when restricted, and the unrestricted lookup still does.
- `apps/orvlet-cli/packages/cli/test/headless-review.test.ts`: diff collection and splitting on a
  scratch Git repository (uncommitted with an untracked file, staged, base, commit, range, empty
  repository, unsafe ref refused, limits), and `orvlet review` end to end with a scripted reviewer
  answer (text and `--json`), and "No changes to review.".
- `apps/orvlet-cli/packages/cli/test/mcp-config-command.test.ts`: add/list/get/remove in an
  isolated home for both scopes, project scope refused without trust and allowed with it, invalid
  JSON never overwritten, other keys kept, duplicate names and bad names refused, secret values
  never printed, `.agents/mcp.json` effective view, `login` refused for a command server.
- `apps/orvlet-cli/packages/cli/test/send-command.test.ts`: `orvlet send` against a fake bridge on a
  real Unix socket (hello with the token, `tasks.send` params), refusal when the bridge is off, and
  the bridge's `refused` / `not_found` answers.
- `tests/mcp-bridge-server.test.ts`: Main's `tasks.send` confirmation (confirmed, declined, timed
  out, unknown task) and relay.
- `apps/orvlet-cli/packages/cli/test/mcp-oauth-e2e.test.ts` runs the MCP adapter's OAuth against an
  OAuth-protected MCP server on 127.0.0.1 (discovery, dynamic client registration, PKCE S256
  authorization through the loopback callback, code exchange, use of the stored token, refresh
  before expiry and refresh-and-retry after a 401) with an injected credential store standing in
  for the OS-backed one. The same file runs the shipped `orvlet mcp login` (signs in, stores only
  `enc:kc:v1:` records, a second login needs no browser), `orvlet mcp logout` (the next login asks
  again), and shows that without an OS store login stops before registering a client
  (`specs/mcp-oauth-storage.md`).
- `orvlet send` joined source-desktop acceptance is qualified below.


### Joined `send` desktop qualification

The row923 acceptance fixture uses the built CLI and a source-built desktop in a disposable home.
The real private socket/token handshake, Main confirmation, renderer conversation lease, Local Host,
stdio agent and session persistence remain production owners. A scripted loopback provider makes
turn order observable; it is not evidence of a particular external or local inference provider.

Qualified joined gates (2026-09-27):

- Enable the bridge through the actual Settings switch. A built CLI request to an unknown task and
  a request while the switch is off refuse without creating a turn. Private bridge/socket modes
  are checked without printing the token.
- Create two tasks through the composer, restart the app/Host, keep another task selected, then
  deliver a quoted CLI message to the saved task. The actual macOS sheet must be answered with
  **Send** through native UI interaction; neither the dialog nor the task dispatch may be stubbed.
- Answer another actual native sheet with **Don't Send** and verify no provider turn or saved user
  message results. The timeout/refusal source tests remain separate from real UI acceptance.
- While an existing turn is held by the scripted provider, send a multiline message on standard
  input. The confirmation and accepted command must retain the task's queue setting, model and
  mode, and the queued message must reach the provider only after the held turn is released.
- Restart again and read the actual saved transcript. Accepted input/replies remain present; refused
  input is absent. No fixture can mutate a real user profile or bypass normal task approval flows.

The fixture prints the isolated app PID and a per-sheet coordination file before submitting each
request. The operator readies native UI control, creates that fixture-owned marker, then clicks the
specified button in the real sheet before the production 50-second timeout. This coordination only
starts the test request; it cannot approve it. If native UI control is unavailable on a later run, that run cannot claim
real-confirmation acceptance.

Qualified receipt: `orvlet-acp-test-ln2ceq/receipt.json` under the host temporary directory, 8/8
recorded checks passed with zero renderer errors. Root used CUA on the exact disposable Electron
application and physically clicked **Don't Send**, then **Send** for the saved-task and busy-task
cases. No approval stub or production source change was needed. Five expected provider turns were
observed: two seeds, saved-task CLI argv, held active turn, queued multiline stdin. Three Electron
processes exercised initial setup and two fresh app/Host launches; final transcript and controls
were restored. Actual local-provider inference, remote Host delivery and signed-package acceptance
remain separate gates.

Focused source tests passed 27/27: CLI send, Main bridge/socket/refusal limits, confirmation text and
UI workspace/task projection. The worker's initial restricted run could not bind the local Unix
socket and lacked the UI TypeScript path mapping; the qualified run used approved local IPC and
`TSX_TSCONFIG_PATH=packages/ui/tsconfig.json`. These tests do not replace the native-sheet receipt.

## Adapter helper ownership

Headless browser request waiting and error projection, MCP authorization utilities, skill frontmatter parsing
and command-proxy protocol projection stay behind the existing adapters. Their extracted helper
modules retain the original deadlines, cancellation outcomes, parsing/refusal rules and return
values. Managed browser control, the interactive authorization transaction, NodeSkillAdapter and
CommandNetworkProxy remain the sole owners of their existing mutable state. Package entrypoints,
network and credential admission, public exports and the 400-line source limit remain unchanged.
No helper starts a new accepted queue, listener, credential store or retry path.

## Run reasons and caps

`orvlet -p` and `orvlet exec` add `terminalReason` (a closed set) to their `json` and `stream-json`
result, accept `--max-turns`, `--max-budget-usd` and `--token-budget`, and report a failure before the
turn as `setup_failure`: [sdk-host-control.md](sdk-host-control.md) (rows 1785 and 1894).

## MCP setup wizard and multi-line paste in the terminal agent (row 2672)

`/mcp-add` in the terminal agent (TUI) is a guided way to add a custom MCP server without remembering `orvlet mcp add`'s flags.
- **Four questions** in the TUI's own question panel: how the server runs (Command or Web address), its name, its command line or
  https address (the panel's Other: press `o`, type, Enter), and where to save it (User or Project). Cancel at any step adds nothing.
- **Same command.** The answers become `orvlet mcp add <name> --scope <scope> (--url <address> | -- <command> [args...])` and the host
  runs it (`addMcpServer` in `tui-command.ts` -> `runMcpConfigCommand`), so the name rule, URL validation, "already exists" and the
  project-trust rule are the CLI's. The result text is shown as a system line; the new server is used from the next session.
- **Never the model.** The wizard does not send anything to the model and logs no command line.
- **Paste mode.** Pasting several lines into the prompt keeps the lines in the editor (a very large paste becomes a sized
  placeholder, specs/tui-large-paste) and Enter submits the whole text as one message.
Code: `apps/orvlet-cli/packages/tui/src/app-mcp-add-wizard.ts`, `app-submit-controller.ts`, `types.ts`. Tests:
`tui/test/tui-mcp-add-wizard.row2672.test.tsx` (the real renderer and key presses; multi-line paste), `cli/test/mcp-add-wizard-host.row2672.test.ts`
(real config files, repeat refused, bad URL refused, untrusted project refused).
Limit: the wizard asks for command servers' arguments as one line (quotes honoured, no shell); environment variables and headers are
set with `orvlet mcp add --env/--header`.
