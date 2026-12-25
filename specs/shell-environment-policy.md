# Shell environment policy

## Goal

Processes the agent starts inherit the environment of the agent process. That environment often
holds credentials the user exported in a shell start-up file (`GITHUB_TOKEN`, `OPENAI_API_KEY`,
`AWS_SECRET_ACCESS_KEY`), and before this feature every shell command, hook and MCP server received
all of them. The shell environment policy decides which inherited variables reach those processes,
and strips secret-looking variables by default, with an explicit allowlist for the ones a project
needs.

Reference: Codex `shell_environment_policy` (`inherit`, `exclude`, `include_only`, default
excludes).

Ledger row 894 includes a persisted literal `set` map in the same policy. The Settings editor,
validated saved map and real child-process effects must all be qualified before this row is Have.

## Consumers

The policy applies to the environment **inherited from the agent process** of:

- the Bash tool (foreground and background commands);
- interactive terminals the agent starts (`specs/interactive-terminals.md`);
- hooks (`specs/hooks.md`), formatters run after edits (`specs/auto-format.md`), the debugger and
  every other command the runtime starts through its execution port;
- MCP servers started over stdio by the agent runtime (user, project, plugin, inherited and
  Host-supplied servers);
- language servers started by the Local Host editor pool (`packages/services/src/language-servers/`)
  and by the agent runtime LSP pool (`apps/orvlet-cli/packages/adapters/src/lsp/`);
- workflow script child processes (`apps/orvlet-cli/packages/bootstrap/src/app/script-workflow-process.ts`).

Variables a configuration sets explicitly are the user's own choice and are kept: an MCP server's
or language server's `env` (including values the Host expanded from `${VAR}` references,
`specs/config-inheritance.md`), project environment variables (`specs/project-environments.md`),
hook plugin variables, and the variables Orvlet itself adds (the sandbox mode, the network
allowlist proxy, text encoding, the parent-death watchdog). The user's own integrated terminal is
the user's shell and is not affected.

- **`ORVLET_SESSION_ID`** (row 1900): every command started by the Bash tool, foreground or
  background, receives this variable with the id of the task (session) running it, so scripts and
  skills can tell which task they run in. It is the same variable hooks and custom commands
  already receive. Orvlet sets it after the inherited environment and the policy's `set` values,
  so neither can spoof another task's id; the user's own terminal never gets it from Orvlet.

## Integrated terminal identity (row 2206)

A shell in the integrated terminal belongs to the account that runs Orvlet, not to whatever
launched the app. `resolveTerminalEnv` therefore, on POSIX systems, sets `USER` and `LOGNAME`
to the account name for the process uid (the passwd entry, via `os.userInfo()`), replacing any
stale or inherited values; when no account name can be resolved, the inherited values are kept
rather than cleared. It also removes variables that only describe the launcher, which would
otherwise mislead programs inside the terminal: `TMUX`, `FORCE_COLOR`, `CLICOLOR_FORCE`, and
every `ITERM_*` and `VSCODE_*` variable. Nothing else is touched, and Windows shells keep their
own `USERNAME` handling.

## Policy

```json
{ "inherit": "all", "include": ["JAVA_HOME"], "exclude": ["DOCKER_*"], "secretAllowlist": ["NPM_TOKEN"] }
```

| Field | Meaning |
| --- | --- |
| `inherit` | `all` (default): every variable; `core`: only the core variables below; `none`: nothing. |
| `include` | Patterns of variables inherited in addition to `inherit` (useful with `core` or `none`). |
| `exclude` | Patterns of variables never inherited. |
| `secretAllowlist` | Patterns of secret-looking variables that are passed anyway. A match is also inherited, like `include`. |
| `set` | Explicit literal variable values applied to every agent-started command, hook, terminal and stdio MCP process. Overrides inherited values; does not expand shell syntax or `${VAR}`. |

- Core variables: `HOME`, `LOGNAME`, `USER`, `USERNAME`, `PATH`, `SHELL`, `TMPDIR`, `TEMP`, `TMP`,
  `LANG`, `LC_*`, `TERM`, `COLORTERM`, `TZ`.
- Patterns are variable names with `*` (any characters) and `?` (one character), compared without
  case; only letters, digits, `_`, `*` and `?` are accepted (at most 128 characters, 100 per list).
- **Secret-looking** names (`isSecretLookingEnvName`, `packages/shared/src/shell-environment.ts`):
  names the privacy filter treats as secrets (`isSecretName` from `@orvlet/shared/privacy-filter`:
  ending in `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `PASSPHRASE`, `API_KEY`, `ACCESS_KEY`,
  `PRIVATE_KEY`, `CREDENTIAL(S)` and similar, ignoring separators and case, so `PGPASSWORD`,
  `SMTP_PASSWD`, `GOOGLE_APPLICATION_CREDENTIALS`, `NPM_TOKEN` and `VAULT_TOKEN` are covered), any
  name ending in `_KEY`, every `AWS_*` name, and:
  - `DATABASE_URL` (a connection string, whatever its value);
  - `OP_SESSION_*` (1Password CLI) and `BW_SESSION` (Bitwarden CLI) session keys;
  - names ending in `_PWD`, such as `MYSQL_PWD` (`PWD` and `OLDPWD`, the working directories, do not
    match);
  - `DSN` and names ending in `_DSN`, such as `SENTRY_DSN` (a DSN carries a client key).
- **Credential URLs** (`isCredentialUrlVariable`): a variable named `URL`, `URI` or ending in `_URL`,
  `_URI`, `_URLS` or `_URIS` whose value contains a password in a URL's user information
  (`scheme://user:password@`) or a secret query parameter (`password`, `pwd`, `token`,
  `access_token`, `api_key`, `secret`, `signature` and similar) is secret-looking too, for example
  `REDIS_URL=redis://default:pw@host`. The same name with a URL without credentials is inherited.
  Proxy variables (`HTTP_PROXY` and similar) are not URL variables by this rule; exclude them
  explicitly when needed.
- **`SSH_AUTH_SOCK` is kept.** It is the path of the SSH agent's socket, not a key: `git` over SSH
  and `ssh` need it to authenticate through the agent without the private keys ever being read,
  and removing it would push users towards putting keys or HTTPS tokens in the environment instead.
- **Orvlet's own provider keys and internal bridge pointers are never inherited** (row 1809):
  `ORVLET_*` names that say they are secrets, internal bridge/state pointers whose target carries a
  per-process bearer token, decryption passphrase, or host socket
  (`ORVLET_FOUNDATION_MODELS_STATE_FILE`, `ORVLET_FOUNDATION_MODELS_BASE_URL`,
  `ORVLET_CREDENTIAL_PASSPHRASE_FILE`, `ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET`,
  `ORVLET_TERMINAL_HOST_DIR`) (`isOrvletOwnedSecretVariable`), and any value starting with
  `orvlet-agent-` are removed before `include`, `secretAllowlist` or `inherit` are consulted.
  `ORVLET_FOUNDATION_MODELS_STATE_FILE` and `ORVLET_FOUNDATION_MODELS_BASE_URL` remain intact
  through `sanitizeOrvletRuntimeEnv` so Orvlet's own Local Host and agent runtime bootstrap continue
  to discover and call the per-instance Apple Foundation Models bridge, and are scrubbed only at
  untrusted child-spawn boundaries (`filterInheritedEnvironment`, desktop Git hooks, and workflow
  children). They are never captured in or restored from `ORVLET_TOOL_ENV_PASSTHROUGH_JSON`.
- Order: start from `inherit`, add `include` and `secretAllowlist` matches, remove `exclude`
  matches, then remove secret-looking names that no `secretAllowlist` pattern matches. So `exclude`
  wins for inherited values and an inherited secret passes only when the user named it.
- `set` is an optional map with at most 100 entries. Names match `[A-Za-z_][A-Za-z0-9_]*`
  (at most 128 characters), values are strings without NUL (at most 8 KiB UTF-8 each),
  and the combined names/values are at most 64 KiB. Empty strings, spaces, newlines and shell
  metacharacters are preserved literally. The exact names `__proto__`, `constructor` and
  `prototype` are reserved. Names beginning with `ORVLET_` or `ELECTRON_`, and the exact names
  `NODE_CHANNEL_FD`, `NODE_CHANNEL_SERIALIZATION_MODE` and `NODE_UNIQUE_ID`, are rejected
  case-insensitively because they control runtime ownership or Node IPC. Ordinary names remain
  case-sensitive, matching the shipped macOS and Linux process environments.
- Explicit `set` values are authored choices and therefore may reintroduce an excluded or
  secret-looking inherited name. The map is stored as plain text in the local sandbox settings;
  it does not write provider credentials or change the credential service.
- Launch precedence is filtered inheritance and allowed restored tool values, then policy `set`,
  then managed encoding/network values, then the existing per-call unset/set or MCP server `env`.
  Final sandbox, PTY and watchdog variables remain owned by their existing launch paths.
  A per-call `base: "empty"` removes inheritance but retains the policy map. The policy cannot
  supply internal runtime-control variables or override configured network/encoding controls.
  Ordinary environment names such as `NODE_ENV` and `PATH` remain configurable.
- No policy means `{ "inherit": "all" }`: everything except secret-looking variables. This is the
  default for every project, so secrets are stripped without any configuration.

## Storage and ownership

- The policy is part of a command sandbox policy (`specs/command-sandbox.md`) as its optional
  `environment` field, so it is stored per project and as the default in the user-level
  `~/.orvlet/cli/command-sandbox.json` on the machine that runs the agent. A repository cannot set
  or weaken it. Keys follow the project identity rule.
- A task's permission profile (`specs/permission-profiles.md`) does not change the environment
  policy; the project's (or the default's) policy applies.
- The agent reads the file through `CommandSandboxSettingsStore` (re-read when its modification
  time, size or inode changes), so a change applies to the next command and to the next MCP server
  start. An unreadable or invalid file falls back to the default policy (secrets stripped), never to
  inheriting everything. Missing/empty `set` needs no migration and keeps existing behavior.
  Project identity/default resolution and task permission profiles remain unchanged.
  Save validation is atomic: invalid input leaves the prior file and effective policy intact.
  UI draft edits are not accepted state; after Save completes, the next spawn re-reads the store.
  Already-running terminals/MCP servers retain their environment until restarted.
- **Execution port.** `buildExecutionEnv` (`apps/orvlet-cli/packages/adapters/src/exec/
  execution-command.ts`) filters the inherited base right after Orvlet's own runtime variables are
  removed and before Orvlet adds its variables and the request's overlay. The Node execution
  adapter resolves the policy for the workspace it was created for (`workspaceScope`, set by the
  app from the task's working folder and identity) before each spawn, so every consumer of the port
  is covered without per-call-site code.
- **MCP.** `buildMcpStdioEnv` (`apps/orvlet-cli/packages/adapters/src/mcp/network.ts`) applies the
  same filter; the MCP adapter resolves the policy for its workspace when it starts a stdio server.
  The server's own `env` is merged afterwards.
- Removed variables are not logged (neither names nor values).

## Interface

Settings → Command sandbox, in each policy (the project's and the default), **Environment**:

- **Inherited variables**: All / Core only / None.
- **Set variables**: editable name/value rows with Add variable, Remove and Save. Values stay
  literal and may be empty or multiline. Invalid names, duplicate names, reserved control names
  and size/NUL violations disable Save with an inline error that never repeats a value. Removing
  the last row removes the optional map. Changing other environment fields preserves this map.
  The description explains local plain-text storage, precedence and absence of interpolation.
- **Also include**, **Never include** and **Allow these secrets**: comma- or line-separated
  patterns, validated before saving (an invalid pattern is named and nothing is saved).
- A sentence explains that secret-looking variables (tokens, keys, passwords, `AWS_*`,
  `DATABASE_URL`, DSNs, password managers' sessions and URLs with credentials) are removed
  unless allowed, and that an MCP server's own `env` and project environment variables are kept.

## Verification

- `tests/shell-environment-policy.test.ts`: pattern matching and validation, secret-looking names,
  `inherit` modes, `include`/`exclude`/`secretAllowlist` order, the default policy, and the
  connection-string, session, `_PWD`, DSN and credential-URL rules (URLs without credentials,
  `PWD`, `OLDPWD`, `SSH_AUTH_SOCK` and proxies kept; the allowlist still passes them).
- `apps/orvlet-cli/packages/adapters/test/shell-environment-policy.test.ts`: `buildExecutionEnv`
  with the default and a `none` policy (the overlay is kept), a real Bash command through the Node
  execution adapter scoped to a project (secret-looking variables removed, an allowlisted one and an
  explicit overlay kept, an excluded one removed) and an unscoped adapter (the default policy), a
  hook-style process command, an interactive terminal (real `node-pty`), `buildMcpStdioEnv`, and a
  real stdio MCP server started through the MCP adapter whose configured `env` is kept.
- `apps/orvlet-cli/packages/bootstrap/test/v4-permission-profile-memory.test.ts`: a Bash command
  of a task in the real agent does not see a secret-looking variable of the agent's environment and
  sees the project's allowlisted one.
- `scripts/verify-task-policy-controls.mjs`: isolated Electron qualification of the production
  Command sandbox environment controls through the real settings access service, including
  invalid-pattern refusal, saved inheritance/include/exclude/secret allowlist and reload. The
  adapter and stdio tests above separately qualify spawned-process effects. A live remote (SSH)
  agent and packaged full application remain outside that fixture.

### Explicit set qualification

Schema and builder tests cover names, reserved controls, duplicate editor rows, NUL/size limits,
literal whitespace/metacharacters, missing-map compatibility, default/project identity isolation,
reload and precedence over inherited/excluded/secret-looking names. Real execution tests cover
Bash, hook-style argv, agent PTY and stdio MCP launches, per-call overrides/unsets, live saved-map
changes and protected network/runtime additions. A joined Electron fixture must save through the
actual Settings component and access service, reopen the policy, then launch those real consumers
from that same settings file. A separate component-only receipt is insufficient for Have.
