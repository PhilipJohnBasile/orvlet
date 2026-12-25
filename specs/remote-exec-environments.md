# Running commands in a runner environment (RemoteExec)

## Running the whole agent through ACP

Implemented as SSH runners ([headless-server.md](headless-server.md), "Runners"). A registered runner
executes the agent's commands: `orvlet agent run --runner <name>` starts the ACP session on the
runner through `ssh`, so the agent loop and every tool call (Bash, file edits) run in the runner's
folder under the runner's own command sandbox, models and credentials.

For this ACP path, here the whole agent runs on the
runner, and the local machine is a client that streams events and answers approvals. Docker,
Kubernetes and VM executors are not implemented.

## Goal

The agent can run a command on a runner the user registered (`specs/cloud-environment-profiles.md`):
a heavy build, a test suite that needs Linux, a GPU job. The command runs in the environment's
folder on that machine through the user's own SSH; its output and exit code come back as the tool
result. It is the self-hosted counterpart of an exec server in a cloud environment. Nothing runs on
a machine the user did not register, and nothing is copied there except the command text.

This replaces a removed simulation that had no execution path.

## Tool

`RemoteExec` (`apps/orvlet-cli/packages/core/src/tool/handlers/remote-exec.ts`), input:

| Field | Meaning |
| --- | --- |
| `environment` | the environment name |
| `command` | shell command, at most 16 KiB, run with `sh -c` in the environment's folder |
| `description` | optional, what the command is for (shown in the approval) |
| `timeout_ms` | optional, default 120,000, at most 1,800,000 |

Output: `{ environment, exit_code, stdout, stderr, timed_out, duration_ms }`. Standard output and
standard error are each kept up to 1 MiB (the end is kept; a note says how much was dropped); the
model sees at most 60,000 characters in total. The runner script is `cd <folder>` (a missing folder
exits with 97 and the message "The folder <folder> does not exist on the runner. Run `orvlet env
provision <name>`."), then the profile's variables are exported, then `sh -c '<command>'
</dev/null` runs in the background in **its own process group**, so the command cannot read the
script: through `setsid` where the runner has it (Linux), otherwise `perl -e 'setpgrp(0,0); exec
@ARGV'` (macOS), otherwise `set -m` job control. Its process id (the group id) is kept in
`~/.orvlet/remote-exec/<token>.pid` on the runner. A session without a terminal is not hung up when
the connection closes, so the runner stops the command itself: a watchdog there sends the whole
group `SIGTERM` when the timeout passes (`SIGKILL` 3 seconds later if anything is left), and the
script then exits with 124 and the result says `timed_out: true`. Cancelling the tool call (or the
local fallback, 10 seconds after the timeout) runs a second connection that first writes
`<token>.cancel`, then stops the group the pid file names, then ends the local `ssh`. The exec script
checks for that marker before it starts the command and again right after writing the pid file, so a
cancel that arrives before the command started stops it (exit code 130, "Cancelled before it
started."). A tool call whose cancel signal is already set when it is run launches nothing, not even
a connection, and returns as cancelled.

The command's standard output and standard error are two FIFOs under
`~/.orvlet/remote-exec/<token>.io/` that `cat` relays to the connection (without `mkfifo`, the
command writes to the connection directly). When the group leader has ended (normally, by the
timeout or by a cancel), the relays get 2 seconds to reach the end of their output and are then
stopped, and the script exits. **Escape:** a process that leaves the group itself (`setsid`,
`setpgrp`, a daemon) is not stopped by the timeout or a cancel and goes on running on the runner;
it no longer holds the connection open, so the call still returns within those 2 seconds, and what
it writes afterwards is lost (it gets `SIGPIPE`). The same happens to a background process left in
the group when the leader ends normally. Only the runner's own process controls can stop such a
process.

- **Registration.** The tool is registered only when `~/.orvlet/cli/runner-environments.json` holds at
  least one valid environment when the agent starts (`createAppRemoteExecPort` in bootstrap, the
  port in `@orvlet/adapters/environments`). Its description lists the environments by name and
  description, so the model knows which exist. It is kept in the Compact prompt profile (a
  capability the user set up) but not in Minimal.
- **Permission.** Like Bash: it asks before it runs (risk high, side effects on another system),
  plan mode refuses it, headless runs deny it unless the mode allows it, and Full access runs it
  without asking. Rules use their own key: `RemoteExec(<environment>:<command prefix>)`, so an
  "always allow" for one command on one runner never allows another runner or a local Bash command,
  and Bash rules never allow a remote command. The approval shows the environment and the command.
  Rule content is `<environment>:<command>` (exact) or `<environment>:<prefix>*`; the environment
  part is always complete. Commands are read with the Bash parser (`analyzeBashCommand`), and a
  command's text for matching is its words joined by spaces:
  - An **allow** rule matches only a single simple command: one command, no `;`, `&&`, `||` or pipe,
    no redirection, no leading variable assignment, no `$(…)`, backquotes or other dynamic words, and
    nothing the parser cannot read. A prefix matches that command's text when it is equal to the
    prefix or continues it after a space (`make*` covers `make test`, never `make test; curl x|sh`,
    and `npm test*` never covers `npm test $(rm …)`). The exact text the user approved once also
    matches.
  - A **deny** or **ask** rule matches when any command the line can run matches: every subcommand,
    command substitution, subshell, compound body and command a wrapper runs, with names normalized
    (`\rm`, `/bin/rm` → `rm`), found by the helper Bash rules use (`specs/tool-approvals.md`,
    "What deny and ask rules see"). When the line cannot be followed (computed names, shells
    reading standard input or a file, aliases, traps, functions it calls, parse errors), any deny
    or ask rule for the environment matches (fail closed). Interpreters are not looked into and
    rules are advisory; see that section.
  - As for every tool, Full access does not consult project rules (`specs/tool-approvals.md`); the
    rules above decide in the other modes. The matcher is `remote-exec-rules.ts`.
- **Workspace.** The command runs on the runner, not in the task's workspace; no local file is read
  or written by the tool. Files move only as the command itself moves them (for example `git pull`
  on the runner).
- **Output.** Like Bash output, the result is not rewritten by the tool: a provider's privacy
  filter (`specs/privacy-filter.md`), when on, masks secrets and personal data in every request
  that carries it, tool results included. Redacting only remote output would make the two tools
  disagree about the same text.
- **Errors.** An unknown environment is an input error that lists the known names. A connection
  failure (exit code 255 from `ssh`) is a tool error with OpenSSH's message, never a fabricated
  result.

## CLI

`orvlet env exec <name> [--timeout <seconds>] -- <command>` runs the same script for a person:
output streams to the terminal and the exit code is the command's (255 when the connection failed,
124 on timeout).

## Verification

Escaped-writer test cleanup accepts `pkill` status 0 (stopped) or 1 (already exited after
SIGPIPE). A spawn failure or any other status still fails the test; cleanup does not replace
the command timeout, cancellation, output and process-lifetime assertions.

- `tests/runner-environments.test.ts` (opt-in: `ORVLET_TEST_SSHD=1`): `orvlet env exec` in the
  folder with the profile's variables, the exit code passed through, standard input closed, the
  missing-folder message, and the timeout; the `RemoteExec` port directly (output limits, timeout,
  cancellation, unknown environment, a child that escapes the group with `setpgrp` and keeps
  writing, on timeout and on a normal end, returns within seconds, an already-cancelled call
  launches no connection); and `orvlet exec` with a scripted model on 127.0.0.1 whose
  turn calls `RemoteExec`: with `--mode yolo` given explicitly the command runs on the runner and its
  output reaches the model's next request; in the default mode the call is denied and nothing runs
  on the runner.
- `apps/orvlet-cli/packages/core/test/remote-exec-tool.test.ts`: the permission spec (own rule key,
  asks, plan mode refusal), the description listing environments, input validation.

## Remote server PTY wrapper

The bundled remote server (`packages/server/build-remote.ts`) uses the `@lydell/node-pty` JavaScript wrapper, the same package as the `pty.node` binary deployed beside it. The Microsoft `node-pty` wrapper calls `pty.resize` with three arguments, which that binary rejects, so every remote terminal resize failed. `validateRemoteServerBundle` decides from the esbuild metafile inputs, not the emitted text, so minification cannot hide the wrong wrapper: the bundle must include an `@lydell/node-pty-<platform>/lib/` input and must not include any `node_modules/node-pty/` input (flat or pnpm store layout).

The bundle has no `node_modules`, so the terminal service cannot resolve `node-pty/lib/utils` to find the macOS spawn helper there. It then looks where node-pty's own loader looks for `pty.node` (`build/Release`, `build/Debug`, `prebuilds/<platform>-<arch>`, beside the parent directory and beside the bundle itself) and uses the `spawn-helper` next to it, so a helper that lost its executable bit is repaired on the remote as well as locally. Verified by `ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/ssh-remote-session.test.ts` against an unprivileged loopback sshd.
