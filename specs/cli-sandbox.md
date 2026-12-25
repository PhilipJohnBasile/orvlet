# Standalone sandbox command

## Behavior

`orvlet sandbox [--cwd <dir>] [--mode read-only|workspace-write] [--network off|on] [--private-tmp <dir>] [--hide <path>]... -- <executable> [args...]`
runs one user-selected command inside the operating system command sandbox without starting an
agent, opening a session database, loading providers or contacting a service. The CLI treats every
argument after `--` literally. Shell syntax needs an explicit shell, for example
`orvlet sandbox -- /bin/sh -c 'printf "%s\n" hello'`.

The default is **read-only, network off**. `--mode workspace-write` explicitly permits writes under
the selected working directory and the existing command sandbox's temporary, Git and tool-cache
paths. `--network on` explicitly permits networking. The path rules, protected Git configuration
and hooks, and private terminal/provider host exclusions are exactly those in
`specs/command-sandbox.md`. Readable files remain readable; this is a write and network boundary.
There is no unsandboxed mode or retry. Network allowlists remain an agent-runtime feature.

Two options narrow the sandbox further (both used by `orvlet migrate` checks,
`specs/multi-repo-migration-pipeline.md`):

- `--private-tmp <dir>`: an existing absolute folder owned by the user and not writable by others.
  It replaces the shared temporary folders and, in `workspace-write`, the home tool caches (the
  `privateTemporaryRoot` of `specs/command-sandbox.md`, as a dry run uses it); the command's `TMPDIR`,
  `TMP`, `TEMP`, `XDG_CACHE_HOME` and `npm_config_cache` point into it.
- `--hide <path>` (repeatable, at most 64): an absolute path the command can neither read nor
  write. A path that does not exist is skipped. Seatbelt denies `file-read*` and `file-write*` below
  it (placed after the allow rules, so it wins); bubblewrap mounts an empty `tmpfs` over a folder and
  `/dev/null` over a file. A hidden path inside the working directory is refused as an error (it
  would contradict the writable project).
CLI help lists the command. Bash, Zsh and Fish completions offer its options and its two mode and
network choices without confusing its mode with the agent's permission mode.

Flags before `--` select this invocation only. They do not read or change a project's saved sandbox
mode, approval rules, trust, extra writable roots or permission profiles. Inherited environment
variables use the execution adapter's default shell environment filtering, including removal of
secret-looking variables (`specs/shell-environment-policy.md`). An explicit child command can set
its own variables, for example `-- env NAME=value command`.

## Ownership and failure semantics

The lightweight CLI command owns parsing and one child lifecycle. Enforcement capability detection
comes from the public `@orvlet/adapters/sandbox` interface; profile and path construction have one
owner in `@orvlet/shared/command-sandbox-spawn`. The CLI never duplicates an OS profile or falls back
to an ordinary spawn. The child starts only after cwd validation, capability detection, environment
filtering and profile construction succeed.

macOS requires executable `/usr/bin/sandbox-exec`; Linux requires executable `bwrap` on `PATH`.
An unsupported platform or unavailable implementation exits 1 before launching the command. If the
OS refuses the profile (including nested sandbox restrictions), its stderr and nonzero exit status
reach the caller; the command is never retried outside the sandbox. Unknown flags, invalid option
values, missing `--`, an empty executable, and inaccessible cwd are errors.

The child receives the caller's stdin, stdout and stderr file descriptors where available; supplied
streams are piped without buffering or truncation. Command argument boundaries and ordinary exit
codes are preserved. A signal exit becomes `128 + signal number`. SIGINT, SIGTERM and SIGHUP received
by the CLI are forwarded to the child's process group. The command runs in its own group behind
the existing parent-death watchdog (`specs/process-lifecycle.md`), so descendants are ended when
the command exits or the CLI dies. It inherits terminal descriptors but does not create a new
pseudo-terminal or implement shell job control.

`orvlet sandbox env …` (the first argument `env`, which was previously an error because `--` was
missing) manages portable sandbox environments with manifests, snapshots and rehydration; see
`specs/portable-sandbox-environments.md`. The plain `orvlet sandbox -- …` form below keeps its
behavior.

No persistent state or protocol changes are introduced by the plain form, so no data migration is needed. This
explicit user command does not alter the agent's tool admission or approval path.

## Verification

- `apps/orvlet-cli/packages/cli/test/sandbox-command.test.ts` covers strict parsing, literal argv,
  defaults, explicit overrides, lightweight dispatch, unavailable enforcement without spawning,
  preparation failures, environment filtering, streamed stdin/stdout/stderr, exit codes and signals,
  and `--private-tmp`/`--hide` parsing and their effect on the prepared sandbox (a real Seatbelt run
  shows a hidden folder unreadable, the private folder writable and the shared temporary folder
  not).
- A real macOS CLI smoke must show workspace writes denied by default and allowed only with
  `workspace-write`, protected Git config denied, network sockets denied by default, and unchanged
  child argv, output and exit status. Record actual results separately from source tests.
- Linux bubblewrap and interactive terminal job control require their own platform qualification.

Verified on macOS (2026-09-26), with Node 24.19.0: focused CLI tests passed (10 cases, with the real
sandbox case selected separately); the real sandbox test passed with default workspace writes
denied, workspace writes allowed only after selection, Git configuration writes denied, local
sockets denied with network off and allowed with network on, and literal arguments and exit codes
preserved. The rebuilt `dist/orvlet.cjs` passed the same checks plus piped stdin/stdout/stderr,
default secret filtering and no session-storage creation. The managed execution sandbox initially
refused nested Seatbelt (`sandbox_apply: Operation not permitted`); the same test passed on the
host with approved execution access. No Linux runtime or interactive terminal job-control claim is
made from these results.
