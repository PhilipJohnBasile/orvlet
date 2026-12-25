# Remote code mode (RemoteRunCode)

Ledger row 1668. Builds on `specs/programmatic-tool-calling.md` (RunCode, its program process and
protocol) and `specs/remote-exec-environments.md` (runner environments reached over the user's ssh).

## Goal

A task on this machine can run a RunCode program on a runner the user registered and opted in for
code mode, so the program runs next to the files there. The program's tool calls still run in this
session and are approved here; a runner that cannot be reached or stops is an error, never a silent
local run.

## Opt-in and registration

- A runner environment (`~/.orvlet/cli/runner-environments.json`) opts in with `"codeMode": true`;
  `"nodeCommand"` names the runner's Node (default `node`; Node 22 or later, for the permission
  model), with the same safe characters as `orvletCommand`. Nothing else changes for the runner.
- Desktop: Settings > Environments > Runner environments (the row 944 add/edit form,
  `specs/cloud-runner-environments-row944-v153.md`) has a **Run code mode on this runner** switch
  (`codeMode`, off by default) and a **Node command on runner** field (`nodeCommand`, optional,
  placeholder `node`). The form sends them through the same Local Host `saveRunnerEnvironment` call
  and the same runtime validator as every other field, so the switch on writes `"codeMode": true`, the
  switch off removes the key (absent means off), and an unsafe Node command is refused by the Host with
  the validator's message and nothing is written. The Node command is kept when the switch is off. A
  card whose runner has code mode on says "Code mode: on (Node: <command or node>)".
- The agent builds its tool list when a task's runtime is created (the ACP agent calls `createApp`
  for each new session, and the RemoteExec port reads `runner-environments.json` then), so a change
  in Settings applies to tasks started after the save; a task already running keeps its tool list.
- `RemoteRunCode` is registered only when at least one runner has `codeMode` and RunCode itself is
  offered (`includeRunCode`: not the single-file executable; Full prompt profile only, like RunCode).
  Its description lists the code-mode runners by name, host, folder and description.
- The transport is the RemoteExec port: `codeModeLaunch(environment)` returns the local `ssh`
  invocation (the hardened options of `sshArguments`: batch mode, host keys checked, no forwarding)
  with only PATH, HOME, USER, LOGNAME, SSH_AUTH_SOCK, TMPDIR and LANG passed, and the remote shell
  prefix `cd <folder> && exec <node>`. The runtime appends the Node arguments, so the transport never
  sees or changes the program protocol. Authentication is the user's own ssh, as for RemoteExec.

## The program process on the runner

- The same contained program process as RunCode, started on the runner as `node --permission
  --allow-fs-read="$PWD" --disallow-code-generation-from-strings --max-old-space-size=256 -e
  '<bootstrap>' <base64 source> --orvlet-code-host`. The bootstrap compiles the base64 source with
  `vm` (allowed under the string-code ban), so no shell ever parses the source.
- The program context is unchanged (no `require`, `process`, network API or timers; `tools.*`
  through the protocol). With `--orvlet-code-host` and a start message asking for it, the program
  also gets read-only `host.readFile(path)` (UTF-8 text, at most 1 MiB), `host.listFiles(path?)`
  (names, folders end in `/`, at most 1,000) and `host.info()` (hostname, folder, platform, HOME,
  process id). The outer realm on the runner answers these: the real path must stay inside the real
  path of the runner folder (a `../` path or a symbolic link out is refused), and Node's permission
  model allows file reads only below that folder and no writes, child processes or workers.
- Locally, a program never has `host`: a local start has no `--orvlet-code-host` flag, and a start
  message alone does not enable it.
- No macOS Seatbelt on the runner; no kernels (`kernel` and `reset_kernel` are ignored), so no
  connection is held between calls.

## Approvals

- `RemoteRunCode` asks before it runs (high risk, side effects on another system, own rule key):
  an allow rule names the runner only (`RemoteRunCode(<environment>)`), since the code differs on
  every call; plan mode refuses it; headless runs deny it unless the mode or `permission.allowedTools`
  allows it.
- Every `tools.*` call of the program comes back over the connection to this session's executor and
  is checked and approved exactly like a direct call (a Bash call is still asked or denied here).

## Failure

- A program process that ends without reporting (ssh's exit code 255 for a refused or lost
  connection, or the runner's process being stopped) fails the call with "The code-mode runner
  <name> (<host>) could not be reached or stopped: <detail>. Nothing was run on this computer
  instead." Program errors, time limits and Stop behave as in RunCode.
- An unknown runner name is an input error listing the code-mode runners; nothing is launched.

## Verification

- `apps/orvlet-cli/packages/core/test/remote-run-code.row1668.test.ts`: the exact remote command
  run through `/bin/sh` in a scratch runner folder: host reads inside, `../`, absolute and
  symbolic-link escapes refused, tool calls to the caller; no `host` locally or without the flag;
  runner-error mapping; the rule key; unknown runners.
- `tests/remote-code-mode.row1668.test.ts` (opt-in `ORVLET_TEST_SSHD=1`, built CLI): a loopback
  unprivileged sshd as the runner (its own scratch HOME). An agent turn runs RemoteRunCode: the
  program's HOME is the runner's, it reads a file in the runner folder, `tools.Read` runs in the
  local session and `tools.Bash` is denied by the local approvals; a runner on a closed port and a
  runner whose program process is stopped mid-run are visible errors. The runner is this Mac over
  SSH: not evidence for a Linux host or a real network.
- The same file, second mode (opt-in `ORVLET_TEST_REMOTE_CODE_HOST=<ssh destination>`, with
  `ORVLET_TEST_REMOTE_CODE_FOLDER` (default `~/orvlet-remote-code-test`), `ORVLET_TEST_REMOTE_CODE_NODE`
  (default `node`), optional `ORVLET_TEST_REMOTE_CODE_SSH_CONFIG` and `ORVLET_TEST_REMOTE_CODE_RECEIPT`):
  the same three checks against an SSH destination already set up (a second user account, a second
  Mac, or a disposable Linux host/container accepted by the owner decision of 2026-10-17), using an
  ssh configuration and key supplied for the run. It writes a random remote-only file
  in the runner folder over ssh, checks that the program's HOME and the file are the runner's and not
  this account's, stops the runner's program process over a second ssh connection, and writes a
  receipt JSON (destination, runner hostname, HOME, platform, Node version, each check's outcome).
  It never creates accounts, keys or host keys and never edits ssh configuration.
- `packages/ui/test/runnerEnvironmentsSettingsSection.row944.test.tsx` and
  `packages/services/test/runnerEnvironmentManagement.row944.test.ts`: the switch and Node command
  reach the save request and the file; switching off removes `codeMode`; an unsafe Node command is
  refused with nothing written.
- `tests/fixtures/remote-code-mode-real-app.row1668.mjs` (opt-in Electron, isolated profile): in
  Settings > Environments a runner is added without code mode (a new task's model request offers
  RemoteExec and not RemoteRunCode), the switch is turned on with a Node command (the file has
  `"codeMode": true`; the next new task offers RemoteRunCode naming the runner), then off again (the
  key is removed; the next new task no longer offers RemoteRunCode).

## Executed (2026-10-30)

- `ORVLET_TEST_REMOTE_CODE_HOST=orvlet-w96-runner ... pnpm exec tsx --test tests/remote-code-mode.row1668.test.ts`
  against a disposable Ubuntu 24.04 container with OpenSSH and Node v26.12.0 over a real SSH
  connection: 3 pass, 0 fail, 2 loopback-only tests skipped; receipt `passed: true`.
- The failing-result assertion reads the `tool` message because
  `specs/tool-reflection.md` appends a system-reminder after it.
- Not run: the WebSocket transport, a second physical Mac, and the Settings > Environments switch in
  this run (the switch has its own unit tests and Electron fixture above).
