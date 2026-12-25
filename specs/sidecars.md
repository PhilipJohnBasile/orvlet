# Sidecars: supervised background processes that drive Orvlet

A sidecar is a program the user adds in Settings → Sidecars. Orvlet starts it, restarts it, or runs
it on a cron schedule, and gives it the `orvlet` command so it can create and message tasks over the
local bridge (`orvlet rpc`, `orvlet send`; `specs/script-rpc.md`). Examples: a script that watches
a CI feed and starts a task when a build breaks, a nightly job that asks for a dependency report.

Sidecars never gain authority: a sidecar is a process of the same macOS user, and everything it asks
Orvlet to do goes through the bridge, so every new task and every message is confirmed by the user in
Orvlet, runs in Ask before changes or Plan, and has its approvals answered only in Orvlet.

## Ownership

- **Main** owns sidecar processes (`packages/desktop/src/main/sidecars/`): Main owns native
  processes. `SidecarSupervisor` holds each sidecar's runtime state (single owner); the renderer
  reads it through `IPlatformService.getSidecarsState` / `onSidecarsStateChanged` and changes it only
  with `runSidecarsCommand`. IPC channels are behind the IPC sender gate; every command and the file
  are validated with `@orvlet/shared/sidecars` schemas.
- **Definitions** are stored in `{home}/.orvlet/v2/sidecars.json`
  (`{ "version": 1, "sidecars": [...] }`, next to `setting.json`, so an isolated
  `ORVLET_DESKTOP_HOME_DIR` isolates it and **Delete All Data…** removes it), written atomically with
  mode `0600`. A missing file means no sidecars; an unreadable or invalid file is never overwritten:
  the section shows the error and nothing starts.
- Only the user adds, edits or removes a sidecar (Settings). No agent tool, bridge method or link can
  create one.

## Definition

`{ id, name, command, args, cwd?, env, enabled, kind: "service" | "scheduled", restart, schedule? }`

- `command`: an absolute path to an executable (at most 1,024 characters). It is run with an argument
  array (no shell). `args`: at most 64 strings of at most 4,096 characters. `cwd`: an absolute folder,
  default the user's home folder.
- `env`: at most 32 variables, names `[A-Z_][A-Z0-9_]*`, values at most 4,096 characters. Names
  Orvlet sets itself (`ORVLET_*`, `ELECTRON_*`, `PATH`, `HOME`, `NODE_OPTIONS`) are refused. Values
  are stored in the file like any command argument; Settings says not to put secrets there.
- `kind: "service"` runs continuously while it is enabled and Orvlet runs. `restart`: `on-failure`
  (default: restart after an exit with a non-zero code or a signal), `always`, or `never`.
- `kind: "scheduled"` runs once at each time of `schedule`, a five-field cron expression in local time
  (validated with the same parser automations use). A run still going at the next time is not
  started twice; that time is skipped and noted in the log.
- At most 20 sidecars.

## Running

- **Start.** When Main starts, every enabled service sidecar
  starts and every enabled scheduled sidecar is armed. Saving an enabled sidecar starts or re-arms
  it; disabling or removing it stops it. **Start**, **Stop** and **Restart** in Settings act at once;
  **Run now** runs a scheduled sidecar once.
- **Process.** Each sidecar runs in its own process group behind the parent-death watchdog
  (`@orvlet/shared/parent-death-watchdog`), so killing Main ends it (`specs/process-lifecycle.md`).
  Stop sends SIGTERM to the group and SIGKILL after 3 seconds. Quit stops every sidecar.
- **Restarts** follow `@orvlet/shared/restart-backoff`: the first restart is immediate, then 0.5 s
  doubling to 30 s; five fast failures within 60 s stop restarts ("Stopped after repeated failures")
  until the user presses Start. A stop the user asked for never counts as a failure.
- **Environment.** Only `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `TMPDIR`, a `PATH` of
  Orvlet's sidecar `bin` folder followed by Main's `PATH`, the sidecar's own `env`, and:
  `ORVLET_SIDECAR_ID`, `ORVLET_SIDECAR_NAME`, and `ORVLET_MCP_BRIDGE_FILE` (the bridge file path;
  the bridge works only while Settings → MCP → **Use Orvlet from other apps** is on). No credential,
  token or other Orvlet variable is passed.
- **The `orvlet` command.** `{userData}/sidecars/bin/orvlet` is a small script (mode `0700`, written
  at startup) that runs this installation's agent CLI (`resolveDefaultOrvletAgentCommand`, as in the
  bridge snippet) **only** for `orvlet rpc …` and `orvlet send …`, the commands whose effects the user
  confirms in Orvlet. Any other first argument (`exec`, `-p`, `mcp add`, `trust`, …) is refused with
  "Sidecars can use orvlet rpc and orvlet send only." on standard error and exit code 2, so a sidecar
  cannot run an agent, change MCP configuration or trust folders through it. The script runs the CLI
  with `env -u NODE_OPTIONS` so a sidecar's `NODE_OPTIONS` cannot inject code into it. This narrows
  what Orvlet hands a sidecar; it is **not a security boundary**: a sidecar is a program of the user,
  with the user's permissions, and can run anything the user can, including the CLI directly.
- **Output.** stdout and stderr lines are kept in memory, the last 200 lines per sidecar (each cut at
  1,000 characters), never written to Orvlet's logs and never sent anywhere. State sent to the
  windows carries only the last 50 lines per sidecar, and output changes are sent at most every
  500 ms. Main logs only starts, exits (code or signal) and restarts, with the sidecar's name.

## State (what Settings shows)

`{ sidecars: [{ definition, status, pid?, startedAt?, lastExit?: { code, signal, at }, restarts,
nextRunAt?, blocked, logs }], error? }` with `status` one of `stopped`, `running`, `waiting` (a
restart delay), `blocked`, `scheduled` (armed, not running), `disabled`.

- **Environment values stay in Main.** The `definition` sent to windows has every `env` value
  replaced by an empty string: Settings shows the variable names only. When the form saves a
  variable with an empty value that the stored sidecar already has, Main keeps the stored value
  ("leave empty to keep"); a new value replaces it; a removed line removes the variable.

## Settings → Sidecars

A desktop-only section: the list (name, kind, status, last exit, next run), **Add sidecar**, and per
sidecar **Edit**, **Start**/**Stop**/**Restart** or **Run now**, **Show output** (the last lines) and
**Remove** (after a confirmation). The form asks for the name, the program (absolute path), the
arguments (one per line), the working folder, environment variables (`NAME=value` per line), the
kind with its restart policy or schedule, and Enabled. The section explains that a sidecar runs with
the user's permissions, that it can use only `orvlet rpc` and `orvlet send`, and that tasks and
messages it asks for are confirmed in Orvlet. It warns: "Environment values are saved in a plain
file on this Mac. Do not put passwords, tokens or API keys there." The form shows stored variables as
names with an empty value ("leave empty to keep").

## Verification

- `tests/sidecar-supervisor.test.ts`: the supervisor with real child processes (small shell
  scripts): a service sidecar that crashes is
  restarted with backoff and blocked after repeated fast failures; Stop kills its whole process
  group; a scheduled sidecar runs at its time and is not started twice while running; logs are
  bounded (and the state carries 50 lines); the environment contains only the listed variables; the
  state carries env names without values and an empty value keeps the stored one; the wrapper refuses
  `orvlet exec` and `orvlet mcp add` with exit code 2; a sidecar calls the `orvlet` wrapper
  (`orvlet rpc`) against Main's real bridge listener and its `tasks.start` goes through the
  confirmation; definitions are validated and an invalid file is not overwritten.
- `packages/ui/test/sidecarsSection.test.tsx`: the section lists sidecars, saves a new one through
  `runSidecarsCommand`, and shows output.
- `tests/sidecars-packaged-smoke.mjs`: launches the current-source Electron entry with isolated
  home/user-data/session paths and the real Settings UI. It adds, edits, starts, stops, restarts,
  relaunches and removes a fixture child; checks live output/state, persisted definitions, hidden
  environment values, mode `0600`, removal confirmation, and that removal leaves fixture files
  intact. The run records the bundle commit and requires it to match the current checkout. This is
  an Electron entry run with `NODE_ENV=production` JavaScript bundles and `app.isPackaged === false`,
  not packaged-app or native-build acceptance. Build those bundles with
  `pnpm --filter @orvlet/desktop build:no-runtime-assets`; this does not build native runtime assets.

## Sidecars of the headless server

Separate from the desktop sidecars above, `orvlet serve` has its own sidecars, declared for the headless server rather than in Settings. They are implemented by `orvlet serve` ([headless-server.md](headless-server.md), "Sidecars" and
"Routines"):

- Sidecars are declared in `~/.orvlet/cli/serve/serve.json`, started with the server in their own
  process group behind the parent-death watchdog, restarted by policy (`on-failure`, `always`,
  `never`) with backoff and a limit, and stopped with the server.
- Their last 500 log lines are available from the API (`/v1/sidecars/{name}/logs`).
- Each sidecar gets `ORVLET_SERVE_URL`, `ORVLET_SERVE_SOCKET` and an in-memory `ORVLET_SERVE_TOKEN`
  (role `view` or `start`, never `admin`) so it can create runs and post messages into them
  (`orvlet api runs.start`, `orvlet api runs.send`) under the same authorization as any client.
- Cron-style scheduling is the server's routines.

The earlier headless in-memory simulation (random process ids, no processes) was removed on 2026-09-29.
